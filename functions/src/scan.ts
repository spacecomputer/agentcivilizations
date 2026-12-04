import * as logger from "firebase-functions/logger";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { SOURCES } from "./sources.js";
import { fetchAll, type Candidate } from "./ingest.js";
import { classifyBatch, isPromotable, MAX_CANDIDATES_PER_SCAN, PAID_AFTER_MINUTES, wasJudged, type Route } from "./classify.js";
import { prefilter, type Gated } from "./prefilter.js";
import { dedupeByUrl, normalizeUrl, orderForClassification, sameStoryAs, titleDedupe } from "./backlog.js";
import { registrableDomain } from "./hashchain.js";
import { promoteEvent, reconcileConfidence } from "./hashchain.js";
import { extractFingerprints, isEmpty, mergeFingerprints } from "./fingerprint.js";
import { resolveCanonical, tierOf, canonicalHostname } from "./tiers.js";
import { ulid } from "ulid";

export interface ScanSummary {
  runId: string;
  itemsFetched: number;
  itemsPromoted: number;
  llmCalls: number;
  tokensUsed: number;
  errors: string[];
  /** Set when the scan declined to run because another held the lock. */
  skipped?: string;
}

// One scan at a time. Nothing used to prevent two from overlapping, and on
// 2026-12-02 a manual scanNow started a minute before the scheduled scan.
// Both read the same unseen candidates before either marked them seen, two
// different models judged them, and 18 CVEs entered the register twice
// under different titles — permanently, since entries are never deleted.
// The lease expires after LOCK_TTL_MS so a killed scan cannot wedge the
// pipeline; the function's own limit is 540s, inside it.
const LOCK_TTL_MS = 10 * 60_000;

// How much of a source's excerpt an entry keeps (see where it is used).
export const RAW_EXCERPT_CHARS = 300;

async function acquireScanLock(
  runId: string,
): Promise<{ ok: true } | { ok: false; heldBy: string; since: string }> {
  const db = getFirestore();
  const ref = db.collection("locks").doc("scan");
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const cur = snap.exists
      ? (snap.data() as { runId: string; acquiredAt: string; expiresAt: number })
      : null;
    if (cur && cur.expiresAt > now) {
      return { ok: false as const, heldBy: cur.runId, since: cur.acquiredAt };
    }
    tx.set(ref, { runId, acquiredAt: new Date(now).toISOString(), expiresAt: now + LOCK_TTL_MS });
    return { ok: true as const };
  });
}

async function releaseScanLock(runId: string): Promise<void> {
  const db = getFirestore();
  const ref = db.collection("locks").doc("scan");
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && (snap.data() as { runId?: string }).runId === runId) tx.delete(ref);
  });
}

// Firestore-backed URL dedupe. Uses the `seenUrls` collection with sha1 of
// the URL as the doc id. Read-only: items are marked seen only AFTER they
// have actually been through the classifier (markSeen below), so a backlog
// larger than one scan's classification budget drains across scans instead
// of being silently lost.
//
// Two keys per item since December: the exact URL, which is all that older
// records have, and the normalized URL (normalizeUrl), so the same article
// under a different query string or host spelling is recognised as seen.
// An item is new only if neither exists.
//
// Batch getAll instead of sequential gets — at 400+ candidates/scan the
// sequential path was adding ~5s of serial round-trips to Firestore.
const rawKey = (url: string) => sha1Hex(url);
const normKey = (url: string) => sha1Hex(`norm:${normalizeUrl(url)}`);

async function filterNewCandidates(candidates: Candidate[]): Promise<Candidate[]> {
  const db = getFirestore();
  const withIds: Array<{ c: Candidate; raw: string; norm: string }> = [];
  for (const c of candidates) {
    if (!c.url) continue;
    withIds.push({ c, raw: await rawKey(c.url), norm: await normKey(c.url) });
  }
  const out: Candidate[] = [];
  const CHUNK = 150; // two refs per candidate
  for (let i = 0; i < withIds.length; i += CHUNK) {
    const slice = withIds.slice(i, i + CHUNK);
    const refs = slice.flatMap((x) => [
      db.collection("seenUrls").doc(x.raw),
      db.collection("seenUrls").doc(x.norm),
    ]);
    const snaps = await db.getAll(...refs);
    for (let j = 0; j < slice.length; j++) {
      if (!snaps[2 * j].exists && !snaps[2 * j + 1].exists) out.push(slice[j].c);
    }
  }
  return out;
}

// ---- the backlog, measured ---------------------------------------------------
// Until December the register knew how many items a scan put to the models,
// but not how many were waiting, for how long, or how many aged out of their
// feeds before anyone judged them. So whether it needed more classification
// capacity was a guess. Every fresh item that survives dedupe now has a
// pending/{sha1(url)} record from the first scan that saw it until the scan
// that judges it. From that each run records the backlog, its oldest age,
// and the items lost: pending, no longer offered by a source that answered.

interface PendingDoc {
  url: string;
  normalized?: string;
  sourceId: string;
  firstSeenAt: string;
  /** When a source that answered stopped offering it. */
  missingSince?: string;
}

// An item absent from its feed is lost only after this long: feeds flap, and
// one absence used to count it lost and reset its wait. Longer than
// PAID_AFTER_MINUTES, so an item gets its turn with every route first.
const LOST_AFTER_MS = 6 * 3600_000;
// Anything pending this long is abandoned whatever its source did — a source
// removed from the list, or one that has failed for a week — so the
// collection and its oldest age cannot grow without bound.
const ABANDON_AFTER_MS = 7 * 24 * 3600_000;

// Pending is keyed by the normalized URL, as seen-dedupe is, so every
// spelling of one article shares one record and one wait.
async function trackPending(
  backlog: Candidate[],
  fetched: Candidate[],
  fresh: Candidate[],
  nowIso: string,
): Promise<{ firstSeen: Map<string, string>; lost: number; abandoned: number; pendingTotal: number }> {
  const db = getFirestore();
  const col = db.collection("pending");
  const snap = await col.get();
  const existing = new Map<string, PendingDoc>();
  for (const d of snap.docs) existing.set(d.id, d.data() as PendingDoc);
  const now = Date.parse(nowIso);

  const norm = (u: string) => normalizeUrl(u);
  const fetchedUrls = new Set(fetched.map((c) => norm(c.url)));
  const freshUrls = new Set(fresh.map((c) => norm(c.url)));
  // Sources that answered this scan, by the id their candidates carry. NVD
  // emits one id per keyword bucket, so the spec id cannot be used here.
  const answered = new Set(fetched.map((c) => c.sourceId));
  const firstSeen = new Map<string, string>();
  let batch = db.batch();
  let ops = 0;
  const flush = async () => {
    if (ops) await batch.commit();
    batch = db.batch();
    ops = 0;
  };
  const op = async () => {
    if (++ops >= 400) await flush();
  };

  for (const c of backlog) {
    const id = await normKey(c.url);
    const cur = existing.get(id);
    if (cur) {
      firstSeen.set(c.url, cur.firstSeenAt);
      if (cur.missingSince) {
        batch.update(col.doc(id), { missingSince: FieldValue.delete() });
        await op();
      }
    } else {
      firstSeen.set(c.url, nowIso);
      batch.set(col.doc(id), { url: c.url, normalized: norm(c.url), sourceId: c.sourceId, firstSeenAt: nowIso });
      existing.set(id, { url: c.url, sourceId: c.sourceId, firstSeenAt: nowIso });
      await op();
    }
  }

  let lost = 0;
  let abandoned = 0;
  let removed = 0;
  for (const [id, p] of existing) {
    const u = p.normalized ?? norm(p.url);
    if (freshUrls.has(u)) continue; // still waiting (perhaps deferred by title dedupe)
    if (now - Date.parse(p.firstSeenAt) >= ABANDON_AFTER_MS) {
      batch.delete(col.doc(id));
      removed++;
      abandoned++;
      await op();
      continue;
    }
    if (fetchedUrls.has(u)) {
      // Offered but already seen: judged on another path. Not a loss.
      batch.delete(col.doc(id));
      removed++;
      await op();
      continue;
    }
    if (!answered.has(p.sourceId)) continue; // its source failed this scan; keep waiting
    if (!p.missingSince) {
      batch.update(col.doc(id), { missingSince: nowIso });
      await op();
    } else if (now - Date.parse(p.missingSince) >= LOST_AFTER_MS) {
      // Its source has answered without it for hours: it aged out unjudged.
      batch.delete(col.doc(id));
      removed++;
      lost++;
      await op();
    }
  }
  await flush();
  return { firstSeen, lost, abandoned, pendingTotal: existing.size - removed };
}

async function clearPending(candidates: Candidate[]): Promise<void> {
  const db = getFirestore();
  let batch = db.batch();
  let n = 0;
  for (const c of candidates) {
    batch.delete(db.collection("pending").doc(await normKey(c.url)));
    if (++n % 400 === 0) {
      await batch.commit();
      batch = db.batch();
    }
  }
  if (n % 400 !== 0) await batch.commit();
}

// ---- same story, same publisher, a later scan ----------------------------------
// titleDedupe only works within one scan: the copy it defers comes back as
// the survivor next scan and was classified and promoted then. So the titles
// of judged items are kept for RECENT_TITLE_DAYS, and a fresh item from the
// SAME publisher with a near-identical title is held as a repeat without
// classification. A different publisher's copy still goes through — that is
// how independent coverage gets to corroborate.
const RECENT_TITLE_DAYS = 3;

const publisherOf = (c: Pick<Candidate, "canonicalDomain" | "domain">) =>
  registrableDomain(canonicalHostname(c.canonicalDomain ?? c.domain));

async function loadRecentTitles(nowIso: string): Promise<Array<{ title: string; publisher: string }>> {
  const cutoff = new Date(Date.parse(nowIso) - RECENT_TITLE_DAYS * 86400_000).toISOString();
  const db = getFirestore();
  const snap = await db.collection("recentTitles").where("judgedAt", ">=", cutoff).get();
  // Prune what has expired, a bounded amount per scan.
  const old = await db.collection("recentTitles").where("judgedAt", "<", cutoff).limit(400).get();
  if (!old.empty) {
    const b = db.batch();
    old.docs.forEach((d) => b.delete(d.ref));
    await b.commit();
  }
  return snap.docs.map((d) => d.data() as { title: string; publisher: string });
}

async function recordTitles(candidates: Candidate[], nowIso: string): Promise<void> {
  const db = getFirestore();
  let batch = db.batch();
  let n = 0;
  for (const c of candidates) {
    batch.set(db.collection("recentTitles").doc(await normKey(c.url)), {
      title: c.title.slice(0, 300),
      publisher: publisherOf(c),
      judgedAt: nowIso,
    });
    if (++n % 400 === 0) {
      await batch.commit();
      batch = db.batch();
    }
  }
  if (n % 400 !== 0) await batch.commit();
}

// What the arXiv gate held back, with the rule and lexicon version, so the
// exclusion can be audited and re-run rather than simply vanishing.
async function recordPrefiltered(held: Gated[], nowIso: string): Promise<void> {
  const db = getFirestore();
  let batch = db.batch();
  let n = 0;
  for (const h of held) {
    batch.set(db.collection("prefiltered").doc(await rawKey(h.candidate.url)), {
      url: h.candidate.url,
      sourceId: h.candidate.sourceId,
      // Exactly what the gate read, so a re-run over prefiltered/ applies
      // the same test to the same text.
      title: h.candidate.title,
      abstract: h.candidate.abstract ?? h.candidate.excerpt,
      rule: h.rule,
      version: h.version,
      at: nowIso,
    });
    if (++n % 400 === 0) {
      await batch.commit();
      batch = db.batch();
    }
  }
  if (n % 400 !== 0) await batch.commit();
}

// Cooldowns that outlive a scan: a route that said it is gone (404), out of
// credit (402), or over a quota with a named reset is skipped until then,
// instead of every scan paying a call to rediscover it.
type Cooldowns = Record<string, { until: number; reason: string }>;
const COOLDOWN_DOC = () => getFirestore().collection("routeState").doc("cooldowns");

/** null when the read failed — and then nothing is written back, or a
 *  failed read would silently erase every cooldown on the next write. */
async function readCooldowns(): Promise<Cooldowns | null> {
  try {
    const snap = await COOLDOWN_DOC().get();
    return ((snap.data() as { routes?: Cooldowns } | undefined)?.routes ?? {}) as Cooldowns;
  } catch {
    return null;
  }
}

async function writeCooldowns(prev: Cooldowns, next: Cooldowns, now: number): Promise<void> {
  const merged: Cooldowns = {};
  for (const [k, v] of Object.entries({ ...prev, ...next })) if (v.until > now) merged[k] = v;
  await COOLDOWN_DOC().set({ routes: merged, updatedAt: new Date(now).toISOString() });
}

async function topActiveCivilizations(n: number): Promise<string[]> {
  const db = getFirestore();
  try {
    const snap = await db
      .collection("civilizations")
      .orderBy("lastEventAt", "desc")
      .limit(n)
      .get();
    return snap.docs.map((d) => (d.data() as { id: string }).id);
  } catch {
    return [];
  }
}

async function markSeen(candidates: Candidate[]): Promise<void> {
  const db = getFirestore();
  const now = new Date().toISOString();
  let batch = db.batch();
  let n = 0;
  for (const c of candidates) {
    const normalized = normalizeUrl(c.url);
    batch.set(db.collection("seenUrls").doc(await rawKey(c.url)), { url: c.url, seenAt: now });
    batch.set(db.collection("seenUrls").doc(await normKey(c.url)), { url: c.url, normalized, seenAt: now });
    n += 2;
    if (n % 400 === 0) {
      await batch.commit();
      batch = db.batch();
    }
  }
  if (n % 400 !== 0) await batch.commit();
  await clearPending(candidates);
}

async function sha1Hex(s: string): Promise<string> {
  const bytes = new TextEncoder().encode(s);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, "0");
  return hex;
}

export async function runScan(opts: { routes: Route[] }): Promise<ScanSummary> {
  const runId = ulid();
  const lock = await acquireScanLock(runId);
  if (!lock.ok) {
    // No scanRun record: a declined scan did nothing, and writing one would
    // let health mistake it for a finished scan.
    return {
      runId,
      itemsFetched: 0,
      itemsPromoted: 0,
      llmCalls: 0,
      tokensUsed: 0,
      errors: [],
      skipped: `another scan holds the lock (${lock.heldBy}, since ${lock.since})`,
    };
  }
  try {
    return await scanLocked(runId, opts);
  } finally {
    await releaseScanLock(runId);
  }
}

async function scanLocked(
  runId: string,
  opts: { routes: Route[] },
): Promise<ScanSummary> {
  const startedAt = new Date().toISOString();
  // A scan that dies mid-flight used to write nothing at all, so a killed
  // pipeline was indistinguishable from a quiet one. The record is opened
  // here and closed at the end; a run left "running" with an old start is
  // a run that was killed, and the health endpoint reads it as such.
  const db0 = getFirestore();
  await db0.collection("scanRuns").doc(runId).set({
    id: runId,
    startedAt,
    status: "running",
    sourcesQueried: SOURCES.length,
  });
  const errors: string[] = [];

  const { candidates: fetched, errors: fetchErrors, perSource } =
    await fetchAll(SOURCES);
  errors.push(...fetchErrors);
  const fresh = await filterNewCandidates(fetched);
  // The arXiv gate (prefilter.ts, lexicon published in the schema). What it
  // holds back is recorded and marked seen: it was decided, by a rule.
  const { pass, held } = prefilter(fresh);
  // Rank, then drop exact repeats of one article (same normalized URL from
  // two feeds), then near-repeats by title. Ranking first means the survivor
  // of each group is the best-placed one.
  const nowMs = Date.now();
  const ranked0 = orderForClassification(pass, () => 0, Infinity);
  const deduped0 = titleDedupe(dedupeByUrl(ranked0));
  // A near-identical title already judged from the same publisher in the
  // last few days is a repeat, not news. Held, marked seen, counted.
  const recent = await loadRecentTitles(startedAt);
  const repeats: Candidate[] = [];
  const backlog: Candidate[] = [];
  for (const c of deduped0) {
    const pub = publisherOf(c);
    if (sameStoryAs(c.title, recent.filter((r) => r.publisher === pub).map((r) => r.title))) repeats.push(c);
    else backlog.push(c);
  }
  if (repeats.length) await markSeen(repeats);
  const { firstSeen, lost, abandoned, pendingTotal } = await trackPending(backlog, fetched, fresh, startedAt);
  const ageMin = (c: Candidate) => {
    const f = firstSeen.get(c.url);
    return f ? Math.max(0, (nowMs - Date.parse(f)) / 60_000) : 0;
  };
  const ordered = orderForClassification(backlog, ageMin, PAID_AFTER_MINUTES);
  const considered = ordered.slice(0, MAX_CANDIDATES_PER_SCAN);
  const paidEligible = considered.map((c) => ageMin(c) >= PAID_AFTER_MINUTES);
  const backlogOldestMinutes = backlog.length ? Math.round(Math.max(...backlog.map(ageMin))) : 0;
  if (held.length) {
    await recordPrefiltered(held, startedAt);
    await markSeen(held.map((h) => h.candidate));
  }

  // Pull the top established civilizations by activity so the classifier
  // can reuse their slugs instead of inventing near-miss variants (see
  // deep-dive: civilization-slug fragmentation is the #1 corroboration
  // blocker). Bounded to 60 to keep the prompt lean.
  const establishedCivs = await topActiveCivilizations(60);

  const priorRead = await readCooldowns();
  if (priorRead === null) errors.push("cooldown read failed; saved cooldowns left untouched");
  const priorCooldowns = priorRead ?? {};
  const {
    outputs,
    llmCalls,
    tokensUsed,
    errors: classifyErrors,
    classifierModel,
    batchesDeferred,
    benched,
    routesUsed,
    paidBatches,
    cooldowns,
  } = await classifyBatch(considered, {
    routes: opts.routes,
    establishedCivs,
    paidEligible,
    cooldowns: priorCooldowns,
  });
  try {
    if (priorRead !== null) await writeCooldowns(priorCooldowns, cooldowns, Date.now());
  } catch (err) {
    errors.push(`cooldown write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  errors.push(...classifyErrors);
  // classifyBatch returns one output per input, always. If it ever does not,
  // every pairing below is off by the difference and entries get hashed into
  // an append-only ledger against the wrong source — so refuse rather than
  // guess.
  if (outputs.length !== considered.length) {
    throw new Error(
      `classifier returned ${outputs.length} outputs for ${considered.length} inputs; refusing to pair them`,
    );
  }

  // Mark seen only what a model actually answered. A batch that every model
  // refused was never judged, and burning those URLs meant they could never
  // be reconsidered: measured over 24 hours, 887 of 1,850 candidates (48%)
  // were discarded this way while /api/health.json still read "running",
  // because a model had answered *some* batch that window.
  // December extended this to positions a short answer did not cover: a
  // model returning 0 items, or 20 of 25, had the rest marked seen as if
  // judged. 450 candidates in fifteen "ok" runs went that way.
  const unanswered = outputs.filter((o) => !wasJudged(o)).length;
  const judged = considered.filter((_, i) => wasJudged(outputs[i]));
  await markSeen(judged);
  try {
    await recordTitles(judged, startedAt);
  } catch (err) {
    errors.push(`recent-title write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (unanswered) {
    logger.warn(
      `[scan] ${unanswered}/${considered.length} candidates went unclassified and were left unseen for the next window`,
    );
  }

  let promoted = 0;
  for (let i = 0; i < outputs.length; i++) {
    const c = considered[i];
    const o = outputs[i];
    if (!isPromotable(o) || !o.category || !o.civilizationHint || !o.title || !o.summary) continue;
    try {
      // Fingerprints: merge what the producer already knew (arXiv API
      // gives us arxivId + DOI verbatim from the atom entry) with what
      // the regex extractor pulls from URL + excerpt. Producer-set
      // fingerprints win by being listed first in the merge.
      const fp = mergeFingerprints(
        c.fingerprints ?? {},
        extractFingerprints({ url: c.url, excerpt: c.excerpt }),
      );
      // Canonical resolution: use producer-set canonical fields when the
      // producer already knows them (arXiv API always sets them), else
      // unwrap known aggregators via a bounded HEAD.
      // canonicalUrl is recorded only when someone actually knows it — the
      // producer (arXiv, NVD) or a followed redirect. A producer that knows
      // the publisher but not the article, like a Google News item, leaves
      // it unset rather than repeating the aggregator link as "canonical".
      const resolved: { canonicalUrl?: string; canonicalDomain: string; resolvedAt: string } | null =
        c.canonicalDomain
          ? {
              ...(c.canonicalUrl && { canonicalUrl: c.canonicalUrl }),
              canonicalDomain: c.canonicalDomain,
              resolvedAt: new Date().toISOString(),
            }
          : await resolveCanonical(c.url);
      const canonicalDomain =
        resolved?.canonicalDomain ?? canonicalHostname(c.domain);
      const sourceTier = c.sourceTier ?? tierOf(canonicalDomain);
      // Occurred-at defense in depth: an unparseable pubDate falls back
      // to now(), so a bad date can never abort promotion.
      let occurredAt = new Date().toISOString();
      if (c.publishedAt) {
        const d = new Date(c.publishedAt);
        if (!Number.isNaN(d.getTime())) occurredAt = d.toISOString();
      }

      await promoteEvent({
        civilizationHint: o.civilizationHint,
        civilizationName: o.civilizationName || o.civilizationHint,
        category: o.category,
        title: o.title,
        summary: o.summary,
        occurredAt,
        actors: o.actors,
        tags: o.tags,
        source: {
          url: c.url,
          domain: c.domain,
          title: c.title,
          fetchedAt: startedAt,
          // 300 characters, not 2000. This text is a publisher's, and it is
          // hashed permanently into every entry, where it can never be
          // taken down. The model still reads up to 800 characters; the
          // entry keeps the opening, enough to show what it judged on.
          // Entries recorded before 2026-12-04 hold up to 2,000.
          rawExcerpt: c.excerpt.slice(0, RAW_EXCERPT_CHARS),
          ...(resolved?.canonicalUrl && { canonicalUrl: resolved.canonicalUrl }),
          canonicalDomain,
          sourceTier,
          ...(c.language && { language: c.language }),
          ...(resolved && { resolvedAt: resolved.resolvedAt }),
          ...(isEmpty(fp) ? {} : { fingerprints: fp }),
        },
        identifiers: isEmpty(fp) ? undefined : fp,
      });
      promoted++;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Judge the new entries against the whole window under one rule, once,
  // rather than each against its own file as it was written. Promote-only.
  // Best-effort: the entries are already committed, and a failure here is
  // retried by the next scan that promotes anything.
  let confirmedNow = 0;
  if (promoted > 0) {
    try {
      confirmedNow = (await reconcileConfidence({ mode: "promote" })).promoted.length;
    } catch (err) {
      errors.push(`corroboration pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Tally why items were dropped — without this, a silent parsing or
  // validation failure looks identical to "nothing relevant today".
  const dropReasons: Record<string, number> = {};
  for (const o of outputs) {
    if (o.keep) continue;
    const key = (o.reason || "unstated").slice(0, 80);
    dropReasons[key] = (dropReasons[key] ?? 0) + 1;
  }

  const summary: ScanSummary = {
    runId,
    itemsFetched: fetched.length,
    itemsPromoted: promoted,
    llmCalls,
    tokensUsed,
    errors,
  };

  const db = getFirestore();
  await db.collection("scanRuns").doc(runId).set({
    id: runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    // "ok" only when a model actually answered. A scan that fetched and
    // considered items but had every model refuse is not a quiet day.
    status: classifierModel
      ? "ok"
      : considered.length > 0
        ? "no-classifier"
        : "nothing-to-classify",
    classifierModel: classifierModel ?? null,
    batchesDeferred,
    sourcesQueried: SOURCES.length,
    itemsFetched: summary.itemsFetched,
    itemsConsidered: considered.length,
    // Put to the models and judged by none of them. Health reads the share
    // of these across recent runs: a model answering one batch in four kept
    // the register "running" while it recorded nothing.
    itemsUnclassified: unanswered,
    modelsBenched: benched,
    routesUsed,
    // Batches judged by a paid route. Published, because the register says
    // its classification is free and must be able to say how often it was not.
    paidBatches,
    // The backlog, measured (see trackPending): fresh items waiting after
    // gating and dedupe, the oldest one's wait, items that aged out of their
    // feed unjudged since the last scan, and what the arXiv gate held back.
    backlog: backlog.length,
    backlogOldestMinutes,
    pendingTotal,
    itemsLost: lost,
    // Pending a week whatever their source did; abandoned, not lost.
    itemsAbandoned: abandoned,
    // Near-identical titles already judged from the same publisher.
    itemsRepeated: repeats.length,
    itemsPrefiltered: held.length,
    itemsPromoted: summary.itemsPromoted,
    entriesConfirmed: confirmedNow,
    llmCalls: summary.llmCalls,
    tokensUsed: summary.tokensUsed,
    errors: summary.errors,
    dropReasons,
    perSource,
  });

  return summary;
}
