// Shared building blocks of the ledger-v1 record format: identifier
// shapes, closed enums and the FuzzyDate type.
//
// ledger-v1 is a SEPARATE stream from the live `events` register. Nothing
// in this file (or in any ledger module) touches `roots`, `events` or
// MUTABLE_FIELDS. The format is frozen at the owner's approval; until
// then every enum below is a proposal, and the tests pin it so that an
// accidental edit is loud.
//
// Rule that shapes everything here: no free text in a preimage. Each
// string that reaches the hash is an enum, an id, an ISO date, an integer,
// a hash, a `c1:` commitment or a campaign anchor.

import { z } from "zod";

export const LEDGER_SCHEMA = "ledger-v1" as const;

// ---- identifiers --------------------------------------------------------

export const LEDGER_KINDS = [
  "charter",
  "hack",
  "claim",
  "subject",
  "dispute",
  "retraction",
  "withdrawal",
] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const ID_PREFIX: Record<LedgerKind, string> = {
  charter: "ch",
  hack: "hk",
  claim: "cl",
  subject: "sj",
  dispute: "dp",
  retraction: "rt",
  withdrawal: "wd",
};

// Crockford base32, 26 characters: the ULID alphabet.
const ULID = "[0-9A-HJKMNP-TV-Z]{26}";
export const ID_RE: Record<LedgerKind, RegExp> = Object.fromEntries(
  LEDGER_KINDS.map((k) => [k, new RegExp(`^${ID_PREFIX[k]}_${ULID}$`)]),
) as Record<LedgerKind, RegExp>;
export const ANY_LEDGER_ID_RE = new RegExp(
  `^(?:${Object.values(ID_PREFIX).join("|")})_${ULID}$`,
);

export function ledgerKindOfId(id: string): LedgerKind | null {
  for (const k of LEDGER_KINDS) if (ID_RE[k].test(id)) return k;
  return null;
}

export const HackId = z.string().regex(ID_RE.hack);
export const ClaimId = z.string().regex(ID_RE.claim);
export const SubjectId = z.string().regex(ID_RE.subject);
export const AnyLedgerId = z.string().regex(ANY_LEDGER_ID_RE);

/** A source-policy id: lower-case, dots and hyphens, e.g. "eurepoc-v1.2". */
export const SOURCE_ID_RE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
export const SourceIdString = z.string().regex(SOURCE_ID_RE);

// ---- hashes and commitments --------------------------------------------

export const HASH_RE = /^[0-9a-f]{64}$/;
export const Hash = z.string().regex(HASH_RE);

/** A salted per-field commitment (see packages/verify commit.ts). */
export const COMMITMENT_RE = /^c1:[0-9a-f]{64}$/;
export const Commitment = z.string().regex(COMMITMENT_RE);

// ---- dates --------------------------------------------------------------

export const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/**
 * The ONE canonical instant form: exactly three fractional digits and a Z,
 * which is what `new Date().toISOString()` writes. FROZEN. Because every
 * instant has one byte form and a fixed width, string order equals time
 * order, so the verifier's monotonic `recordedAt` check can compare strings
 * (without it "12:00:00Z" would sort after "12:00:00.500Z" although it is
 * earlier, since "Z" > ".").
 */
export const INSTANT_RE =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
/** YYYY, YYYY-MM or YYYY-MM-DD: how precisely a date is actually known. */
export const FUZZY_PART_RE = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

function validDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isFuzzyPart(s: string): boolean {
  if (!FUZZY_PART_RE.test(s)) return false;
  return s.length === 10 ? validDay(s) : true;
}

/** Earliest day a fuzzy part can mean ("2026-05" -> "2026-05-01"). */
export function fuzzyFloor(s: string): string {
  return s.length === 4 ? `${s}-01-01` : s.length === 7 ? `${s}-01` : s;
}

/** Latest day a fuzzy part can mean ("2026-07" -> "2026-07-31"). */
export function fuzzyCeil(s: string): string {
  if (s.length === 10) return s;
  if (s.length === 4) return `${s}-12-31`;
  const [y, m] = s.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${s}-${String(last).padStart(2, "0")}`;
}

export const DateString = z.string().refine(validDay, "expected a real YYYY-MM-DD day");
export const InstantString = z
  .string()
  .regex(INSTANT_RE)
  .refine((s) => !Number.isNaN(Date.parse(s)), "expected a real UTC instant");
const FuzzyPart = z.string().refine(isFuzzyPart, "expected YYYY, YYYY-MM or YYYY-MM-DD");

/**
 * A date known only to a range or a precision: {from} alone is "on or
 * about", {from, to} an inclusive span. "May to July 2026" is
 * {from: "2026-05", to: "2026-07"}, because reports disagree.
 */
export const FuzzyDate = z
  .object({ from: FuzzyPart, to: FuzzyPart.optional() })
  .strict()
  .refine((d) => d.to === undefined || fuzzyFloor(d.from) <= fuzzyFloor(d.to), {
    message: "`to` is before `from`",
  });
export type FuzzyDate = z.infer<typeof FuzzyDate>;

// ---- closed enums -------------------------------------------------------

export const HACK_TYPES = [
  "intrusion",
  "theft",
  "extortion",
  "destructive",
  "espionage",
  "supply-chain",
] as const;
export const HackType = z.enum(HACK_TYPES);
export type HackType = z.infer<typeof HackType>;

export const SECTORS = [
  "finance",
  "crypto",
  "healthcare",
  "government",
  "energy",
  "telecom",
  "technology",
  "manufacturing",
  "automotive",
  "retail",
  "hospitality",
  "education",
  "media",
  "transport",
  "defence",
  "other",
] as const;
export const Sector = z.enum(SECTORS);
export type Sector = z.infer<typeof Sector>;

export const VICTIM_CLASSES = ["organisation", "government", "multiple", "undisclosed"] as const;
export const VictimClass = z.enum(VICTIM_CLASSES);
export type VictimClass = z.infer<typeof VictimClass>;

// ISO 3166-1 alpha-2, plus the two non-country values.
const ISO_ALPHA2 =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT " +
  "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG " +
  "UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW";
export const COUNTRY_CODES = [...ISO_ALPHA2.split(" "), "multi", "unknown"] as const;
export const Country = z.enum(COUNTRY_CODES as unknown as [string, ...string[]]);
export type Country = string;

export const PREDICATES = ["ai-assisted", "ai-agent-unauthorized-action", "ai-targeted"] as const;
export const Predicate = z.enum(PREDICATES);
export type Predicate = z.infer<typeof Predicate>;

export const CLAIM_SCOPES = ["incident", "campaign"] as const;
export const ClaimScope = z.enum(CLAIM_SCOPES);
export type ClaimScope = z.infer<typeof ClaimScope>;

export const CLAIMANT_ROLES = [
  "deployer",
  "evaluator",
  "victim",
  "government",
  "security-vendor",
  "press",
  "researcher",
  "other",
] as const;
export const ClaimantRole = z.enum(CLAIMANT_ROLES);
export type ClaimantRole = z.infer<typeof ClaimantRole>;

/** Roles whose statement confirms a claim first-hand (agent-count-v1 Q4). */
export const FIRST_PARTY_ROLES: readonly ClaimantRole[] = [
  "deployer",
  "evaluator",
  "victim",
  "government",
];

export const AUTONOMY_LEVELS = [
  "advisory",
  "assisted",
  "orchestrated",
  "autonomous",
  "unknown",
] as const;
export const Autonomy = z.enum(AUTONOMY_LEVELS);
export type Autonomy = z.infer<typeof Autonomy>;

// Plain-language hedges, rendered from this enum and never stored as text.
export const HEDGES = [
  "statement-via-press",
  "not-independently-verified",
  "consistent-with-public-reporting",
  "no-iocs-released",
  "actor-self-reported",
  "poc-not-itw",
  "claimant-low-confidence",
  "dates-disagree",
  "victims-unnamed",
] as const;
export const Hedge = z.enum(HEDGES);
export type Hedge = z.infer<typeof Hedge>;

export const EVIDENCE_TYPES = [
  "court-record",
  "regulatory-filing",
  "victim-statement",
  "government-advisory",
  "model-vendor-firstparty",
  "security-vendor",
  "technical-artifact",
  "onchain-analysis",
  "curated-database",
  "attacker-self-claim",
  "journalist-inference",
  "auto-aggregator",
] as const;
export const EvidenceType = z.enum(EVIDENCE_TYPES);
export type EvidenceType = z.infer<typeof EvidenceType>;

export const SUBJECT_KINDS = [
  "model",
  "agent-harness",
  "vendor",
  "government-body",
  "evaluator",
  "threat-actor",
  "framework",
] as const;
export const SubjectKind = z.enum(SUBJECT_KINDS);
export type SubjectKind = z.infer<typeof SubjectKind>;

export const WITHDRAWAL_BASES = ["legal", "privacy", "copyright", "editorial"] as const;
export const WithdrawalBasis = z.enum(WITHDRAWAL_BASES);
export type WithdrawalBasis = z.infer<typeof WithdrawalBasis>;

/**
 * Ledger retraction reasons: the events register's closed list
 * (functions/src/retract.ts RETRACTION_REASONS: duplicate,
 * source-retracted, misclassified, hoax) PLUS `provenance-error`, which a
 * wrong provenance item needs (retract and re-mint) and which must exist
 * before the ledger-v1 freeze, and `takedown`. The events list itself is
 * not touched.
 */
export const LEDGER_RETRACTION_REASONS = [
  "duplicate",
  "source-retracted",
  "misclassified",
  "hoax",
  "provenance-error",
  // Appended before the freeze: a record removed from display on a legal or
  // privacy request, without saying which (the neutral counterpart of the
  // withdrawal bases). Enums are append-only after the freeze.
  "takedown",
] as const;
export const LedgerRetractionReason = z.enum(LEDGER_RETRACTION_REASONS);
export type LedgerRetractionReason = z.infer<typeof LedgerRetractionReason>;

// ---- campaign anchors ---------------------------------------------------

export const ANCHOR_PATTERNS = {
  attackCampaign: /^C\d{4}$/, // MITRE ATT&CK campaign id
  cve: /^CVE-\d{4}-\d{4,}$/,
  cisaAdvisory: /^(AA|ED|IR)\d{2}-\d{3}[A-Z]?$|^ED \d{2}-\d{2}$/, // AA23-158A, ED 21-01
  ghsa: /^GHSA(-[2-9cfghjmpqrvwx]{4}){3}$/,
} as const;

export const CampaignAnchors = z
  .object({
    attackCampaign: z.string().regex(ANCHOR_PATTERNS.attackCampaign).optional(),
    cve: z.array(z.string().regex(ANCHOR_PATTERNS.cve)).max(20).optional(),
    cisaAdvisory: z.string().regex(ANCHOR_PATTERNS.cisaAdvisory).optional(),
    ghsa: z.string().regex(ANCHOR_PATTERNS.ghsa).optional(),
  })
  .strict();
export type CampaignAnchors = z.infer<typeof CampaignAnchors>;

// ---- ledger-inclusion-v1 basis -----------------------------------------

export const INCLUSION_AXES = ["M1", "M2", "M3", "F", "R", "S", "G"] as const;
export const InclusionAxis = z.enum(INCLUSION_AXES);
export type InclusionAxis = z.infer<typeof InclusionAxis>;

export const BASIS_KINDS = [
  // value-bearing
  "loss-usd",
  "theft-usd",
  "ransom-usd",
  "incident-cost-usd",
  "settlement-usd",
  "fine-usd",
  "records-stated", // stated by the victim or a regulator
  "records-hibp-verified", // HIBP, IsVerified true, not spam/fabricated/stealer-log
  "records-hibp-unverified", // recorded, never counts
  "supply-chain-orgs",
  // government and regulator acts
  "cisa-ed-compromise", // emergency directive about a named organisation's compromise
  "cisa-ed-vulnerability", // vulnerability-only directive: recorded, never counts
  "csrb-review-compromise",
  "csrb-review-other",
  "national-emergency",
  "critical-incident",
  "rescue-measure",
  "critical-infrastructure-disruption",
  "charge",
  "conviction",
  "sanction",
  "government-attribution",
  "regulator-penalty",
  "enforcement-order",
  "official-inquiry-report",
  "regulator-breach-penalty", // regulator penalised a scrape or aggregation as a breach
] as const;
export const BasisKind = z.enum(BASIS_KINDS);
export type BasisKind = z.infer<typeof BasisKind>;

export const BASIS_UNITS = ["USD", "records", "orgs"] as const;

export const InclusionBasisItem = z
  .object({
    axis: InclusionAxis,
    kind: BasisKind,
    value: z.number().int().nonnegative().safe().optional(),
    unit: z.enum(BASIS_UNITS).optional(),
    valuedAt: DateString.optional(),
    statedBy: EvidenceType,
    sourceId: SourceIdString,
    sourceIndex: z.number().int().nonnegative(),
  })
  .strict()
  .refine((b) => (b.value === undefined) === (b.unit === undefined), {
    message: "value and unit go together",
  });
export type InclusionBasisItem = z.infer<typeof InclusionBasisItem>;
