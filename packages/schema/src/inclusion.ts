// ledger-inclusion-v1: the mechanical rule for "biggest".
//
// A pure function over typed inputs. Membership and rank are computed at
// build time from the snapshot and NEVER stored, so a hack dropping off the
// capped list is a change of view, not a retraction, and anyone can
// recompute the list. The owner has no hand-pick power.
//
// GATE (all required)
//   - a completed intrusion, theft, extortion, destructive or espionage
//     compromise (or supply-chain compromise);
//   - not a vulnerability, outage, scrape or aggregation (unless a
//     regulator penalised it as a breach), and never a leak-site claim;
//   - occurred on or after OCCURRED_FLOOR;
//   - at least one identity or campaign anchor;
//   - every axis evidenced by a government, a court, a regulator or the
//     victim's own filing or statement (HIBP is admitted for records only,
//     when IsVerified); an axis whose source is link-only cannot count.
//
// PATH 1, any one of
//   M1  loss of at least USD 1B
//   M2  at least 500M people or accounts
//   M3  a CISA Emergency Directive or CSRB review about the COMPROMISE of
//       a named organisation's systems, or a national emergency, critical
//       incident declaration or rescue measure for this incident. A
//       vulnerability-only directive does not count.
// PATH 2, at least two of
//   F   theft, ransom or disclosed incident cost, settlements and fines
//       included, of at least USD 100M (a single stated figure)
//   R   at least 100M people or accounts
//   S   a government says a critical-infrastructure operator's operations
//       were disrupted, or a supply-chain compromise reached at least
//       1,000 organisations
//   G   a charge or conviction, a sanction, a formal government
//       attribution, a regulator penalty of at least USD 10M or an
//       enforcement order, or an official inquiry report
// PATH A  any hack carrying an AI claim graded `reported` or higher. Its
//   own section, uncapped, and not subject to the gate.
//
// Sort: Path 1 before Path 2; more axes met; higher USD lower bound;
// higher records lower bound; earlier firstDisclosedAt; then id, so the
// order is total. The cap is LEDGER_CAP.

import {
  fuzzyFloor,
  type FuzzyDate,
  type HackType,
  type InclusionAxis,
  type InclusionBasisItem,
  type CampaignAnchors,
  type EvidenceType,
} from "./ledgerPrimitives.js";
import { SOURCE_POLICY, getSourcePolicy, isLinkOnly, type SourcePolicyEntry } from "./sourcePolicy.js";
import { gradeAtLeast, type AiGrade } from "./wording.js";

export const INCLUSION_RULE = "ledger-inclusion-v1" as const;

export const F_MIN_USD = 100_000_000;
export const F_MARKER_USD = 1_000_000_000; // also the M1 threshold
export const M1_MIN_USD = F_MARKER_USD;
export const R_MIN = 100_000_000;
export const R_MARKER = 500_000_000; // also the M2 threshold
export const M2_MIN = R_MARKER;
export const G_PENALTY_MIN_USD = 10_000_000;
export const S_SUPPLYCHAIN_MIN_ORGS = 1000;
export const LEDGER_CAP = 50;
export const OCCURRED_FLOOR = "2010-01-01";

/** Natures a candidate may have that are not hacks; only seen before minting. */
export const EXCLUDED_NATURES = ["vulnerability", "outage", "scrape", "aggregation", "leak-site-claim"] as const;
export type ExcludedNature = (typeof EXCLUDED_NATURES)[number];

/** Natures that may be admitted if a regulator penalised the event as a breach. */
const PENALTY_EXEMPTABLE: ReadonlySet<string> = new Set(["vulnerability", "outage", "scrape", "aggregation"]);

export interface InclusionInput {
  id: string;
  /**
   * A minted hack has one of the six hack types. A candidate under
   * evaluation before minting may carry an excluded nature, which is how
   * the gate keeps vulnerabilities, outages, scrapes and leak-site claims out.
   */
  nature: HackType | ExcludedNature;
  /** The compromise happened, rather than being attempted or alleged. */
  completed: boolean;
  occurred: FuzzyDate;
  firstDisclosedAt: FuzzyDate;
  campaignAnchors: CampaignAnchors;
  /** The victim has an identity anchor (QID, CIK, HIBP slug, SEC accession) inside victimC. */
  identityAnchor: boolean;
  inclusionBasis: readonly InclusionBasisItem[];
  /** Grade of the hack's AI claims, for Path A. */
  aiGrade?: AiGrade;
}

export type GateFailure =
  | "not-completed"
  | "leak-site-claim"
  | "excluded-nature"
  | "before-floor"
  | "no-anchor";

export interface InclusionResult {
  id: string;
  gate: { ok: boolean; failures: GateFailure[] };
  axes: InclusionAxis[];
  /** The path the hack earns in the ranked list, or null. */
  path: 1 | 2 | null;
  /** In the ranked-list candidates: gate passed and a path earned. */
  qualifies: boolean;
  /** Path A: an AI claim graded reported or higher. */
  pathA: boolean;
  /** In the ledger by either route (before the cap). */
  included: boolean;
  usdLowerBound: number;
  recordsLowerBound: number;
  warnings: string[];
}

// Evidence a government, court, regulator or the victim itself can give.
const GATE_EVIDENCE: ReadonlySet<EvidenceType> = new Set<EvidenceType>([
  "court-record",
  "regulatory-filing",
  "victim-statement",
  "government-advisory",
]);

const USD_KINDS = new Set(["loss-usd", "theft-usd", "ransom-usd", "incident-cost-usd", "settlement-usd", "fine-usd"]);
const RECORDS_KINDS = new Set(["records-stated", "records-hibp-verified"]);
const M3_KINDS = new Set(["cisa-ed-compromise", "csrb-review-compromise", "national-emergency", "critical-incident", "rescue-measure"]);
// Recorded for the page, never counted: unverified HIBP data, a
// vulnerability-only directive, a review of something other than a compromise.
const G_PLAIN_KINDS = new Set(["charge", "conviction", "sanction", "government-attribution", "enforcement-order", "official-inquiry-report"]);

function sourceUsable(sourceId: string, policy: readonly SourcePolicyEntry[]): boolean {
  const p = getSourcePolicy(sourceId, policy);
  return !!p && !p.excluded && !isLinkOnly(p);
}

/** Is this item evidence the gate accepts, from a source that is not link-only? */
function evidenced(b: InclusionBasisItem, policy: readonly SourcePolicyEntry[]): boolean {
  if (!sourceUsable(b.sourceId, policy)) return false;
  if (GATE_EVIDENCE.has(b.statedBy)) return true;
  // HIBP, for a record count only, and only a verified entry.
  return b.kind === "records-hibp-verified" && b.statedBy === "curated-database";
}

function usdOk(b: InclusionBasisItem): number | null {
  return b.unit === "USD" && b.value !== undefined && b.valuedAt !== undefined && Number.isSafeInteger(b.value)
    ? b.value
    : null;
}

/** Axes one evidenced item earns, from its kind and value (its label is only checked). */
function axesOf(b: InclusionBasisItem): InclusionAxis[] {
  const out: InclusionAxis[] = [];
  if (USD_KINDS.has(b.kind)) {
    const v = usdOk(b);
    if (v !== null) {
      if (["loss-usd", "theft-usd", "ransom-usd", "incident-cost-usd"].includes(b.kind) && v >= M1_MIN_USD) out.push("M1");
      if (["theft-usd", "ransom-usd", "incident-cost-usd", "settlement-usd", "fine-usd"].includes(b.kind) && v >= F_MIN_USD) out.push("F");
    }
  }
  if (RECORDS_KINDS.has(b.kind) && b.unit === "records" && b.value !== undefined) {
    if (b.value >= M2_MIN) out.push("M2");
    if (b.value >= R_MIN) out.push("R");
  }
  if (M3_KINDS.has(b.kind)) out.push("M3");
  if (b.kind === "critical-infrastructure-disruption") out.push("S");
  if (b.kind === "supply-chain-orgs" && b.unit === "orgs" && b.value !== undefined && b.value >= S_SUPPLYCHAIN_MIN_ORGS) out.push("S");
  if (G_PLAIN_KINDS.has(b.kind)) out.push("G");
  if ((b.kind === "regulator-penalty" || b.kind === "regulator-breach-penalty") && usdOk(b) !== null && b.value! >= G_PENALTY_MIN_USD) out.push("G");
  return out;
}

const AXIS_ORDER: InclusionAxis[] = ["M1", "M2", "M3", "F", "R", "S", "G"];

export function inclusion(h: InclusionInput, policy: readonly SourcePolicyEntry[] = SOURCE_POLICY): InclusionResult {
  const warnings: string[] = [];
  const axisSet = new Set<InclusionAxis>();
  let usd = 0;
  let records = 0;
  let breachPenalty = false;

  h.inclusionBasis.forEach((b, i) => {
    if (!evidenced(b, policy)) {
      if (axesOf(b).length > 0) warnings.push(`basis ${i}: ${b.kind} does not count (evidence or source not acceptable)`);
      return;
    }
    const axes = axesOf(b);
    if (axes.length > 0 && !axes.includes(b.axis)) warnings.push(`basis ${i}: labelled ${b.axis} but earns ${axes.join("+")}`);
    for (const a of axes) axisSet.add(a);
    if (b.kind === "regulator-breach-penalty") breachPenalty = true;
    if (USD_KINDS.has(b.kind)) usd = Math.max(usd, usdOk(b) ?? 0);
    if (RECORDS_KINDS.has(b.kind) && b.value !== undefined) records = Math.max(records, b.value);
  });

  const failures: GateFailure[] = [];
  if (!h.completed) failures.push("not-completed");
  if (h.nature === "leak-site-claim") failures.push("leak-site-claim");
  else if ((EXCLUDED_NATURES as readonly string[]).includes(h.nature)) {
    if (!(PENALTY_EXEMPTABLE.has(h.nature) && breachPenalty)) failures.push("excluded-nature");
  }
  if (fuzzyFloor(h.occurred.from) < OCCURRED_FLOOR) failures.push("before-floor");
  const hasCampaignAnchor =
    h.campaignAnchors.attackCampaign !== undefined ||
    (h.campaignAnchors.cve?.length ?? 0) > 0 ||
    h.campaignAnchors.cisaAdvisory !== undefined ||
    h.campaignAnchors.ghsa !== undefined;
  if (!h.identityAnchor && !hasCampaignAnchor) failures.push("no-anchor");
  const gateOk = failures.length === 0;

  const axes = AXIS_ORDER.filter((a) => axisSet.has(a));
  const path1 = axisSet.has("M1") || axisSet.has("M2") || axisSet.has("M3");
  const path2 = (["F", "R", "S", "G"] as const).filter((a) => axisSet.has(a)).length >= 2;
  const path: 1 | 2 | null = gateOk ? (path1 ? 1 : path2 ? 2 : null) : null;
  const pathA = h.aiGrade !== undefined && gradeAtLeast(h.aiGrade, "reported");

  return {
    id: h.id,
    gate: { ok: gateOk, failures },
    axes,
    path,
    qualifies: path !== null,
    pathA,
    included: path !== null || pathA,
    usdLowerBound: usd,
    recordsLowerBound: records,
    warnings,
  };
}

export interface RankedHack {
  rank: number;
  id: string;
  path: 1 | 2;
  axes: InclusionAxis[];
  usdLowerBound: number;
  recordsLowerBound: number;
}

export interface LedgerRanking {
  rule: typeof INCLUSION_RULE;
  cap: number;
  /** The ranked list, at most `cap` long. */
  ranked: RankedHack[];
  /** Qualified but below the cap. Their records are intact; only the view drops them. */
  displaced: string[];
  /** Path A: AI-claim hacks, uncapped, ordered by first disclosure then id. */
  aiSection: string[];
}

export function rankLedger(
  hacks: readonly InclusionInput[],
  policy: readonly SourcePolicyEntry[] = SOURCE_POLICY,
  cap: number = LEDGER_CAP,
): LedgerRanking {
  const evaluated = hacks.map((h) => ({ h, r: inclusion(h, policy) }));
  const byDisclosure = (a: InclusionInput, b: InclusionInput) =>
    fuzzyFloor(a.firstDisclosedAt.from) < fuzzyFloor(b.firstDisclosedAt.from)
      ? -1
      : fuzzyFloor(a.firstDisclosedAt.from) > fuzzyFloor(b.firstDisclosedAt.from)
        ? 1
        : 0;

  const qualified = evaluated
    .filter((e) => e.r.qualifies)
    .sort((a, b) => {
      return (
        a.r.path! - b.r.path! ||
        b.r.axes.length - a.r.axes.length ||
        b.r.usdLowerBound - a.r.usdLowerBound ||
        b.r.recordsLowerBound - a.r.recordsLowerBound ||
        byDisclosure(a.h, b.h) ||
        (a.h.id < b.h.id ? -1 : a.h.id > b.h.id ? 1 : 0)
      );
    });

  return {
    rule: INCLUSION_RULE,
    cap,
    ranked: qualified.slice(0, cap).map((e, i) => ({
      rank: i + 1,
      id: e.h.id,
      path: e.r.path!,
      axes: e.r.axes,
      usdLowerBound: e.r.usdLowerBound,
      recordsLowerBound: e.r.recordsLowerBound,
    })),
    displaced: qualified.slice(cap).map((e) => e.h.id),
    aiSection: evaluated
      .filter((e) => e.r.pathA)
      .sort((a, b) => byDisclosure(a.h, b.h) || (a.h.id < b.h.id ? -1 : 1))
      .map((e) => e.h.id),
  };
}
