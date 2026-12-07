// What the retractions in a ledger actually do. One pure function, used by
// the verifier's summary and by anything that derives a number from the
// chain (a grade, the agent count, the hack list), so every derived number
// can be explained from the chain alone.
//
// The rules (monotonic and permanent):
//   * A retraction may target any EARLIER record except the charter,
//     another retraction, a withdrawal, or a record that is already
//     directly retracted. There is no un-retract: a restored fact is a new
//     record. The FIRST retraction of an id wins (its reason and date).
//   * A claim is effectively retracted when it is directly retracted, OR
//     its hack (objectId) is, OR any subject it names (subjectIds,
//     claimantId, agentAction.deployerId, agentAction.evaluatorId) is.
//     Cascade is by reference, not by time.
//   * Disputes and withdrawals never cascade. A dispute on a retracted
//     record stays as inert history; it is not in the effective set.
//
// A retraction that breaks a rule is IGNORED with a warning, never a
// failure: a chain that fails verification forever over a semantic slip is
// worse than an ignored record. The mint refuses such retractions; the
// verifier's hard failures are only the charter and unknown ids, which
// verifyLedger reports itself.

import type { LedgerRecord } from "./ledger.js";

export type EffectiveVia = "direct" | "hack" | "subject";

export interface EffectiveRetraction {
  via: EffectiveVia;
  /** The retraction record that took effect (the first for a direct one). */
  retractionId: string;
  reason: string;
  /** recordedAt of that retraction. */
  date: string;
  /** For a cascade: the retracted hack or subject that caused it. */
  rootId?: string;
}

export type IgnoredWhy =
  | "target-is-retraction"
  | "target-is-withdrawal"
  | "target-is-charter"
  | "already-retracted"
  | "unknown-target";

export interface IgnoredRetraction {
  retractionId: string;
  id: string;
  why: IgnoredWhy;
}

export interface EffectiveRetractions {
  byId: Map<string, EffectiveRetraction>;
  ignored: IgnoredRetraction[];
  warnings: string[];
}

const WHY_TEXT: Record<IgnoredWhy, string> = {
  "target-is-retraction": "a retraction cannot be retracted",
  "target-is-withdrawal": "a withdrawal cannot be retracted",
  "target-is-charter": "the charter cannot be retracted",
  "already-retracted": "it was already retracted; the first retraction stands",
  "unknown-target": "it is not an earlier record",
};

type R = Record<string, unknown>;
const isObj = (v: unknown): v is R => v !== null && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Every subject id a claim names. */
function claimSubjects(c: R): string[] {
  const out = [...strings(c.subjectIds)];
  if (typeof c.claimantId === "string") out.push(c.claimantId);
  if (isObj(c.agentAction)) {
    for (const k of ["deployerId", "evaluatorId"]) {
      const v = c.agentAction[k];
      if (typeof v === "string") out.push(v);
    }
  }
  return out;
}

export function effectiveRetractions(records: readonly LedgerRecord[]): EffectiveRetractions {
  const byId = new Map<string, EffectiveRetraction>();
  const ignored: IgnoredRetraction[] = [];
  const warnings: string[] = [];

  const ordered = records
    .filter((r) => isObj(r) && typeof r.id === "string" && Number.isSafeInteger(r.seq))
    .sort((a, b) => a.seq - b.seq);

  const kindOf = new Map<string, string>(); // earlier records only
  for (const rec of ordered) {
    if (rec.kind === "retraction") {
      for (const id of strings(rec.retracts)) {
        const target = kindOf.get(id);
        let why: IgnoredWhy | null = null;
        if (target === undefined) why = "unknown-target";
        else if (target === "charter") why = "target-is-charter";
        else if (target === "retraction") why = "target-is-retraction";
        else if (target === "withdrawal") why = "target-is-withdrawal";
        else if (byId.has(id)) why = "already-retracted";
        if (why) {
          ignored.push({ retractionId: rec.id, id, why });
          warnings.push(`retraction ${rec.id} of ${id} is ignored: ${WHY_TEXT[why]}`);
          continue;
        }
        byId.set(id, {
          via: "direct",
          retractionId: rec.id,
          reason: String(rec.reason),
          date: String(rec.recordedAt),
        });
      }
    }
    if (!kindOf.has(rec.id)) kindOf.set(rec.id, String(rec.kind));
  }

  // One pass over claims: a claim follows its hack and every subject it names.
  const direct = new Map(byId);
  for (const rec of ordered) {
    if (rec.kind !== "claim" || direct.has(rec.id)) continue;
    const viaHack = typeof rec.objectId === "string" ? direct.get(rec.objectId) : undefined;
    if (viaHack) {
      byId.set(rec.id, { via: "hack", retractionId: viaHack.retractionId, reason: viaHack.reason, date: viaHack.date, rootId: rec.objectId as string });
      continue;
    }
    for (const sid of claimSubjects(rec)) {
      const s = direct.get(sid);
      if (s) {
        byId.set(rec.id, { via: "subject", retractionId: s.retractionId, reason: s.reason, date: s.date, rootId: sid });
        break;
      }
    }
  }
  return { byId, ignored, warnings };
}

/** "effective retractions: N direct, M by cascade, K ignored" */
export function effectiveRetractionsSummary(e: EffectiveRetractions): string {
  let direct = 0;
  let cascade = 0;
  for (const v of e.byId.values()) (v.via === "direct" ? direct++ : cascade++);
  return `effective retractions: ${direct} direct, ${cascade} by cascade, ${e.ignored.length} ignored`;
}
