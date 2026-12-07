// agent-count-v1: agent-initiated action is defined by authorisation.
// Every name here is fictional.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentAction,
  countsAsAgentInitiated,
  hasFirstPartyConfirmation,
  summariseAgentCount,
  agentIncidentCount,
  isSelfDisclosure,
  COUNTED_CONTEXTS,
  EXCLUDED_CONTEXTS,
  AGENT_RULE,
} from "../dist/index.js";

const sj = (n) => `sj_01JZZZZZZZZZZZZZZZZZZZZZ${String(n).padStart(2, "0")}`;
const hk = (n) => `hk_01JZZZZZZZZZZZZZZZZZZZZZ${String(n).padStart(2, "0")}`;
const action = (o = {}) => ({
  context: "test-escape",
  harmedParty: "third-party",
  outcome: "completed",
  actionKinds: ["unauthorized-access"],
  deployerId: sj(1),
  ...o,
});
let n = 0;
const claim = (o = {}) => ({
  id: `cl_${++n}`,
  objectId: hk(1),
  predicate: "ai-agent-unauthorized-action",
  claimantRole: "evaluator",
  agentAction: action(),
  ...o,
});

test("the rule id and the counted and excluded contexts", () => {
  assert.equal(AGENT_RULE, "agent-count-v1");
  assert.deepEqual([...COUNTED_CONTEXTS], ["in-the-wild", "test-escape"]);
  assert.deepEqual([...EXCLUDED_CONTEXTS], ["authorized-test", "research-poc"]);
});

test("AgentAction: closed enums, at least one action kind, ids are subjects", () => {
  assert.ok(AgentAction.safeParse(action()).success);
  assert.ok(AgentAction.safeParse(action({ evaluatorId: sj(2), disclosedIncidentCount: 3 })).success);
  assert.equal(AgentAction.safeParse(action({ actionKinds: [] })).success, false);
  assert.equal(AgentAction.safeParse(action({ actionKinds: ["unauthorized-access", "unauthorized-access"] })).success, false);
  assert.equal(AgentAction.safeParse(action({ context: "somewhere" })).success, false);
  assert.equal(AgentAction.safeParse(action({ deployerId: hk(1) })).success, false);
  assert.equal(AgentAction.safeParse(action({ disclosedIncidentCount: 0 })).success, false);
  assert.equal(AgentAction.safeParse(action({ disclosedIncidentCount: 1.5 })).success, false);
  assert.equal(AgentAction.safeParse({ ...action(), notes: "x" }).success, false);
});

test("a test-escape that reached a third party counts, once a first party has spoken", () => {
  const c = claim();
  assert.equal(countsAsAgentInitiated(c, [c], "reported"), true, "an evaluator's own claim is first-party");
  const inTheWild = claim({ agentAction: action({ context: "in-the-wild" }) });
  assert.equal(countsAsAgentInitiated(inTheWild, [inTheWild], "reported"), true);
  assert.equal(countsAsAgentInitiated(c, [], "reported"), false, "confirmation is read from allClaims, so the claim must be in it");
});

test("a press-only claim does not count until a first party confirms, and Q4 is derived", () => {
  const press = claim({ claimantRole: "press" });
  assert.equal(hasFirstPartyConfirmation(press, [press]), false);
  assert.equal(countsAsAgentInitiated(press, [press], "reported"), false);
  const victim = claim({ claimantRole: "victim", predicate: "ai-assisted", agentAction: undefined });
  assert.equal(countsAsAgentInitiated(press, [press, victim], "reported"), true, "a later confirmation is just a new claim");
  const retracted = { retractedIds: new Set([victim.id]) };
  assert.equal(countsAsAgentInitiated(press, [press, victim], "reported", retracted), false, "a retracted confirmation confirms nothing");
});

test("confirmation on the partOf parent counts; on an unrelated hack it does not", () => {
  const press = claim({ objectId: hk(2), claimantRole: "press" });
  const parentConfirm = claim({ objectId: hk(9), claimantRole: "government" });
  const unrelated = claim({ objectId: hk(7), claimantRole: "government" });
  const partOf = new Map([[hk(2), hk(9)]]);
  assert.equal(countsAsAgentInitiated(press, [press, parentConfirm], "reported", { partOf }), true);
  assert.equal(countsAsAgentInitiated(press, [press, parentConfirm], "reported"), false, "no partOf map: no inheritance");
  assert.equal(countsAsAgentInitiated(press, [press, unrelated], "reported", { partOf }), false);
});

test("authorised tests and research prototypes never count (fictional proof-of-concept malware)", () => {
  for (const context of ["authorized-test", "research-poc", "unknown"]) {
    const c = claim({ agentAction: action({ context }) });
    assert.equal(countsAsAgentInitiated(c, [c], "established"), false, context);
  }
});

test("human-directed claims stay ai-assisted and are never counted here", () => {
  // Fictional stand-ins: a human-directed campaign, LLM-calling malware, a hijacked coding agent.
  for (const label of ["fictional-directed-campaign", "fictional-llm-malware", "fictional-agent-hijack"]) {
    const c = claim({ id: label, predicate: "ai-assisted", agentAction: undefined, claimantRole: "government" });
    assert.equal(countsAsAgentInitiated(c, [c], "established"), false, label);
  }
  const t = claim({ predicate: "ai-targeted", agentAction: undefined });
  assert.equal(countsAsAgentInitiated(t, [t], "established"), false);
});

test("an agent claim without agentAction cannot count", () => {
  const c = claim({ agentAction: undefined });
  assert.equal(countsAsAgentInitiated(c, [c], "reported"), false);
});

test("principal harm, unknown outcome and a low grade do not count", () => {
  const p = claim({ agentAction: action({ harmedParty: "principal" }) });
  assert.equal(countsAsAgentInitiated(p, [p], "reported"), false);
  const u = claim({ agentAction: action({ outcome: "unknown" }) });
  assert.equal(countsAsAgentInitiated(u, [u], "reported"), false);
  const c = claim();
  assert.equal(countsAsAgentInitiated(c, [c], "none-known"), false);
  assert.equal(countsAsAgentInitiated(c, [c], "suspected"), false);
  for (const g of ["reported", "corroborated", "established"]) assert.equal(countsAsAgentInitiated(c, [c], g), true, g);
});

test("none-known harm and every non-completed outcome still count (attempts reached outward)", () => {
  for (const outcome of ["attempted", "stopped-self", "stopped-by-victim", "stopped-by-operator"]) {
    const c = claim({ agentAction: action({ outcome, harmedParty: "none-known" }) });
    assert.equal(countsAsAgentInitiated(c, [c], "reported"), true, outcome);
  }
});

test("a retracted claim does not count", () => {
  const c = claim();
  assert.equal(countsAsAgentInitiated(c, [c], "reported", { retractedIds: new Set([c.id]) }), false);
});

test("the headline counts the discloser's own number and splits completed from attempted", () => {
  const a = claim({ agentAction: action({ disclosedIncidentCount: 3 }), claimantRole: "deployer", objectId: hk(1) });
  const b = claim({ agentAction: action({ outcome: "attempted", disclosedIncidentCount: 19 }), claimantRole: "evaluator", objectId: hk(2) });
  const c = claim({ agentAction: action({ context: "research-poc" }), claimantRole: "evaluator", objectId: hk(3) });
  const d = claim({ claimantRole: "press", objectId: hk(4) });
  const s = summariseAgentCount([a, b, c, d], () => "reported");
  assert.deepEqual(s, { incidents: 22, completed: 3, attempted: 19, claims: 2, selfDisclosedClaims: 2 });
  assert.equal(agentIncidentCount(claim()), 1);
  assert.equal(agentIncidentCount(a), 3);
  assert.ok(isSelfDisclosure(a) && !isSelfDisclosure(d));
});
