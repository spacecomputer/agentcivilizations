#!/usr/bin/env node
// The standalone verifier.
//
// It reads Firestore's public REST endpoints directly and recomputes
// every hash locally. It needs no account, no key, and nothing from the
// register but the numbers it is checking. If this program disagrees
// with agentcivilizations.org, believe this program.

import { readFileSync } from "node:fs";
import { decodeFirestore } from "./firestore.js";
import {
  checkReveals,
  inclusionProof,
  ledgerInclusionProof,
  normalizeLedgerBundle,
  normalizeReveals,
  OTS_LIMIT,
  rootAlgoOf,
  verifyChain,
  verifyCheckpoints,
  verifyInclusion,
  verifyLedger,
  verifyLedgerInclusion,
  verifyRoot,
  type LedgerBundle,
  type LedgerCheckpoint,
  type LedgerFailure,
  type LedgerHead,
  type LedgerRecord,
  type VerifiableEvent as Event,
  type VerifiableRoot as Root,
} from "./index.js";

const FIRESTORE_BASE =
  process.env.FIRESTORE_BASE ??
  "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents";

const PAGE = 300;

async function runQuery(structuredQuery: unknown): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${FIRESTORE_BASE}:runQuery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) throw new Error(`Firestore query failed: ${res.status} ${await res.text()}`);
  const rows = (await res.json()) as Array<{ document?: { fields: Record<string, unknown> } }>;
  return rows.filter((r) => r.document).map((r) => decodeFirestore(r.document!.fields));
}

async function fetchEvents(civilizationId: string): Promise<Event[]> {
  return (await runQuery({
    from: [{ collectionId: "events" }],
    where: {
      fieldFilter: {
        field: { fieldPath: "civilizationId" },
        op: "EQUAL",
        value: { stringValue: civilizationId },
      },
    },
    orderBy: [{ field: { fieldPath: "seq" }, direction: "ASCENDING" }],
  })) as Event[];
}

// The same window computeDailyRoot seals: recordedAt within the UTC day.
// Paged on recordedAt so a busy day is not truncated.
async function fetchDayEvents(day: string): Promise<Event[]> {
  const out: Event[] = [];
  let cursor = `${day}T00:00:00.000Z`;
  const end = `${day}T23:59:59.999Z`;
  for (;;) {
    const page = (await runQuery({
      from: [{ collectionId: "events" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "recordedAt" }, op: "GREATER_THAN_OR_EQUAL", value: { stringValue: cursor } } },
            { fieldFilter: { field: { fieldPath: "recordedAt" }, op: "LESS_THAN_OR_EQUAL", value: { stringValue: end } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: "recordedAt" }, direction: "ASCENDING" }],
      limit: PAGE,
    })) as Event[];
    const fresh = page.filter((e) => !out.some((o) => o.id === e.id));
    out.push(...fresh);
    if (page.length < PAGE || fresh.length === 0) break;
    cursor = page[page.length - 1].recordedAt;
  }
  return out;
}

async function fetchRoot(day: string): Promise<Root | null> {
  const res = await fetch(`${FIRESTORE_BASE}/roots/${day}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore fetch failed: ${res.status}`);
  const doc = (await res.json()) as { fields: Record<string, unknown> };
  return decodeFirestore(doc.fields) as unknown as Root;
}

async function fetchEvent(id: string): Promise<Event | null> {
  const res = await fetch(`${FIRESTORE_BASE}/events/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore fetch failed: ${res.status}`);
  const doc = (await res.json()) as { fields: Record<string, unknown> };
  return decodeFirestore(doc.fields) as unknown as Event;
}

const USAGE = `agent-civilizations-verify — recompute the register's hashes locally

  --civilization=<id>    walk one file's chain: every contentHash, prevHash and seq
  --root=YYYY-MM-DD      reseal a day from its entries and compare with the sealed root
  --event=<id>           prove one entry is inside its day's sealed root
  --ledger <file|url>    verify the hack ledger: every record's hash, seq and prevHash,
                         every daily checkpoint, and the head. A file or URL holds the
                         records (and checkpoints, head); with no value, or "firestore",
                         the public Firestore endpoints are read
  --checkpoint <day>     verify one daily checkpoint (YYYY-MM-DD) and the chain up to it
                         (used with --ledger it checks that day only, not later records)
  --record <id>          verify one ledger record and walk forward to the checkpoint
                         that seals it (aliases: --claim, --hack)
  --reveals <file>       check revealed names and quotes against their commitments:
                         revealed-ok, withdrawn, unrevealed (a warning) or MISMATCH
  --json                 machine-readable output

Options take "--flag value" or "--flag=value".
Reads public Firestore REST endpoints; no account or key is needed.
Exit codes: 0 verified · 2 mismatch · 1 error · 64 usage.`;

const VALUE_FLAGS = new Set([
  "civilization", "root", "event", "ledger", "checkpoint", "record", "claim", "hack", "reveals",
]);
const BOOL_FLAGS = new Set(["json", "help"]);

// "--x=y" and "--x y" both work; the value is everything after the first "=".
// An unknown flag, a stray word or a missing value is a usage error (64).
export function parseArgs(argv: string[]): { args: Record<string, string>; error?: string } {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) return { args, error: `unexpected argument: ${token}` };
    const eq = token.indexOf("=");
    const name = token.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOL_FLAGS.has(name)) {
      args[name] = inline === undefined ? "true" : inline;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) return { args, error: `unknown option: --${name}` };
    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i++;
      } else if (name === "ledger") {
        value = "firestore";
      } else {
        return { args, error: `--${name} needs a value` };
      }
    }
    if (value === "") return { args, error: `--${name} needs a value` };
    args[name] = value;
  }
  return { args };
}

// ----------------------------------------------------------- the ledger

async function pagedRows(collectionId: string, field: string, after: unknown, kind: "integerValue" | "stringValue") {
  const out: Array<Record<string, unknown>> = [];
  let cursor = after;
  for (;;) {
    const page = await runQuery({
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: "GREATER_THAN",
          value: { [kind]: String(cursor) },
        },
      },
      orderBy: [{ field: { fieldPath: field }, direction: "ASCENDING" }],
      limit: PAGE,
    });
    out.push(...page);
    if (page.length < PAGE) break;
    cursor = page[page.length - 1][field];
  }
  return out;
}

async function fetchLedgerFromFirestore(): Promise<LedgerBundle> {
  const records = (await pagedRows("ledger", "seq", -1, "integerValue")) as unknown as LedgerRecord[];
  const checkpoints = (await pagedRows("ledgerCheckpoints", "id", "", "stringValue")) as unknown as LedgerCheckpoint[];
  const res = await fetch(`${FIRESTORE_BASE}/ledgerHead/main`);
  let head: LedgerHead | null = null;
  if (res.ok) head = decodeFirestore(((await res.json()) as { fields: Record<string, unknown> }).fields) as unknown as LedgerHead;
  else if (res.status !== 404) throw new Error(`Firestore fetch failed: ${res.status}`);
  return { records, checkpoints, head };
}

async function readJson(src: string): Promise<unknown> {
  if (/^https?:\/\//.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`fetch ${src} failed: ${res.status}`);
    return res.json();
  }
  return JSON.parse(readFileSync(src, "utf8"));
}

async function loadLedger(src: string): Promise<LedgerBundle> {
  return src === "firestore" || src === "true" ? fetchLedgerFromFirestore() : normalizeLedgerBundle(await readJson(src));
}

function failureLines(failures: LedgerFailure[], max = 10): string {
  const lines = failures.slice(0, max).map((f) => `          ${f.code}${f.recordId ? ` ${f.recordId}` : ""}${f.day ? ` (${f.day})` : ""}: ${f.detail}`);
  if (failures.length > max) lines.push(`          ... and ${failures.length - max} more`);
  return lines.join("\n");
}

async function runLedger(args: Record<string, string>, emit: (obj: unknown, human: string) => void): Promise<number> {
  const bundle = await loadLedger(args.ledger ?? "firestore");
  const recordId = args.record ?? args.claim ?? args.hack;
  if (!bundle.records.length) {
    // A ledger nobody has minted into yet is empty, not broken: exit 0. A
    // head or checkpoint with no records behind it IS broken, and a
    // question about one record or checkpoint has no answer.
    const bare = !bundle.head && !bundle.checkpoints.length && args.checkpoint === undefined && recordId === undefined && args.reveals === undefined;
    if (bare) {
      emit({ ledger: { ok: true, empty: true, total: 0, verified: 0, failures: [], warnings: [], summary: [], limits: [] } }, "ledger empty");
      return 0;
    }
    if (bundle.head || bundle.checkpoints.length) {
      const result = await verifyLedger([], { checkpoints: bundle.checkpoints, head: bundle.head, now: new Date() });
      emit({ ledger: result }, `BROKEN    the ledger has no records but a head or checkpoint exists\n${failureLines(result.failures)}`);
      return 2;
    }
    console.error("The ledger has no records.");
    return 1;
  }
  const now = new Date();
  const focused = (args.checkpoint !== undefined || recordId !== undefined) && args.reveals === undefined;
  let code = 0;
  const human: string[] = [];
  const out: Record<string, unknown> = {};

  const sorted = [...bundle.records].sort((a, b) => a.seq - b.seq);

  if (!focused) {
    const result = await verifyLedger(bundle.records, { checkpoints: bundle.checkpoints, head: bundle.head, now });
    out.ledger = result;
    if (result.ok) {
      human.push(`VERIFIED  ${result.total} ledger ${result.total === 1 ? "record" : "records"}: every contentHash recomputed, every prevHash links, seq unbroken from the charter.\n          ${result.checkpointsChecked} ${result.checkpointsChecked === 1 ? "checkpoint matches" : "checkpoints match"} the chain${bundle.head ? "; ledgerHead/main matches the last record" : ""}.`);
    } else {
      human.push(`BROKEN    the ledger fails ${result.failures.length} ${result.failures.length === 1 ? "check" : "checks"}; ${result.verified} of ${result.total} records have none.\n${failureLines(result.failures)}`);
      code = 2;
    }
    for (const x of result.summary) human.push(`          ${x}`);
    for (const w of result.warnings) human.push(`WARNING   ${w}`);
    for (const l of result.limits) human.push(`NOTE      ${l}`);
  }

  if (args.checkpoint !== undefined) {
    const day = args.checkpoint;
    const cp = bundle.checkpoints.find((c) => c.id === day);
    if (!cp) {
      console.error(`No checkpoint for ${day}`);
      return 1;
    }
    // The chain up to the checkpoint, and every checkpoint through it.
    const prefix = sorted.filter((r) => r.seq <= cp.seq);
    const chain = await verifyLedger(prefix, {
      checkpoints: bundle.checkpoints.filter((c) => c.id <= day),
      now,
    });
    out.checkpoint = { day, headHash: cp.headHash, seq: cp.seq, ...chain };
    if (chain.ok) {
      human.push(`VERIFIED  checkpoint ${day}: ${cp.recordCount} ${cp.recordCount === 1 ? "record" : "records"}, seq ${cp.firstSeq}..${cp.seq}, head ${cp.headHash}\n          chain recomputed from the charter to the head; ${cp.otsProof ? "an OpenTimestamps proof is attached" : "no OpenTimestamps proof is attached yet"}.\n          NOTE      ${OTS_LIMIT}`);
    } else {
      human.push(`MISMATCH  checkpoint ${day}\n${failureLines(chain.failures)}`);
      code = 2;
    }
  }

  if (recordId !== undefined) {
    const rec = sorted.find((r) => r.id === recordId);
    if (!rec) {
      console.error(`No ledger record ${recordId}`);
      return 1;
    }
    const proof = ledgerInclusionProof(sorted, bundle.checkpoints, recordId);
    if (!proof) {
      out.record = { id: recordId, sealed: false };
      human.push(`UNSEALED  ${recordId} (seq ${rec.seq}, recorded ${rec.recordedAt}) is not covered by a checkpoint yet.`);
      if (code === 0) code = 1;
    } else {
      const own = await verifyLedger(sorted.filter((r) => r.seq <= proof.checkpoint.seq), { now });
      const failuresForSegment = own.failures.filter((f) => f.seq === undefined || f.seq >= rec.seq);
      const inc = await verifyLedgerInclusion(proof);
      const cpCheck = await verifyCheckpoints(sorted, bundle.checkpoints.filter((c) => c.id <= proof.checkpoint.id), now);
      const cpFailures = cpCheck.failures.filter((f) => f.day === proof.checkpoint.id);
      const ok = inc.ok && failuresForSegment.length === 0 && cpFailures.length === 0;
      out.record = { id: recordId, seq: rec.seq, checkpoint: proof.checkpoint.id, headHash: proof.checkpoint.headHash, steps: inc.steps, ok, reason: inc.reason, failures: [...failuresForSegment, ...cpFailures] };
      human.push(
        ok
          ? `VERIFIED  ${recordId} (seq ${rec.seq}) is inside the ${proof.checkpoint.id} checkpoint.\n          ${inc.steps} ${inc.steps === 1 ? "record" : "records"} chain from it to head ${proof.checkpoint.headHash}.\n          anchor: ${proof.checkpoint.otsProof ? "OpenTimestamps proof attached" : "no OpenTimestamps proof attached yet"}.\n          NOTE      ${OTS_LIMIT}`
          : `MISMATCH  ${recordId}\n${inc.reason ? `          ${inc.reason}\n` : ""}${failureLines([...failuresForSegment, ...cpFailures])}`,
      );
      if (!ok) code = 2;
    }
  }

  if (args.reveals !== undefined) {
    const reveals = normalizeReveals(await readJson(args.reveals));
    const rv = await checkReveals(sorted, reveals);
    out.reveals = rv;
    const count = (s: string) => rv.items.filter((i) => i.status === s).length;
    human.push(`REVEALS   ${count("revealed-ok")} revealed-ok · ${count("withdrawn")} withdrawn · ${count("unrevealed")} unrevealed · ${count("MISMATCH")} MISMATCH`);
    for (const i of rv.items) {
      if (i.status === "MISMATCH") human.push(`MISMATCH  ${i.recordId}${i.fieldPath}: ${i.detail}`);
      else if (i.status === "withdrawn") human.push(`withdrawn ${i.recordId}${i.fieldPath}${i.detail ? ` (${i.detail})` : ""}`);
      else if (i.status === "unrevealed") human.push(`WARNING   unrevealed ${i.recordId}${i.fieldPath}`);
    }
    for (const o of rv.orphans) human.push(`WARNING   reveal ${o.c} matches no commitment in the ledger`);
    if (!rv.ok) code = 2;
  }

  emit(out, human.join("\n"));
  return code;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(parsed.error + "\n\n" + USAGE);
    process.exit(64);
  }
  const args = parsed.args;
  if (args.help === "true") {
    console.log(USAGE);
    process.exit(0);
  }
  const asJson = args.json === "true";
  const emit = (obj: unknown, human: string) => {
    console.log(asJson ? JSON.stringify(obj, null, 2) : human);
  };

  const ids = [args.record, args.claim, args.hack].filter((x) => x !== undefined);
  if (new Set(ids).size > 1) {
    console.error("--record, --claim and --hack are aliases; give one id\n\n" + USAGE);
    process.exit(64);
  }
  if (args.ledger !== undefined || args.checkpoint !== undefined || ids.length > 0 || args.reveals !== undefined) {
    process.exit(await runLedger(args, emit));
  }

  if (args.civilization) {
    const events = await fetchEvents(args.civilization);
    if (!events.length) {
      console.error(`No entries for file ${args.civilization}`);
      process.exit(1);
    }
    const result = await verifyChain(events);
    emit(
      result,
      result.ok
        ? `VERIFIED  ${result.verified} ${result.verified === 1 ? "entry" : "entries"} in ${args.civilization}: every contentHash recomputed, every prevHash links, seq unbroken.`
        : `BROKEN    ${args.civilization} at entry ${result.brokenAt} (${result.reason}); ${result.verified} ${result.verified === 1 ? "entry" : "entries"} verified before it.`,
    );
    process.exit(result.ok ? 0 : 2);
  }

  if (args.root) {
    const root = await fetchRoot(args.root);
    if (!root) {
      console.error(`No sealed root for ${args.root}`);
      process.exit(1);
    }
    const events = await fetchDayEvents(args.root);
    const result = await verifyRoot(root, events.map((e) => e.contentHash));
    const counted = events.length === root.eventCount;
    emit(
      { ...result, day: args.root, entriesFetched: events.length, entriesSealed: root.eventCount, countMatches: counted },
      result.ok
        ? `VERIFIED  ${args.root}: ${events.length} ${events.length === 1 ? "entry reseals" : "entries reseal"} to ${result.claimed} under ${result.algo}.`
        : `MISMATCH  ${args.root} under ${result.algo}\n          sealed   ${result.claimed}\n          resealed ${result.computed} from ${events.length} entries (root claims ${root.eventCount}).`,
    );
    process.exit(result.ok ? 0 : 2);
  }

  if (args.event) {
    const event = await fetchEvent(args.event);
    if (!event) {
      console.error(`No entry ${args.event}`);
      process.exit(1);
    }
    const day = String(event.recordedAt).slice(0, 10);
    const root = await fetchRoot(day);
    if (!root) {
      console.error(`Entry ${args.event} was recorded on ${day}, which is not sealed yet.`);
      process.exit(1);
    }
    if (rootAlgoOf(root) !== "merkle-v2") {
      // flat-v1 proves the day's set, not one entry's place in it.
      const events = await fetchDayEvents(day);
      const result = await verifyRoot(root, events.map((e) => e.contentHash));
      const present = events.some((e) => e.contentHash === event.contentHash);
      emit(
        { day, algo: result.algo, inclusion: present && result.ok, resealed: result.ok, note: "flat-v1 has no per-entry proof; the whole day was resealed instead" },
        present && result.ok
          ? `VERIFIED  ${args.event} is among the ${events.length} entries that reseal to ${day}'s root (flat-v1 has no per-entry proof, so the day was resealed in full).`
          : `MISMATCH  ${args.event} could not be shown inside ${day}'s root.`,
      );
      process.exit(present && result.ok ? 0 : 2);
    }
    const events = await fetchDayEvents(day);
    const proof = await inclusionProof(events.map((e) => e.contentHash), event.contentHash, day);
    if (!proof) {
      console.error(`Entry ${args.event} is not among ${day}'s sealed entries.`);
      process.exit(2);
    }
    const check = await verifyInclusion(proof, root.merkleRoot);
    emit(
      { ...check, day, proof },
      check.ok
        ? `VERIFIED  ${args.event} is inside ${day}'s sealed root.\n          ${proof.path.length} sibling hashes over ${proof.treeSize} entries fold to ${check.claimed}.`
        : `MISMATCH  ${args.event}\n          sealed   ${check.claimed}\n          computed ${check.computed}`,
    );
    process.exit(check.ok ? 0 : 2);
  }

  console.error(USAGE);
  process.exit(64);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
