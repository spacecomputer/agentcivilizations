"use client";
// Browser-side reads of the hack ledger and its reveals.
//
// The ledger itself (clear enums, ids, dates, commitments) comes from
// Firestore's REST endpoints. Every word a reader sees about a hack comes
// from a `ledgerReveals/{hex}` document fetched LIVE here and never at
// build time, so withdrawing a reveal removes the text from the next page
// view and from no static file. Each reveal is recomputed against its
// commitment with the verify package's verifyReveal (WebCrypto) before it is
// shown, and the page says so.

import { verifyReveal } from "@agent-civilizations/verify";
import { decodeFields, restBase } from "@/lib/firestore-rest";
import { revealDocId, type Checkpoint, type LedgerData, type LedgerRec } from "@/lib/ledger-model";

export interface RevealDoc {
  c: string;
  recordId: string;
  fieldPath: string;
  salt: string;
  value: unknown;
  revealedAt?: string;
}

interface Fixture {
  records: LedgerRec[];
  checkpoints: Checkpoint[];
  reveals: RevealDoc[];
}

// Local preview only. NEXT_PUBLIC_HACKS_FIXTURE is unset in every production
// build, so the bundler removes this branch, the import and the fixture file
// with it; scripts/check-out.mjs then checks the built output for the
// fixture's values to prove it.
let fixturePromise: Promise<Fixture> | null = null;
function loadFixture(): Promise<Fixture> | null {
  if (process.env.NEXT_PUBLIC_HACKS_FIXTURE !== "1") return null;
  fixturePromise ??= import("../__fixtures__/hacks/ledger.json").then((m) => m.default as unknown as Fixture);
  return fixturePromise;
}

const PAGE = 300;

async function runQuery(query: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${restBase()}:runQuery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery: query }),
  });
  if (!res.ok) throw new Error(`ledger read failed: ${res.status}`);
  const rows = (await res.json()) as Array<{ document?: { fields: Record<string, unknown> } }>;
  return rows.filter((r) => r.document).map((r) => decodeFields(r.document!.fields));
}

async function paged(collectionId: string, field: string, after: number | string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let cursor = after;
  for (let i = 0; i < 200; i++) {
    const page = await runQuery({
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: "GREATER_THAN",
          value: typeof cursor === "number" ? { integerValue: String(cursor) } : { stringValue: cursor },
        },
      },
      orderBy: [{ field: { fieldPath: field }, direction: "ASCENDING" }],
      limit: PAGE,
    });
    out.push(...page);
    if (page.length < PAGE) break;
    cursor = page[page.length - 1][field] as number | string;
  }
  return out;
}

let ledgerPromise: Promise<LedgerData> | null = null;

/** The whole ledger and its daily checkpoints, once per page view. */
export function loadLedger(): Promise<LedgerData> {
  const fx = loadFixture();
  if (fx) return fx.then((f) => ({ records: f.records, checkpoints: f.checkpoints }));
  ledgerPromise ??= (async () => ({
    records: (await paged("ledger", "seq", -1)) as unknown as LedgerRec[],
    checkpoints: (await paged("ledgerCheckpoints", "id", "")) as unknown as Checkpoint[],
  }))();
  ledgerPromise.catch(() => {
    ledgerPromise = null;
  });
  return ledgerPromise;
}

/** null when no such document exists; throws on any other failure. */
async function fetchRevealDoc(c: string): Promise<RevealDoc | null> {
  const fx = loadFixture();
  if (fx) return (await fx).reveals.find((r) => r.c === c) ?? null;
  const id = revealDocId(c);
  if (!id) return null;
  // no-store: a withdrawn reveal must not be served from any HTTP cache.
  const res = await fetch(`${restBase()}/ledgerReveals/${id}`, { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`reveal read failed: ${res.status}`);
  const doc = (await res.json()) as { fields: Record<string, unknown> };
  return { ...(decodeFields(doc.fields) as unknown as RevealDoc), c };
}

export type RevealState =
  /** Fetched and recomputed to its commitment in this browser. */
  | { phase: "verified"; value: unknown }
  /** A document exists but does not recompute to the commitment. Never shown. */
  | { phase: "mismatch" }
  /** No document: withdrawn, or not yet written. */
  | { phase: "gone" }
  /** The read itself failed. */
  | { phase: "error" };

// Only de-duplicates the several components that ask for one field within a
// single render pass. A settled value is never kept longer than this, so an
// open tab cannot go on showing text that has since been withdrawn.
const REVEAL_TTL_MS = 15_000;
const cache = new Map<string, { at: number; p: Promise<RevealState> }>();

/** A withdrawal record naming this field is authoritative: nothing is fetched or shown. */
export function isWithdrawn(
  rec: Pick<LedgerRec, "id">,
  fieldPath: string,
  withdrawals?: ReadonlyMap<string, unknown>,
): boolean {
  return withdrawals?.has(`${rec.id}${fieldPath}`) === true;
}

/**
 * Fetch and check the reveal for the commitment held at `fieldPath` of `rec`.
 * If `withdrawals` (the index built from the chain's withdrawal records) names
 * the field, the answer is "gone" without touching the network, even if a
 * reveal document has reappeared (restore, stale replica, half-failed delete).
 */
export function resolveReveal(
  rec: LedgerRec,
  fieldPath: string,
  withdrawals?: ReadonlyMap<string, unknown>,
): Promise<RevealState> {
  if (isWithdrawn(rec, fieldPath, withdrawals)) return Promise.resolve({ phase: "gone" });
  const c = rec[fieldPath.slice(1)];
  if (typeof c !== "string") return Promise.resolve({ phase: "gone" });
  const key = `${rec.id}${fieldPath}${c}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at > REVEAL_TTL_MS) cache.delete(key);
  let p = cache.get(key)?.p;
  if (!p) {
    p = (async (): Promise<RevealState> => {
      try {
        const doc = await fetchRevealDoc(c);
        if (!doc) return { phase: "gone" };
        // The document must name this very record and field, or a reveal
        // lifted from somewhere else would verify against its own commitment.
        if (doc.c !== c || doc.recordId !== rec.id || doc.fieldPath !== fieldPath) {
          return { phase: "mismatch" };
        }
        return (await verifyReveal(doc)) ? { phase: "verified", value: doc.value } : { phase: "mismatch" };
      } catch {
        return { phase: "error" };
      }
    })();
    cache.set(key, { at: Date.now(), p });
  }
  return p;
}
