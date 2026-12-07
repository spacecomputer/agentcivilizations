// The register's own voice, and nothing else.
//
//  1. AI-involvement GRADES, computed under the versioned rule `ai-grade-v1`
//     at read time. A grade is never stored and never set by a model.
//  2. RENDER-TIME text generated from clear enums: the victim descriptor
//     ("a UK-based automaker") and the claim, grade, dispute and
//     withdrawal lines. Nothing here is stored in a record; a record holds
//     enums and commitments only.
//  3. BANNED_PATTERNS: wordings the register must never produce, checked
//     by wording.test.mjs against every template and fixture.
//
// Every claim is reported speech: "[Claimant] stated on [date] that ...".
// A model is a tool, not an accomplice, and a lab's agents are never said
// to have "hacked" a named party.

import type {
  ClaimScope,
  EvidenceType,
  Hedge,
  Sector,
  VictimClass,
  WithdrawalBasis,
} from "./ledgerPrimitives.js";

// ---- banned wording -----------------------------------------------------

export const BANNED_PATTERNS: readonly RegExp[] = [
  /\b(hacked|breached|attacked) by (Claude|Gemini|GPT|Qwen|Llama)/i,
  /\b(Anthropic|Google|OpenAI|Meta|Microsoft)('s)? (agents? )?(hacked|attacked)/i,
  /\bnot AI\b/i,
  // "confirmed" already means two-publisher corroboration in the events
  // register, so it may not appear on hack pages.
  /\bconfirmed\b/i,
];

export function findBanned(text: string): RegExp[] {
  return BANNED_PATTERNS.filter((p) => p.test(text));
}

// ---- grades: ai-grade-v1 ------------------------------------------------

export const AI_GRADE_RULE = "ai-grade-v1" as const;

export const AI_GRADES = ["none-known", "suspected", "reported", "corroborated", "established"] as const;
export type AiGrade = (typeof AI_GRADES)[number];

export function gradeAtLeast(g: AiGrade, min: AiGrade): boolean {
  return AI_GRADES.indexOf(g) >= AI_GRADES.indexOf(min);
}

/** What the grade rule reads of a claim. The last three come from the revealed sources. */
export interface GradeClaim {
  id: string;
  scope: ClaimScope;
  evidenceType: EvidenceType;
  hedges: readonly Hedge[];
  /** Registrable domain of the claimant's source. */
  claimantDomain: string;
  /** URLs the claim was published at. */
  sourceUrls: readonly string[];
  /** URLs the claim itself cites; a claim that cites another is not independent of it. */
  citesUrls: readonly string[];
  /** Shared-origin fingerprint, when known. */
  fingerprint?: string;
}

export interface GradeContext {
  retractedIds?: ReadonlySet<string>;
  /** Claims a dispute record targets: an overlay, never a change of grade. */
  disputedIds?: ReadonlySet<string>;
}

export interface GradeResult {
  grade: AiGrade;
  rule: typeof AI_GRADE_RULE;
  /** The claims that earned the grade. */
  basis: string[];
  disputed: boolean;
}

// Only these can never lift a hack above `suspected`. Our own classifier is
// not an evidence type at all: no model output sets a grade.
const WEAK: ReadonlySet<EvidenceType> = new Set<EvidenceType>([
  "journalist-inference",
  "attacker-self-claim",
  "auto-aggregator",
]);
const RECORD: ReadonlySet<EvidenceType> = new Set<EvidenceType>([
  "court-record",
  "regulatory-filing",
  "victim-statement",
]);
const LOW_CONFIDENCE: ReadonlySet<Hedge> = new Set<Hedge>(["claimant-low-confidence", "actor-self-reported"]);

function lowConfidence(c: GradeClaim): boolean {
  return c.hedges.some((h) => LOW_CONFIDENCE.has(h));
}
function reportedEligible(c: GradeClaim): boolean {
  return !WEAK.has(c.evidenceType) && !lowConfidence(c);
}

/** Different domain, no shared fingerprint, and neither cites the other's URL. */
export function independent(a: GradeClaim, b: GradeClaim): boolean {
  if (a.id === b.id) return false;
  const da = a.claimantDomain.trim().toLowerCase();
  const db = b.claimantDomain.trim().toLowerCase();
  if (da === "" || db === "" || da === db) return false;
  if (a.fingerprint !== undefined && a.fingerprint === b.fingerprint) return false;
  const cites = (x: GradeClaim, y: GradeClaim) => x.citesUrls.some((u) => y.sourceUrls.includes(u));
  return !cites(a, b) && !cites(b, a);
}

/**
 * ai-grade-v1, over the live incident- or campaign-scoped claims of a hack:
 *
 *   none-known    no qualifying claim
 *   suspected     only journalist inference, an attacker's own claim or an
 *                 aggregator, or only claims stated with low confidence or
 *                 self-reported
 *   reported      at least one claim from a vendor, government, curated
 *                 database, technical artifact or on-chain analysis (or a
 *                 record), at moderate confidence or higher
 *   corroborated  reported, plus an independent claim that is itself
 *                 reportable
 *   established   a court record, regulatory filing or victim statement
 *                 naming AI involvement, plus one other independent
 *                 reportable claim
 *
 * "Moderate or higher" is read as "not marked low-confidence or
 * self-reported": the frozen claim has no confidence field, only hedges.
 */
export function gradeAi(claims: readonly GradeClaim[], ctx: GradeContext = {}): GradeResult {
  const live = claims.filter(
    (c) => !ctx.retractedIds?.has(c.id) && (c.scope === "incident" || c.scope === "campaign"),
  );
  const disputed = live.some((c) => ctx.disputedIds?.has(c.id));
  const done = (grade: AiGrade, basis: GradeClaim[]): GradeResult => ({
    grade,
    rule: AI_GRADE_RULE,
    basis: basis.map((c) => c.id).sort(),
    disputed,
  });

  if (live.length === 0) return done("none-known", []);
  const eligible = live.filter(reportedEligible);
  if (eligible.length === 0) return done("suspected", live);

  for (const a of eligible.filter((c) => RECORD.has(c.evidenceType))) {
    const b = eligible.find((c) => independent(a, c));
    if (b) return done("established", [a, b]);
  }
  for (const a of eligible) {
    const b = eligible.find((c) => independent(a, c));
    if (b) return done("corroborated", [a, b]);
  }
  return done("reported", [eligible[0]]);
}

// ---- render-time wording -------------------------------------------------

const SECTOR_NOUN: Record<Sector, string> = {
  finance: "financial institution",
  crypto: "crypto platform",
  healthcare: "healthcare provider",
  government: "government body",
  energy: "energy company",
  telecom: "telecoms operator",
  technology: "technology company",
  manufacturing: "manufacturer",
  automotive: "automaker",
  retail: "retailer",
  hospitality: "hospitality company",
  education: "education body",
  media: "media company",
  transport: "transport operator",
  defence: "defence contractor",
  other: "organisation",
};

const REGION_SHORT: Record<string, string> = { GB: "UK", US: "US", AE: "UAE" };

let regionNames: Intl.DisplayNames | null | undefined;
function regionName(code: string): string {
  if (REGION_SHORT[code]) return REGION_SHORT[code];
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      regionNames = null;
    }
  }
  return regionNames?.of(code) ?? code;
}

// "a UK-based", "a Ukraine-based", "an Uzbekistan-based", "an Iran-based".
function article(next: string): string {
  if (/^U/.test(next)) return /^Uz/.test(next) ? "an" : "a";
  return /^[aeio]/i.test(next) ? "an" : "a";
}

/**
 * "a UK-based automaker". Generated from clear enums at render time; it is
 * never stored, and a famous victim stays recognisable from its date,
 * sector and size, which the page says plainly.
 */
export function descriptor(h: { victimClass: VictimClass; sector: Sector; country: string }): string {
  const noun = SECTOR_NOUN[h.sector];
  const where = h.country === "multi" || h.country === "unknown" ? null : regionName(h.country);
  switch (h.victimClass) {
    case "organisation": {
      if (h.country === "multi") return `${article(noun)} multinational ${noun}`;
      if (!where) return `${article(noun)} ${noun}`;
      const adj = `${where}-based`;
      return `${article(adj)} ${adj} ${noun}`;
    }
    case "government": {
      if (h.country === "multi") return "government bodies in several countries";
      if (!where) return "a government body";
      const adj = `${where}-based`;
      return `${article(adj)} ${adj} government body`;
    }
    case "multiple":
      return where ? `several organisations based in ${where}` : "several organisations";
    case "undisclosed":
      return where ? `an undisclosed organisation based in ${where}` : "an undisclosed organisation";
  }
}

const HEDGE_PHRASE: Record<Hedge, string> = {
  "statement-via-press": "Reported by the press; the claimant has not published the statement itself",
  "not-independently-verified": "The claim has not been independently verified",
  "consistent-with-public-reporting": "The claimant describes it as consistent with public reporting",
  "no-iocs-released": "No indicators of compromise were released",
  "actor-self-reported": "The statement comes from the actor itself",
  "poc-not-itw": "A proof of concept, not seen in real attacks",
  "claimant-low-confidence": "The claimant described its confidence as low",
  "dates-disagree": "Reports disagree on the dates",
  "victims-unnamed": "The victims were not named",
};
export function hedgePhrase(h: Hedge): string {
  return HEDGE_PHRASE[h];
}
export function hedgeSentence(hedges: readonly Hedge[]): string {
  return hedges.map((h) => hedgePhrase(h)).join(". ");
}

function joinList(xs: readonly string[]): string {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

export interface ClaimLineInput {
  claimant: string;
  statedAt: string;
  subjects: readonly string[];
  /** Usually descriptor(...) of the hack. */
  hack: string;
  /** The revealed quotation; null when it has been withdrawn from display. */
  quote: string | null;
  /** A source label or link to show beside the quote. */
  source?: string;
  hedges?: readonly Hedge[];
}

/** T1, claim line. Reported speech, with the register's disclaimer. */
export function claimLine(i: ClaimLineInput): string {
  const be = i.subjects.length > 1 ? "were" : "was";
  const parts = [`${i.claimant} stated on ${i.statedAt} that ${joinList(i.subjects)} ${be} used in ${i.hack}.`];
  if (i.quote !== null) parts.push(`In their words: "${i.quote}"${i.source ? ` (${i.source})` : ""}.`);
  if (i.hedges && i.hedges.length > 0) parts.push(`${hedgeSentence(i.hedges)}.`);
  parts.push("The register records this statement; it has not independently verified it.");
  return parts.join(" ");
}

export interface AgentClaimLineInput {
  claimant: string;
  statedAt: string;
  model: string;
  deployer: string;
  /** Present for an evaluation; absent for an in-the-wild deployment. */
  evaluator?: string;
  /** descriptor(...) of one victim, or a count of organisations. */
  reached: string | number;
}

/**
 * T1, agent variant. Reported speech only: never "[Lab]'s agents hacked
 * [victim]". The model is named as the tool the claimant says was run.
 */
export function agentClaimLine(i: AgentClaimLineInput): string {
  const where = i.evaluator
    ? `run by ${i.deployer} in an evaluation operated by ${i.evaluator}`
    : `run by ${i.deployer}`;
  const target =
    typeof i.reached === "number"
      ? `${i.reached} ${i.reached === 1 ? "organisation" : "organisations"} that had not authorised it`
      : i.reached;
  return (
    `${i.claimant} stated on ${i.statedAt} that ${i.model}, ${where}, reached systems of ${target}. ` +
    "The register records this statement; it has not independently verified it."
  );
}

export const GRADE_LABEL: Record<AiGrade, string> = {
  "none-known": "None known",
  suspected: "Suspected",
  reported: "Reported",
  corroborated: "Corroborated",
  established: "Established",
};

export const GRADE_DEFINITION: Record<AiGrade, string> = {
  "none-known": "No claim about AI involvement is on record",
  suspected:
    "The claims on record come only from a journalist's inference, an attacker's own claim or an aggregator, or are stated with low confidence",
  reported: "A vendor, government, curated database, technical artifact or on-chain analysis has made a claim",
  corroborated: "Two claimants with no shared source have each made a claim",
  established:
    "A court record, regulatory filing or victim statement names AI involvement, and another independent claim agrees",
};

/** T2, grade line. A summary of what has been claimed, never a finding. */
export function gradeStatement(grade: AiGrade, sealedDay: string): string {
  return (
    `AI claim status: ${GRADE_LABEL[grade]}, under rule ${AI_GRADE_RULE} as sealed on ${sealedDay}. ` +
    `${GRADE_DEFINITION[grade]}. ` +
    "This label summarises what has been claimed and by whom. It is not a finding that AI was or was not involved."
  );
}

/** T3. Never "not AI". */
export function noClaimLine(day: string): string {
  return `No AI claim on record as of ${day}.`;
}

/** T4, dispute line. */
export function disputeLine(i: { party: string; date: string; text: string | null; link?: string }): string {
  const stmt = i.text === null ? "" : ` Their statement of ${i.date}: "${i.text}"${i.link ? ` (${i.link})` : ""}.`;
  return `${i.party} disputes this claim.${stmt} Both statements are shown. The register does not decide between them.`;
}

/** T6, withdrawn text. */
export function withdrawnNotice(date: string, basis: WithdrawalBasis): string {
  return `Part of this entry's text was withdrawn from display on ${date} (${basis}). The entry and its seal remain.`;
}

/** The mandatory caption under the agent-initiated headline. */
export const AGENT_COUNT_CAPTION =
  "Counts reflect what labs, evaluators and victims chose to disclose, not how often this happens.";

/**
 * Method-page text for the agent counter. Differs from the memo's Appendix D
 * text in one word: "stated or acknowledged" for "stated or confirmed",
 * because BANNED_PATTERNS forbids "confirmed" on hack pages.
 */
export const AGENT_COUNT_METHOD =
  "Agent-initiated incidents counts cases where an AI agent, not a person directing it, reached a third party's " +
  "systems or people without any human meaning it to. Each case must be stated or acknowledged by the lab, the " +
  "evaluator, the victim or a government. Cases from evaluations and training runs count when they reached " +
  "someone outside the test; consented tests and research prototypes do not. " +
  `${AGENT_COUNT_CAPTION} Rule: agent-count-v1.`;
