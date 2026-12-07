// ledger-v1: the FROZEN record kinds and bodies of the hack ledger.
//
//   charter | hack | claim | subject | dispute | retraction | withdrawal
//
// A record is the "body" (everything that is hashed) plus `contentHash`.
// The preimage is the whole body; there are no mutable fields and
// MUTABLE_FIELDS is not touched. Grades, statuses and rank are computed at
// read time and never written here.
//
// No free text in a preimage. Every string is an enum, an id, an ISO date,
// an integer, a hash, a `c1:` commitment or a campaign anchor. The one
// clear-text exception is a subject's `name` (at most 60 characters, never
// a natural person). Titles, summaries, quotes, victim identity and every
// source URL live behind commitments whose cleartext is a deletable
// `ledgerReveals` document.
//
// "C" fields (titleC, summaryC, victimC, sourcesC, verbatimC, statementC)
// are commitments.

import { z } from "zod";
import {
  LEDGER_SCHEMA,
  LEDGER_KINDS,
  ID_RE,
  AnyLedgerId,
  HackId,
  SubjectId,
  Hash,
  Commitment,
  InstantString,
  DateString,
  FuzzyDate,
  HackType,
  Sector,
  VictimClass,
  Country,
  Predicate,
  ClaimScope,
  ClaimantRole,
  Autonomy,
  Hedge,
  EvidenceType,
  SubjectKind,
  WithdrawalBasis,
  LedgerRetractionReason,
  CampaignAnchors,
  InclusionBasisItem,
  SourceIdString,
  type LedgerKind,
} from "./ledgerPrimitives.js";
import { AgentAction } from "./agents.js";
import { LicenceId } from "./sourcePolicy.js";

export * from "./ledgerPrimitives.js";

// ---- envelope -----------------------------------------------------------

/** Where a sourceable field's content came from, and under what licence. */
export const PROVENANCE_USES = ["open-db-value", "quote"] as const;

export const ProvenanceItem = z
  .object({
    /** A top-level sourceable field of this record, e.g. "/verbatimC". */
    field: z.string().regex(/^\/[A-Za-z]+$/),
    /** For a quote: whose text the commitment commits to. */
    sourceId: SourceIdString,
    use: z.enum(PROVENANCE_USES),
    /** The register's record of the source's licence when the record was made. */
    licence: LicenceId,
  })
  .strict();
export type ProvenanceItem = z.infer<typeof ProvenanceItem>;

/** Cross-stream link to a live `events` entry. */
export const LedgerRef = z
  .object({
    eventId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
    eventContentHash: Hash,
  })
  .strict();
export type LedgerRef = z.infer<typeof LedgerRef>;

function envelope(kind: LedgerKind) {
  return {
    schema: z.literal(LEDGER_SCHEMA),
    id: z.string().regex(ID_RE[kind]),
    kind: z.literal(kind),
    recordedAt: InstantString,
    seq: z.number().int().nonnegative().safe(),
    prevHash: Hash.nullable(),
    provenance: z.array(ProvenanceItem).max(40),
    refs: z.array(LedgerRef).max(20),
  };
}

type Chained = { kind: string; seq: number; prevHash: string | null };
/** The charter is genesis (seq 0, no predecessor); everything else chains. */
function chainShape(r: Chained, ctx: z.RefinementCtx): void {
  if (r.kind === "charter") {
    if (r.seq !== 0) ctx.addIssue({ code: "custom", path: ["seq"], message: "the charter is seq 0" });
    if (r.prevHash !== null)
      ctx.addIssue({ code: "custom", path: ["prevHash"], message: "the charter has no predecessor" });
  } else {
    if (r.seq < 1) ctx.addIssue({ code: "custom", path: ["seq"], message: "only the charter is seq 0" });
    if (r.prevHash === null)
      ctx.addIssue({ code: "custom", path: ["prevHash"], message: "a non-genesis record needs prevHash" });
  }
}

const unique = <T>(a: readonly T[]) => new Set(a).size === a.length;

// ---- kinds --------------------------------------------------------------

export const CharterBody = z
  .object({
    ...envelope("charter"),
    // Amended names: not licenseData*, which would read as pinning LICENSE-DATA.
    licenseLedgerSha256: Hash,
    licenseLedgerVersion: z.literal(1),
    commitScheme: z.literal("c1"),
    gradeRule: z.literal("ai-grade-v1"),
    agentCountRule: z.literal("agent-count-v1"),
    inclusionRule: z.literal("ledger-inclusion-v1"),
  })
  .strict()
  .superRefine(chainShape);

export const HackBody = z
  .object({
    ...envelope("hack"),
    hackType: HackType,
    occurred: FuzzyDate,
    firstDisclosedAt: FuzzyDate,
    sector: Sector,
    country: Country,
    victimClass: VictimClass,
    partOf: HackId.optional(),
    campaignAnchors: CampaignAnchors,
    inclusionBasis: z.array(InclusionBasisItem).max(14),
    titleC: Commitment,
    summaryC: Commitment,
    victimC: Commitment,
    sourcesC: Commitment,
  })
  .strict()
  .superRefine(chainShape);

export const ClaimBody = z
  .object({
    ...envelope("claim"),
    objectId: HackId,
    subjectIds: z.array(SubjectId).min(1).max(6).refine(unique, "subjectIds repeat"),
    predicate: Predicate,
    scope: ClaimScope,
    claimantId: SubjectId,
    claimantRole: ClaimantRole,
    statedAt: DateString,
    autonomy: Autonomy,
    hedges: z.array(Hedge).max(9).refine(unique, "hedges repeat"),
    evidenceType: EvidenceType,
    agentAction: AgentAction.optional(),
    verbatimC: Commitment,
    sourcesC: Commitment,
  })
  .strict()
  .superRefine((c, ctx) => {
    chainShape(c, ctx);
    const needs = c.predicate === "ai-agent-unauthorized-action";
    if (needs && !c.agentAction)
      ctx.addIssue({ code: "custom", path: ["agentAction"], message: "this predicate requires agentAction" });
    if (!needs && c.agentAction)
      ctx.addIssue({ code: "custom", path: ["agentAction"], message: "agentAction belongs to ai-agent-unauthorized-action only" });
  });

/**
 * At most 60 characters, plain, no handles or addresses, no trailing or
 * doubled space. FROZEN: '/' and ':' are not allowed, so a URL or a
 * `https://t.me/x` handle can never be a subject name ("AI/ML Toolkit" is
 * written "AI-ML Toolkit"). The verifier does not keep a hand copy: its
 * generated table (packages/verify/src/ledgerTable.ts) carries this exact
 * regex source and a test fails if the two differ.
 *
 * A SUBJECT NAME IS IRREVOCABLE. It is the one clear-text field in the
 * ledger: it sits in the hash, so it can never be withdrawn, erased or
 * edited (a withdrawal can only name a commitment field). Mint one only
 * after the owner has confirmed it is not a victim, not a natural person
 * and not any party that has not chosen to be named, and has counsel's
 * sign-off for anything that is not a well-known model, vendor or agency.
 */
export const SUBJECT_NAME_RE = /^(?!.* {2})[\p{L}\p{N}](?:[\p{L}\p{N} ._+\-()']{0,58}[\p{L}\p{N}._+\-()'])?$/u;

/**
 * The form two subject names are compared in, so look-alikes collide:
 * NFKC, whitespace collapsed and trimmed, case folded. This is also the
 * form the owner types to confirm a name (`confirmSubject`).
 */
export function foldSubjectName(name: string): string {
  return name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** foldSubjectName, plus diacritics stripped. */
export function foldForMatch(name: string): string {
  return foldSubjectName(name).normalize("NFD").replace(/\p{M}+/gu, "").normalize("NFC");
}

/**
 * The looser form the duplicate check uses: foldForMatch with everything
 * that is not a letter or a digit removed, so "Claude-Code", "claude code"
 * and "ClaudeCode" collide.
 */
export function subjectSkeleton(name: string): string {
  return foldForMatch(name).replace(/[^\p{L}\p{N}]+/gu, "");
}

/** A homoglyph name: one token that mixes Latin letters with Cyrillic or Greek. */
export function hasMixedScriptToken(name: string): boolean {
  return name.split(/\s+/u).some((t) => /\p{Script=Latin}/u.test(t) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(t));
}

export const SubjectName = z
  .string()
  .regex(SUBJECT_NAME_RE)
  .refine((s) => s === s.normalize("NFC"), "name must be NFC")
  .refine((s) => !hasMixedScriptToken(s), "a name token may not mix Latin with Cyrillic or Greek");

export const SubjectBody = z
  .object({
    ...envelope("subject"),
    name: SubjectName,
    isNaturalPerson: z.literal(false),
    subjectKind: SubjectKind,
  })
  .strict()
  .superRefine(chainShape);

export const DisputeBody = z
  .object({
    ...envelope("dispute"),
    targetId: AnyLedgerId,
    partyId: SubjectId,
    statementC: Commitment,
    sourcesC: Commitment,
  })
  .strict()
  .superRefine(chainShape);

/** Reasons that replace a record: they must say with what (`supersededBy`). */
export const SUPERSEDING_REASONS: readonly string[] = ["duplicate", "provenance-error"];

export const RetractionBody = z
  .object({
    ...envelope("retraction"),
    retracts: z.array(AnyLedgerId).min(1).max(10).refine(unique, "retracts repeat"),
    reason: LedgerRetractionReason,
    /**
     * The record that replaces the retracted one: an earlier record of the
     * same kind as the target. Mint the replacement first, then retract
     * the old record naming it. Required for duplicate and
     * provenance-error; only valid with exactly one target.
     */
    supersededBy: AnyLedgerId.optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    chainShape(r, ctx);
    if (SUPERSEDING_REASONS.includes(r.reason) && r.supersededBy === undefined) {
      ctx.addIssue({ code: "custom", path: ["supersededBy"], message: `reason ${r.reason} requires supersededBy` });
    }
    if (r.supersededBy !== undefined) {
      if (r.retracts.length !== 1) {
        ctx.addIssue({ code: "custom", path: ["supersededBy"], message: "supersededBy needs exactly one target in retracts" });
      }
      if (r.retracts.includes(r.supersededBy)) {
        ctx.addIssue({ code: "custom", path: ["supersededBy"], message: "a record cannot supersede itself" });
      }
    }
  });

/** Fields that can hold a commitment whose cleartext can be withdrawn. */
export const COMMITMENT_FIELDS: Record<LedgerKind, readonly string[]> = {
  charter: [],
  hack: ["/titleC", "/summaryC", "/victimC", "/sourcesC"],
  claim: ["/verbatimC", "/sourcesC"],
  subject: [],
  dispute: ["/statementC", "/sourcesC"],
  retraction: [],
  withdrawal: [],
};
const ALL_COMMITMENT_PATHS = [
  ...new Set(Object.values(COMMITMENT_FIELDS).flat()),
] as [string, ...string[]];

export const WithdrawalBody = z
  .object({
    ...envelope("withdrawal"),
    withdraws: z
      .array(
        z
          .object({
            recordId: AnyLedgerId,
            fieldPath: z.enum(ALL_COMMITMENT_PATHS),
            c: Commitment,
          })
          .strict(),
      )
      .min(1)
      .max(20),
    // No notes field: the no-free-text rule. Counsel decides whether even
    // this enum reveals too much.
    basis: WithdrawalBasis,
  })
  .strict()
  .superRefine(chainShape);

export const LEDGER_BODY_SCHEMAS = {
  charter: CharterBody,
  hack: HackBody,
  claim: ClaimBody,
  subject: SubjectBody,
  dispute: DisputeBody,
  retraction: RetractionBody,
  withdrawal: WithdrawalBody,
} as const;

export type CharterBody = z.infer<typeof CharterBody>;
export type HackBody = z.infer<typeof HackBody>;
export type ClaimBody = z.infer<typeof ClaimBody>;
export type SubjectBody = z.infer<typeof SubjectBody>;
export type DisputeBody = z.infer<typeof DisputeBody>;
export type RetractionBody = z.infer<typeof RetractionBody>;
export type WithdrawalBody = z.infer<typeof WithdrawalBody>;
export type LedgerBody =
  | CharterBody
  | HackBody
  | ClaimBody
  | SubjectBody
  | DisputeBody
  | RetractionBody
  | WithdrawalBody;
export type LedgerRecord = LedgerBody & { contentHash: string };

export function isLedgerKind(k: unknown): k is LedgerKind {
  return typeof k === "string" && (LEDGER_KINDS as readonly string[]).includes(k);
}

/** Validate a preimage (a record without contentHash). */
export function parseLedgerBody(raw: unknown): z.SafeParseReturnType<unknown, LedgerBody> {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  if (!isLedgerKind(kind)) {
    return { success: false, error: new z.ZodError([{ code: "custom", path: ["kind"], message: "unknown ledger kind" }]) };
  }
  return LEDGER_BODY_SCHEMAS[kind].safeParse(raw) as z.SafeParseReturnType<unknown, LedgerBody>;
}

/** Validate a stored record: the body plus its contentHash. */
export function parseLedgerRecord(raw: unknown): z.SafeParseReturnType<unknown, LedgerRecord> {
  const obj = raw as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object") {
    return { success: false, error: new z.ZodError([{ code: "custom", path: [], message: "not an object" }]) };
  }
  const { contentHash, ...body } = obj;
  const r = parseLedgerBody(body);
  if (!r.success) return r as z.SafeParseReturnType<unknown, LedgerRecord>;
  const h = Hash.safeParse(contentHash);
  if (!h.success) return { success: false, error: h.error };
  return { success: true, data: { ...r.data, contentHash: h.data } as LedgerRecord };
}

// ---- reveal values (the cleartext behind a commitment) -----------------

const nfc = (s: string) => s === s.normalize("NFC");
const PlainText = (max: number) =>
  z.string().min(1).max(max).refine(nfc, "must be NFC").refine((s) => !/[\u0000-\u001f]/.test(s), "no control characters");

export const TitleReveal = PlainText(140);
export const SummaryReveal = PlainText(600);
export const QuoteReveal = PlainText(400);
export const StatementReveal = PlainText(2400);

export const VictimReveal = z
  .object({
    name: PlainText(120),
    orgDomain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/).optional(),
    incidentQid: z.string().regex(/^Q\d+$/).optional(),
    victimQid: z.string().regex(/^Q\d+$/).optional(),
    cik: z.string().regex(/^\d{1,10}$/).optional(),
    hibpSlug: z.string().regex(/^[A-Za-z0-9._-]{1,60}$/).optional(),
    secAccession: z.array(z.string().regex(/^\d{10}-\d{2}-\d{6}$/)).max(10).optional(),
    txHash: z.array(z.string().regex(/^(0x)?[0-9a-fA-F]{40,64}$/)).max(10).optional(),
  })
  .strict();
export type VictimReveal = z.infer<typeof VictimReveal>;

export const SourceRef = z
  .object({
    sourceId: SourceIdString,
    url: z.string().url().max(500),
    title: PlainText(200).optional(),
    publishedAt: DateString.optional(),
  })
  .strict();
export type SourceRef = z.infer<typeof SourceRef>;
export const SourcesReveal = z.array(SourceRef).min(1).max(10);

export const REVEAL_SCHEMAS: Record<string, z.ZodTypeAny> = {
  "/titleC": TitleReveal,
  "/summaryC": SummaryReveal,
  "/victimC": VictimReveal,
  "/sourcesC": SourcesReveal,
  "/verbatimC": QuoteReveal,
  "/statementC": StatementReveal,
};

/** The document stored in `ledgerReveals/{hex}`. */
export const LedgerReveal = z
  .object({
    c: Commitment,
    recordId: AnyLedgerId,
    fieldPath: z.string().regex(/^\/[A-Za-z]+$/),
    salt: z.string().regex(/^[0-9a-f]{64}$/),
    value: z.unknown(),
    revealedAt: InstantString,
  })
  .strict();
export type LedgerReveal = z.infer<typeof LedgerReveal>;

