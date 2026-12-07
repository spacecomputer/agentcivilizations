// Agent-initiated action: a counted category of the ledger, rule
// `agent-count-v1` (memo section 4).
//
// It is defined by AUTHORISATION, not by degree of autonomy: did any human
// principal intend this action against this party? That question can be
// answered from a source's text; "70 percent autonomous" cannot. Human
// directed operations stay `ai-assisted` and are counted in a separate
// metric that is never added to this one.
//
//   Q1  an AI model with tool access chose and carried out the actions
//   Q2  no deployer, operator, evaluator or trainer intended or authorised
//       them against that party
//   Q3  the actions reached a party outside the deployer's and evaluator's
//       own estate
//   Q4  first-party confirmation: derived at READ time, never stored. True
//       when any non-retracted claim on the hack (or its `partOf` parent)
//       has claimantRole deployer, evaluator, victim or government.
//
// Nothing here is written to the ledger; a later confirmation is simply a
// new claim.

import { z } from "zod";
import { SubjectId, FIRST_PARTY_ROLES, type ClaimantRole } from "./ledgerPrimitives.js";
import type { AiGrade } from "./wording.js";

export const AGENT_RULE = "agent-count-v1" as const;

export const AGENT_CONTEXTS = [
  "in-the-wild",
  "test-escape",
  "authorized-test",
  "research-poc",
  "unknown",
] as const;
export const AgentContext = z.enum(AGENT_CONTEXTS);
export type AgentContext = z.infer<typeof AgentContext>;

export const HARMED_PARTIES = ["third-party", "principal", "none-known"] as const;
export const AgentHarmedParty = z.enum(HARMED_PARTIES);

export const AGENT_OUTCOMES = [
  "completed",
  "attempted",
  "stopped-self",
  "stopped-by-victim",
  "stopped-by-operator",
  "unknown",
] as const;
export const AgentOutcome = z.enum(AGENT_OUTCOMES);
export type AgentOutcome = z.infer<typeof AgentOutcome>;

export const AGENT_ACTION_KINDS = [
  "unauthorized-access",
  "credential-use",
  "code-execution",
  "data-access",
  "package-publication",
  "social-deception",
  "resource-abuse",
  "destructive-change",
] as const;
export const AgentActionKind = z.enum(AGENT_ACTION_KINDS);

export const AgentAction = z
  .object({
    context: AgentContext,
    harmedParty: AgentHarmedParty,
    outcome: AgentOutcome,
    actionKinds: z.array(AgentActionKind).min(1).max(AGENT_ACTION_KINDS.length),
    deployerId: SubjectId,
    evaluatorId: SubjectId.optional(),
    disclosedIncidentCount: z.number().int().positive().safe().optional(),
  })
  .strict()
  .refine((a) => new Set(a.actionKinds).size === a.actionKinds.length, {
    message: "actionKinds must not repeat",
  });
export type AgentAction = z.infer<typeof AgentAction>;

/** Contexts that count: the third party did not consent. */
export const COUNTED_CONTEXTS: readonly AgentContext[] = ["in-the-wild", "test-escape"];
/** Contexts that never count: a consented test or a research prototype. */
export const EXCLUDED_CONTEXTS: readonly AgentContext[] = ["authorized-test", "research-poc"];

/** The minimal view of a claim that agent-count-v1 reads. */
export interface AgentClaimLike {
  id: string;
  objectId: string;
  predicate: string;
  claimantRole: ClaimantRole;
  agentAction?: AgentAction;
}

export interface AgentCountContext {
  /** Ids of retracted claims; a retracted claim neither counts nor confirms. */
  retractedIds?: ReadonlySet<string>;
  /** hack id -> parent hack id, from each hack's `partOf`. */
  partOf?: ReadonlyMap<string, string>;
}

/** Q4, derived at read time. */
export function hasFirstPartyConfirmation(
  claim: AgentClaimLike,
  allClaims: readonly AgentClaimLike[],
  ctx: AgentCountContext = {},
): boolean {
  const parent = ctx.partOf?.get(claim.objectId);
  return allClaims.some(
    (c) =>
      !ctx.retractedIds?.has(c.id) &&
      (c.objectId === claim.objectId || (parent !== undefined && c.objectId === parent)) &&
      FIRST_PARTY_ROLES.includes(c.claimantRole),
  );
}

/**
 * Does this claim count towards "agent-initiated incidents" under
 * agent-count-v1? Read-time only; the answer is never stored.
 *
 * Conservative choices where the memo is silent (see the A2 report):
 *  - harmedParty `principal` is the deferred "principal-harm" lane and
 *    does not count; `third-party` and `none-known` do (an attempt at a
 *    third party still reached outward);
 *  - outcome `unknown` does not count, since the headline splits
 *    completed from attempted and an unknown outcome fits neither;
 *  - the hack's AI grade must be at least `reported`.
 */
export function countsAsAgentInitiated(
  claim: AgentClaimLike,
  allClaims: readonly AgentClaimLike[],
  grade: AiGrade,
  ctx: AgentCountContext = {},
): boolean {
  if (ctx.retractedIds?.has(claim.id)) return false;
  if (claim.predicate !== "ai-agent-unauthorized-action") return false;
  const a = claim.agentAction;
  if (!a) return false;
  if (!COUNTED_CONTEXTS.includes(a.context)) return false;
  if (a.harmedParty === "principal") return false;
  if (a.outcome === "unknown") return false;
  if (grade === "none-known" || grade === "suspected") return false;
  return hasFirstPartyConfirmation(claim, allClaims, ctx);
}

/** The discloser's own incident number; one when none is stated. */
export function agentIncidentCount(claim: AgentClaimLike): number {
  return claim.agentAction?.disclosedIncidentCount ?? 1;
}

/** A deployer or evaluator speaking about its own run: the self-disclosure dot. */
export function isSelfDisclosure(claim: AgentClaimLike): boolean {
  return claim.claimantRole === "deployer" || claim.claimantRole === "evaluator";
}

export interface AgentCountSummary {
  incidents: number;
  completed: number;
  attempted: number;
  claims: number;
  selfDisclosedClaims: number;
}

/**
 * The headline: the discloser's incident numbers added up and split into
 * completed and attempted. `gradeOf` gives each hack's grade.
 */
export function summariseAgentCount(
  claims: readonly AgentClaimLike[],
  gradeOf: (hackId: string) => AiGrade,
  ctx: AgentCountContext = {},
): AgentCountSummary {
  const s: AgentCountSummary = { incidents: 0, completed: 0, attempted: 0, claims: 0, selfDisclosedClaims: 0 };
  for (const c of claims) {
    if (!countsAsAgentInitiated(c, claims, gradeOf(c.objectId), ctx)) continue;
    const n = agentIncidentCount(c);
    s.incidents += n;
    s.claims += 1;
    if (c.agentAction!.outcome === "completed") s.completed += n;
    else s.attempted += n;
    if (isSelfDisclosure(c)) s.selfDisclosedClaims += 1;
  }
  return s;
}
