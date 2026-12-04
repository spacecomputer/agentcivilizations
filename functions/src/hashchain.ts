import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { ulid } from "ulid";
import { computeContentHash, computeMerkleRoot, DEFAULT_ROOT_ALGO } from "@agent-civilizations/verify";
import type {
  Event,
  Civilization,
  Category,
  Confidence,
  Fingerprints,
  Source,
} from "@agent-civilizations/schema";
import { sharesFingerprint } from "./fingerprint.js";

export interface PromoteInput {
  civilizationHint: string;
  civilizationName: string;
  category: Category;
  title: string;
  summary: string;
  occurredAt: string;
  actors: string[];
  tags: string[];
  source: Source;
  identifiers?: Fingerprints;
}

// Slugify a civilization hint into a stable id.
function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-\s]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 60) || "unknown";
}

// A "merge key" for civilization slugs: lowercase, drop punctuation and
// trailing plural 's', sort the significant tokens alphabetically, and
// drop meaningless stopwords. Two hints that produce the same merge key
// name the same underlying grouping.
//
// This is deliberately conservative — false merges are worse than false
// splits (once merged, unrelated events share a chain thread). The rule:
//   openai-swarm ≡ swarm-openai      (order-insensitive)
//   agent-swarms ≡ agent-swarm       (plural collapse)
//   the-openai-agent ≡ openai-agent  (drop 'the', 'a', 'an')
// Distinct groupings that share a token but disagree on another (e.g.
// 'openai-swarm' vs 'anthropic-swarm') keep distinct keys.
const STOPWORDS = new Set(["the", "a", "an", "of", "for", "on", "in", "to"]);
function mergeKey(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/[^a-z0-9-\s]/g, "")
    .split(/[-\s]+/)
    .filter(Boolean)
    .filter((t) => !STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t))
    .sort()
    .join("-");
}

async function upsertCivilization(
  db: FirebaseFirestore.Firestore,
  hint: string,
  name: string,
  category: Category,
  occurredAt: string,
): Promise<Civilization> {
  const id = slugify(hint);
  const key = mergeKey(id);

  // First: does an alias-matched civilization already exist? If the key
  // is non-trivial (avoid matching everything to the same singleton), we
  // look up by mergeKey. This one query is bounded (each key stores the
  // merged civ id) so no scan.
  if (key.length >= 3) {
    const merged = await db
      .collection("civilizations")
      .where("mergeKey", "==", key)
      .limit(1)
      .get();
    if (!merged.empty) {
      const doc = merged.docs[0].data() as Civilization;
      // Track the new hint as an alias if it isn't already the id or in aliases.
      if (doc.id !== id && !doc.aliases.includes(id)) {
        await db
          .collection("civilizations")
          .doc(doc.id)
          .update({ aliases: [...doc.aliases, id] });
      }
      return doc;
    }
  }

  const ref = db.collection("civilizations").doc(id);
  const snap = await ref.get();
  if (!snap.exists) {
    const doc: Civilization & { mergeKey?: string } = {
      id,
      name,
      aliases: name === hint ? [] : [hint],
      summary: "",
      category,
      firstSeenAt: occurredAt,
      lastEventAt: occurredAt,
      openedAt: new Date().toISOString(),
      lastRecordedAt: new Date().toISOString(),
      eventCount: 0,
      confirmedCount: 0,
      candidateCount: 0,
      status: "active",
      headHash: null,
      // mergeKey is stored outside the Civilization schema — it's an
      // operational index for corroboration, not part of the register's
      // public identity.
      ...(key.length >= 3 && { mergeKey: key }),
    };
    await ref.set(doc);
    return doc;
  }
  return snap.data() as Civilization;
}

async function nextSeqForCivilization(
  db: FirebaseFirestore.Firestore,
  civId: string,
): Promise<{ seq: number; prevHash: string | null }> {
  const q = await db
    .collection("events")
    .where("civilizationId", "==", civId)
    .orderBy("seq", "desc")
    .limit(1)
    .get();
  if (q.empty) return { seq: 0, prevHash: null };
  const last = q.docs[0].data() as Event;
  return { seq: last.seq + 1, prevHash: last.contentHash };
}

export async function promoteEvent(input: PromoteInput): Promise<Event> {
  const db = getFirestore();
  const civ = await upsertCivilization(
    db,
    input.civilizationHint,
    input.civilizationName,
    input.category,
    input.occurredAt,
  );
  const { seq, prevHash } = await nextSeqForCivilization(db, civ.id);

  const base: Omit<Event, "contentHash"> = {
    id: ulid(),
    civilizationId: civ.id,
    title: input.title,
    summary: input.summary,
    occurredAt: input.occurredAt,
    recordedAt: new Date().toISOString(),
    category: input.category,
    confidence: "candidate" as Confidence,
    sources: [input.source],
    actors: input.actors,
    tags: input.tags,
    retracts: [],
    ...(input.identifiers && { identifiers: input.identifiers }),
    prevHash,
    seq,
  };
  const contentHash = await computeContentHash(base);
  const event: Event = { ...base, contentHash };

  const batch = db.batch();
  const eventRef = db.collection("events").doc(event.id);
  batch.set(eventRef, event);
  // lastEventAt is the file's LATEST OCCURRENCE, so it only ever moves
  // forward. An entry recorded today about something that happened in
  // 2024 extends the file backwards through firstSeenAt, never forwards.
  const civUpdate: Record<string, unknown> = {
    eventCount: FieldValue.increment(1),
    candidateCount: FieldValue.increment(1), // every entry enters as a candidate
    lastRecordedAt: base.recordedAt,
    headHash: contentHash,
  };
  if (input.occurredAt > civ.lastEventAt) civUpdate.lastEventAt = input.occurredAt;
  if (input.occurredAt < civ.firstSeenAt) civUpdate.firstSeenAt = input.occurredAt;
  batch.update(db.collection("civilizations").doc(civ.id), civUpdate);
  await batch.commit();

  // Confirmation is no longer decided here, one entry at a time against its
  // own file. The scan calls reconcileConfidence once after promoting, so
  // every new entry is judged against the whole window under one rule.
  return event;
}

// ---- corroboration -------------------------------------------------------
//
// CONFIRMED means corroborated by independent sources. Until 2026-12-02 the
// code did not test that. An entry was confirmed the moment any entry from
// another domain sat in the same file within thirty days, or any entry in
// another file shared two actors. Files are the classifier's grouping and
// they are noisy: a FORESIGHT-9 benchmark paper was "confirmed" by OpenAI's
// GPT-5.6 announcement, and an arXiv navigation paper by an NVIDIA warehouse
// post, because each pair had been filed together. Actor pairs fared no
// better — Anthropic + Claude co-occur in thousands of pairs of unrelated
// stories. Three entries in four read CONFIRMED.
//
// The rule now has two halves, and the file an entry sits in plays no part.
//
//   INDEPENDENT  different publishers (compared by registrable domain, so
//                emwap.eastmoney.com and wap.eastmoney.com are one), no
//                identifier in common, not both state-affiliated, neither
//                an aggregator whose peerhood is ignored.
//   SAME EVENT   at least one distinctive actor in common — named in no more
//                than DISTINCTIVE_ACTOR_MAX_SHARE of the register, with a
//                floor of DISTINCTIVE_ACTOR_FLOOR — AND titles and summaries
//                that overlap by at least MIN_CONTENT_SIMILARITY.
//
// The thresholds were set against the register itself: of 27 pairs drawn at
// random from those the rule accepts, judged by hand, 26 described one event.
// Missing a real corroboration leaves an entry a candidate, which the site
// already tells readers not to quote as established; accepting a false one
// tells them the opposite. The rule is built to err the first way.
//
// confidence, confidencePromotedAt and corroboratedAcrossCivs sit outside the
// hash preimage (packages/verify MUTABLE_FIELDS), so re-evaluating them never
// disturbs the chain.

import {
  CORROBORATION_WINDOW_DAYS,
  DISTINCTIVE_ACTOR_MAX_SHARE,
  DISTINCTIVE_ACTOR_FLOOR,
  MIN_CONTENT_SIMILARITY,
} from "@agent-civilizations/schema";
export {
  CORROBORATION_WINDOW_DAYS,
  DISTINCTIVE_ACTOR_MAX_SHARE,
  DISTINCTIVE_ACTOR_FLOOR,
  MIN_CONTENT_SIMILARITY,
};

export function eventDomains(e: Event): { canonical: string; tier: string | null }[] {
  return e.sources
    .map((s) => ({
      canonical: (s.canonicalDomain ?? s.domain).toLowerCase(),
      tier: s.sourceTier ?? null,
    }))
    .filter((d) => d.tier !== "aggregator-drop");
}

export function eventFingerprint(e: Event): Fingerprints {
  // Roll up the strongest set: prefer Event.identifiers when present,
  // otherwise merge the fingerprints from Event.sources.
  if (e.identifiers) return e.identifiers;
  const merged: Fingerprints = {};
  for (const s of e.sources) {
    if (!s.fingerprints) continue;
    if (merged.doi === undefined && s.fingerprints.doi) merged.doi = s.fingerprints.doi;
    if (merged.arxivId === undefined && s.fingerprints.arxivId) merged.arxivId = s.fingerprints.arxivId;
    if (merged.cve === undefined && s.fingerprints.cve) merged.cve = s.fingerprints.cve;
    if (merged.gitCommit === undefined && s.fingerprints.gitCommit) merged.gitCommit = s.fingerprints.gitCommit;
    if (merged.hnItemId === undefined && s.fingerprints.hnItemId) merged.hnItemId = s.fingerprints.hnItemId;
  }
  return merged;
}

// The publisher behind a hostname. Two subdomains of one site are one
// source. Heuristic rather than the full public-suffix list: the last two
// labels, or three where the second-to-last is a generic second level under
// a country code (sina.com.cn, bbc.co.uk). Where it over-merges — two
// substack newsletters, say — it errs toward fewer confirmations.
const SECOND_LEVEL = new Set(["com", "co", "org", "net", "gov", "edu", "ac", "or", "ne", "go"]);
export function registrableDomain(domain: string): string {
  const p = domain.toLowerCase().replace(/\.$/, "").split(".");
  if (p.length >= 3 && p[p.length - 1].length === 2 && SECOND_LEVEL.has(p[p.length - 2])) {
    return p.slice(-3).join(".");
  }
  return p.slice(-2).join(".");
}

export function independentSources(a: Event, b: Event): boolean {
  // Two state-affiliated outlets are not independent of each other: one
  // state's outlets carrying one state's account is a single source
  // wearing two mastheads. A state outlet paired with an independent one
  // still corroborates, which is the pairing that carries information.
  const stateOnly = (e: Event) =>
    e.sources.length > 0 && e.sources.every((s) => s.sourceTier === "state-affiliated");
  if (stateOnly(a) && stateOnly(b)) return false;
  // A shared identifier means one underlying report: two outlets running
  // one wire story, or two indexes listing one paper.
  if (sharesFingerprint(eventFingerprint(a), eventFingerprint(b))) return false;
  const pa = new Set(eventDomains(a).map((d) => registrableDomain(d.canonical)));
  const pb = new Set(eventDomains(b).map((d) => registrableDomain(d.canonical)));
  if (pa.size === 0 || pb.size === 0) return false;
  for (const d of pb) if (!pa.has(d)) return true;
  return false;
}

// Actor normalization lives in @agent-civilizations/schema so the web
// app's survey plates and the origins job compare actors exactly the
// way corroboration does. Re-exported here for the corroboration tests.
import { normalizeActor } from "@agent-civilizations/schema";
export { normalizeActor };

const actorSet = (e: Pick<Event, "actors">): Set<string> =>
  new Set((e.actors ?? []).map(normalizeActor).filter((x) => x.length >= 3));

// Words that carry no identity: function words and the vocabulary every
// story in this register shares. Titles and summaries are written in English
// by the classifier whatever the source language, so one list serves.
const CONTENT_STOPWORDS = new Set(
  ("about after against agent agents also among announced been being between could does from have " +
    "into more most only other over said says such than that their them then there these they this " +
    "those through under were what when which while will with would within your year years using " +
    "used uses based study paper report reports reported announces announce launches launch " +
    "introduces introduced company companies system systems model models multi new first data " +
    "security research researchers").split(" "),
);

export function contentWords(e: Pick<Event, "title" | "summary">): Set<string> {
  const out = new Set<string>();
  for (const tok of `${e.title ?? ""} ${e.summary ?? ""}`.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (tok.length >= 4 && !CONTENT_STOPWORDS.has(tok)) out.add(tok);
  }
  return out;
}

/** Jaccard overlap of the two entries' content words. */
export function contentSimilarity(
  a: Pick<Event, "title" | "summary">,
  b: Pick<Event, "title" | "summary">,
): number {
  const A = contentWords(a);
  const B = contentWords(b);
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  const union = A.size + B.size - inter;
  return union ? inter / union : 0;
}

export interface CorroborationContext {
  /** How many entries name each normalized actor. */
  actorFrequency: Map<string, number>;
  /** An actor named in at most this many entries is distinctive. */
  distinctiveMax: number;
}

export function corroborationContext(events: Array<Pick<Event, "actors">>): CorroborationContext {
  const actorFrequency = new Map<string, number>();
  for (const e of events) for (const a of actorSet(e)) actorFrequency.set(a, (actorFrequency.get(a) ?? 0) + 1);
  return {
    actorFrequency,
    distinctiveMax: Math.max(DISTINCTIVE_ACTOR_FLOOR, Math.ceil(DISTINCTIVE_ACTOR_MAX_SHARE * events.length)),
  };
}

export function sharedDistinctiveActors(
  a: Pick<Event, "actors">,
  b: Pick<Event, "actors">,
  ctx: CorroborationContext,
): string[] {
  const B = actorSet(b);
  return [...actorSet(a)].filter((x) => B.has(x) && (ctx.actorFrequency.get(x) ?? 0) <= ctx.distinctiveMax);
}

export function sameEvent(a: Event, b: Event, ctx: CorroborationContext): boolean {
  return (
    sharedDistinctiveActors(a, b, ctx).length >= 1 && contentSimilarity(a, b) >= MIN_CONTENT_SIMILARITY
  );
}

export function corroborates(a: Event, b: Event, ctx: CorroborationContext): boolean {
  return independentSources(a, b) && sameEvent(a, b, ctx);
}

export interface ReconcileResult {
  mode: "promote" | "full";
  evaluated: number;
  confirmed: number;
  promoted: string[];
  demoted: string[];
}

// Apply the rule to the register. Two modes:
//
//   promote  after a scan: entries recorded inside the window may have
//            gained a peer, so they are evaluated and promoted if they now
//            qualify. Never demotes — a reader who saw CONFIRMED yesterday
//            should not find CANDIDATE today because the vocabulary shifted.
//   full     re-evaluates every entry against the rule and moves it either
//            way. Run once when the rule changes, and the change recorded
//            under confidenceRevisions with every id it moved.
//
// The whole collection is read because "distinctive" is a property of the
// register, not of the window; at this size that is one read per entry.
export async function reconcileConfidence(opts: {
  mode: "promote" | "full";
  note?: string;
}): Promise<ReconcileResult> {
  const db = getFirestore();
  const all = (await db.collection("events").get()).docs.map((d) => d.data() as Event);
  // Retraction records and the entries they retract corroborate nothing.
  const retracted = new Set(all.flatMap((e) => e.retracts ?? []));
  const live = all.filter((e) => !(e.retracts && e.retracts.length) && !retracted.has(e.id));
  const ctx = corroborationContext(live);
  const windowMs = CORROBORATION_WINDOW_DAYS * 86_400_000;
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const time = (e: Event) => Date.parse(e.recordedAt);
  const sorted = [...live].sort((x, y) => time(x) - time(y));

  const promoted: Array<{ id: string; acrossCivs: boolean }> = [];
  const demoted: string[] = [];
  let evaluated = 0;
  let confirmed = 0;
  let lo = 0;
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    while (time(sorted[lo]) < time(e) - windowMs) lo++;
    if (opts.mode === "promote" && nowMs - time(e) > windowMs) continue;
    evaluated++;
    let peer: Event | null = null;
    for (let j = lo; j < sorted.length && time(sorted[j]) <= time(e) + windowMs; j++) {
      if (j !== i && corroborates(e, sorted[j], ctx)) {
        peer = sorted[j];
        break;
      }
    }
    if (peer) confirmed++;
    if (peer && e.confidence !== "confirmed") {
      promoted.push({ id: e.id, acrossCivs: peer.civilizationId !== e.civilizationId });
    } else if (!peer && e.confidence === "confirmed" && opts.mode === "full") {
      demoted.push(e.id);
    }
  }

  const writes: Array<(b: FirebaseFirestore.WriteBatch) => void> = [
    ...promoted.map((p) => (b: FirebaseFirestore.WriteBatch) =>
      b.update(db.collection("events").doc(p.id), {
        confidence: "confirmed",
        confidencePromotedAt: nowIso,
        corroboratedAcrossCivs: p.acrossCivs,
      }),
    ),
    ...demoted.map((id) => (b: FirebaseFirestore.WriteBatch) =>
      b.update(db.collection("events").doc(id), {
        confidence: "candidate",
        confidencePromotedAt: FieldValue.delete(),
        corroboratedAcrossCivs: FieldValue.delete(),
      }),
    ),
  ];
  for (let k = 0; k < writes.length; k += 400) {
    const batch = db.batch();
    for (const w of writes.slice(k, k + 400)) w(batch);
    await batch.commit();
  }

  if (opts.mode === "full" && (promoted.length || demoted.length)) {
    await db.collection("confidenceRevisions").doc(nowIso).set({
      at: nowIso,
      note: opts.note ?? "",
      rule: {
        windowDays: CORROBORATION_WINDOW_DAYS,
        distinctiveActorMaxShare: DISTINCTIVE_ACTOR_MAX_SHARE,
        distinctiveActorFloor: DISTINCTIVE_ACTOR_FLOOR,
        minContentSimilarity: MIN_CONTENT_SIMILARITY,
      },
      evaluated,
      confirmedAfter: confirmed,
      promoted: promoted.map((p) => p.id),
      demoted,
    });
  }
  return { mode: opts.mode, evaluated, confirmed, promoted: promoted.map((p) => p.id), demoted };
}

/** Seals `day`. Returns false when the day recorded nothing and so has no root. */
export async function computeDailyRoot(day: string): Promise<boolean> {
  // A day is sealed once it is over. Sealing today would freeze a root over
  // a partial day and leave the rest of it outside every root.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= new Date().toISOString().slice(0, 10)) {
    throw new Error(`refusing to seal ${day}: only completed UTC days can be sealed`);
  }
  const db = getFirestore();
  // Already sealed: leave it. A second write used to replace the root and
  // erase the stamp (otsProof) and Bitcoin attestation attached to it.
  if ((await db.collection("roots").doc(day).get()).exists) return true;
  const start = `${day}T00:00:00.000Z`;
  const end = `${day}T23:59:59.999Z`;
  const q = await db
    .collection("events")
    .where("recordedAt", ">=", start)
    .where("recordedAt", "<=", end)
    .get();
  const hashes = q.docs.map((d) => (d.data() as Event).contentHash);
  // A day with no entries is not sealed — an empty root would serve
  // sha256("") as the ledger's public face and prove nothing.
  if (hashes.length === 0) return false;
  const civs = new Set(q.docs.map((d) => (d.data() as Event).civilizationId));
  // New days seal under the RFC 6962 tree so a reader can prove one entry
  // belongs to the day. Days sealed before it keep their flat-v1 root and
  // their Bitcoin anchor; roots are never recomputed.
  const merkleRoot = await computeMerkleRoot(hashes, DEFAULT_ROOT_ALGO);

  // Link to the most recent existing root, not literally day-1 — quiet
  // days are skipped, and the chain of roots must stay unbroken across them.
  const prevQ = await db
    .collection("roots")
    .where("id", "<", day)
    .orderBy("id", "desc")
    .limit(1)
    .get();
  const prevRootHash = prevQ.empty
    ? null
    : (prevQ.docs[0].data() as { merkleRoot: string }).merkleRoot;

  // create(), not set(): if another run sealed the day meanwhile this fails
  // rather than overwrites.
  try {
    await db.collection("roots").doc(day).create({
      id: day,
      merkleRoot,
      rootAlgo: DEFAULT_ROOT_ALGO,
      eventCount: hashes.length,
      civilizationCount: civs.size,
      computedAt: new Date().toISOString(),
      prevRootHash,
    });
  } catch (err) {
    // 6 = ALREADY_EXISTS: a concurrent run sealed it first. Same day, same
    // entries, so nothing is lost; the first writer's root stands.
    if ((err as { code?: number }).code !== 6) throw err;
  }
  return true;
}
