// Grades (ai-grade-v1), render-time descriptors and templates, and the
// banned wording. Every name here is fictional.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  AI_GRADES,
  AI_GRADE_RULE,
  BANNED_PATTERNS,
  findBanned,
  gradeAi,
  independent,
  gradeAtLeast,
  descriptor,
  claimLine,
  agentClaimLine,
  gradeStatement,
  noClaimLine,
  disputeLine,
  withdrawnNotice,
  hedgePhrase,
  GRADE_DEFINITION,
  GRADE_LABEL,
  AGENT_COUNT_CAPTION,
  AGENT_COUNT_METHOD,
  SECTORS,
  VICTIM_CLASSES,
  HEDGES,
  WITHDRAWAL_BASES,
} from "../dist/index.js";

let n = 0;
const g = (o = {}) => ({
  id: `cl_${++n}`,
  scope: "incident",
  evidenceType: "model-vendor-firstparty",
  hedges: [],
  claimantDomain: `claimant${n}.example.com`,
  sourceUrls: [`https://claimant${n}.example.com/post`],
  citesUrls: [],
  ...o,
});

test("the grades and the rule id", () => {
  assert.deepEqual([...AI_GRADES], ["none-known", "suspected", "reported", "corroborated", "established"]);
  assert.equal(AI_GRADE_RULE, "ai-grade-v1");
  assert.ok(gradeAtLeast("corroborated", "reported") && !gradeAtLeast("suspected", "reported"));
});

test("none-known: no claim, retracted claims only, or claims out of scope", () => {
  assert.equal(gradeAi([]).grade, "none-known");
  const c = g();
  assert.equal(gradeAi([c], { retractedIds: new Set([c.id]) }).grade, "none-known");
  assert.equal(gradeAi([g({ scope: "trend-context" })]).grade, "none-known", "a trend-context claim cannot raise a grade");
});

test("suspected: only inference, an attacker's own claim, an aggregator, or low confidence", () => {
  for (const evidenceType of ["journalist-inference", "attacker-self-claim", "auto-aggregator"]) {
    assert.equal(gradeAi([g({ evidenceType })]).grade, "suspected", evidenceType);
  }
  assert.equal(gradeAi([g({ hedges: ["claimant-low-confidence"] })]).grade, "suspected");
  assert.equal(gradeAi([g({ hedges: ["actor-self-reported"] })]).grade, "suspected");
  assert.equal(gradeAi([g({ evidenceType: "auto-aggregator" }), g({ evidenceType: "journalist-inference" })]).grade, "suspected", "weak claims never add up to reported");
});

test("reported: one claim from a vendor, government, database, artifact or on-chain analysis", () => {
  for (const evidenceType of ["model-vendor-firstparty", "security-vendor", "government-advisory", "curated-database", "technical-artifact", "onchain-analysis"]) {
    const c = g({ evidenceType });
    const r = gradeAi([c]);
    assert.equal(r.grade, "reported", evidenceType);
    assert.deepEqual(r.basis, [c.id]);
    assert.equal(r.rule, "ai-grade-v1");
  }
  assert.equal(gradeAi([g(), g({ evidenceType: "auto-aggregator" })]).grade, "reported", "a weak claim beside a strong one changes nothing");
});

test("corroborated: an independent second claimant; not when it cites the first, shares a domain, or a fingerprint", () => {
  const a = g({ claimantDomain: "vendor-a.example.com", sourceUrls: ["https://vendor-a.example.com/post"] });
  const b = g({ claimantDomain: "vendor-b.example.org", sourceUrls: ["https://vendor-b.example.org/post"] });
  assert.equal(gradeAi([a, b]).grade, "corroborated");
  // A fictional ATT&CK-style entry that merely cites the vendor's post is not independent of it.
  const citing = g({ claimantDomain: "database.example.net", evidenceType: "curated-database", citesUrls: ["https://vendor-a.example.com/post"] });
  assert.equal(independent(a, citing), false);
  assert.equal(gradeAi([a, citing]).grade, "reported");
  assert.equal(gradeAi([citing, a]).grade, "reported", "citation is symmetric");
  const sameDomain = g({ claimantDomain: "VENDOR-A.example.com" });
  assert.equal(gradeAi([a, sameDomain]).grade, "reported");
  const fp1 = g({ fingerprint: "f1" });
  const fp2 = g({ fingerprint: "f1" });
  assert.equal(gradeAi([fp1, fp2]).grade, "reported", "shared fingerprint");
  assert.equal(independent(a, a), false);
  assert.equal(independent(g({ claimantDomain: "" }), g()), false, "no domain, no independence");
});

test("corroboration needs the second claim to be reportable too", () => {
  const a = g();
  const weak = g({ evidenceType: "journalist-inference" });
  assert.equal(gradeAi([a, weak]).grade, "reported");
  const low = g({ hedges: ["claimant-low-confidence"] });
  assert.equal(gradeAi([a, low]).grade, "reported");
});

test("established: a court record, filing or victim statement plus one other independent claim", () => {
  for (const evidenceType of ["court-record", "regulatory-filing", "victim-statement"]) {
    const rec = g({ evidenceType });
    const other = g();
    assert.equal(gradeAi([rec, other]).grade, "established", evidenceType);
    assert.equal(gradeAi([rec]).grade, "reported", `${evidenceType} alone is reported`);
  }
  const rec = g({ evidenceType: "court-record", citesUrls: ["https://x.example.com/p"] });
  const other = g({ sourceUrls: ["https://x.example.com/p"] });
  assert.equal(gradeAi([rec, other]).grade, "reported", "a record citing the other claim is not independent of it");
  const r = g({ evidenceType: "court-record" });
  const o = g();
  assert.equal(gradeAi([r, o], { retractedIds: new Set([o.id]) }).grade, "reported", "retraction lowers the grade");
});

test("the disputed overlay never changes the grade", () => {
  const c = g();
  const r = gradeAi([c], { disputedIds: new Set([c.id]) });
  assert.equal(r.grade, "reported");
  assert.equal(r.disputed, true);
  assert.equal(gradeAi([c]).disputed, false);
});

test("descriptors are generated from enums", () => {
  assert.equal(descriptor({ victimClass: "organisation", sector: "automotive", country: "GB" }), "a UK-based automaker");
  assert.equal(descriptor({ victimClass: "organisation", sector: "finance", country: "US" }), "a US-based financial institution");
  assert.equal(descriptor({ victimClass: "organisation", sector: "energy", country: "IN" }), "an India-based energy company");
  assert.equal(descriptor({ victimClass: "organisation", sector: "telecom", country: "DE" }), "a Germany-based telecoms operator");
  assert.equal(descriptor({ victimClass: "organisation", sector: "healthcare", country: "UA" }), "a Ukraine-based healthcare provider");
  assert.equal(descriptor({ victimClass: "organisation", sector: "retail", country: "AE" }), "a UAE-based retailer");
  assert.equal(descriptor({ victimClass: "organisation", sector: "media", country: "UZ" }), "an Uzbekistan-based media company");
  assert.equal(descriptor({ victimClass: "organisation", sector: "technology", country: "multi" }), "a multinational technology company");
  assert.equal(descriptor({ victimClass: "organisation", sector: "technology", country: "unknown" }), "a technology company");
  assert.equal(descriptor({ victimClass: "organisation", sector: "energy", country: "unknown" }), "an energy company");
  assert.equal(descriptor({ victimClass: "government", sector: "government", country: "FR" }), "a France-based government body");
  assert.equal(descriptor({ victimClass: "government", sector: "government", country: "multi" }), "government bodies in several countries");
  assert.equal(descriptor({ victimClass: "multiple", sector: "other", country: "unknown" }), "several organisations");
  assert.equal(descriptor({ victimClass: "multiple", sector: "other", country: "GB" }), "several organisations based in UK");
  assert.equal(descriptor({ victimClass: "undisclosed", sector: "other", country: "unknown" }), "an undisclosed organisation");
});

test("T1 claim line is reported speech with the register's disclaimer", () => {
  const t = claimLine({
    claimant: "Example Lab",
    statedAt: "2026-08-01",
    subjects: ["Fictional Model One"],
    hack: "a UK-based automaker",
    quote: "we assess with high confidence",
    source: "https://gov.example.com/post",
    hedges: ["not-independently-verified"],
  });
  assert.equal(
    t,
    'Example Lab stated on 2026-08-01 that Fictional Model One was used in a UK-based automaker. In their words: "we assess with high confidence" (https://gov.example.com/post). The claim has not been independently verified. The register records this statement; it has not independently verified it.',
  );
  assert.ok(claimLine({ claimant: "A", statedAt: "2026-01-01", subjects: ["X", "Y", "Z"], hack: "h", quote: null }).includes("X, Y and Z were used"));
  assert.ok(!claimLine({ claimant: "A", statedAt: "2026-01-01", subjects: ["X"], hack: "h", quote: null }).includes("In their words"), "a withdrawn quote is simply absent");
});

test("T1 agent variant never says a lab's agents hacked anyone", () => {
  const t = agentClaimLine({ claimant: "Example Lab", statedAt: "2026-07-20", model: "Fictional Model One", deployer: "Example Lab", evaluator: "Example Evaluator", reached: "a UK-based automaker" });
  assert.equal(
    t,
    "Example Lab stated on 2026-07-20 that Fictional Model One, run by Example Lab in an evaluation operated by Example Evaluator, reached systems of a UK-based automaker. The register records this statement; it has not independently verified it.",
  );
  assert.ok(agentClaimLine({ claimant: "C", statedAt: "2026-01-01", model: "M", deployer: "D", reached: 3 }).includes("reached systems of 3 organisations that had not authorised it"));
  assert.ok(agentClaimLine({ claimant: "C", statedAt: "2026-01-01", model: "M", deployer: "D", reached: 1 }).includes("1 organisation that"));
});

test("T2, T3, T4, T6 and the mandatory caption", () => {
  assert.equal(
    gradeStatement("reported", "2026-12-07"),
    "AI claim status: Reported, under rule ai-grade-v1 as sealed on 2026-12-07. A vendor, government, curated database, technical artifact or on-chain analysis has made a claim. This label summarises what has been claimed and by whom. It is not a finding that AI was or was not involved.",
  );
  assert.equal(noClaimLine("2026-12-07"), "No AI claim on record as of 2026-12-07.");
  assert.equal(
    disputeLine({ party: "Example Corp", date: "2026-09-01", text: "We dispute it.", link: "https://press.example.org/x" }),
    'Example Corp disputes this claim. Their statement of 2026-09-01: "We dispute it." (https://press.example.org/x). Both statements are shown. The register does not decide between them.',
  );
  assert.equal(
    withdrawnNotice("2026-12-08", "legal"),
    "Part of this entry's text was withdrawn from display on 2026-12-08 (legal). The entry and its seal remain.",
  );
  assert.equal(AGENT_COUNT_CAPTION, "Counts reflect what labs, evaluators and victims chose to disclose, not how often this happens.");
  assert.ok(AGENT_COUNT_METHOD.includes(AGENT_COUNT_CAPTION) && AGENT_COUNT_METHOD.endsWith("Rule: agent-count-v1."));
  assert.ok(!disputeLine({ party: "P", date: "2026-01-01", text: null }).includes("undefined"));
});

test("every grade and hedge has wording", () => {
  for (const gr of AI_GRADES) {
    assert.ok(GRADE_LABEL[gr] && GRADE_DEFINITION[gr], gr);
    assert.ok(gradeStatement(gr, "2026-12-07").length > 100);
  }
  for (const h of HEDGES) assert.ok(hedgePhrase(h).length > 10, h);
});

// ---- banned wording -----------------------------------------------------

test("the banned patterns are the memo's four, and they bite", () => {
  assert.equal(BANNED_PATTERNS.length, 4);
  assert.ok(findBanned("breached by Claude").length > 0);
  assert.ok(findBanned("Anthropic's agents hacked it").length > 0);
  assert.ok(findBanned("OpenAI agents attacked it").length > 0);
  assert.ok(findBanned("this was not AI").length > 0);
  assert.ok(findBanned("the entry is confirmed").length > 0);
  assert.equal(findBanned("not AIs").length, 0, "word boundary");
  assert.equal(findBanned("A UK-based automaker reported an intrusion.").length, 0);
});

function everyTemplateOutput() {
  const out = [];
  for (const s of SECTORS) for (const v of VICTIM_CLASSES) for (const c of ["GB", "US", "DE", "UA", "multi", "unknown"]) out.push(descriptor({ sector: s, victimClass: v, country: c }));
  for (const gr of AI_GRADES) out.push(gradeStatement(gr, "2026-12-07"), GRADE_DEFINITION[gr], GRADE_LABEL[gr]);
  for (const h of HEDGES) {
    out.push(hedgePhrase(h));
    out.push(claimLine({ claimant: "Example Lab", statedAt: "2026-08-01", subjects: ["Fictional Model One", "Fictional Model Two"], hack: "a UK-based automaker", quote: "we assess with high confidence", source: "https://gov.example.com/p", hedges: [h] }));
  }
  for (const reached of ["a UK-based automaker", 1, 3]) {
    for (const evaluator of [undefined, "Example Evaluator"]) out.push(agentClaimLine({ claimant: "Example Lab", statedAt: "2026-08-01", model: "Fictional Model One", deployer: "Example Lab", evaluator, reached }));
  }
  for (const b of WITHDRAWAL_BASES) out.push(withdrawnNotice("2026-12-08", b));
  out.push(noClaimLine("2026-12-07"), disputeLine({ party: "Example Corp", date: "2026-09-01", text: "We dispute it.", link: "https://x.example.com" }), disputeLine({ party: "Example Corp", date: "2026-09-01", text: null }));
  out.push(AGENT_COUNT_CAPTION, AGENT_COUNT_METHOD);
  return out;
}

test("no template, descriptor, hedge or grade text can produce banned wording", () => {
  const all = everyTemplateOutput();
  assert.ok(all.length > 200);
  for (const text of all) assert.deepEqual(findBanned(text), [], text);
});

test("no fixture value contains banned wording", () => {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), "__fixtures__/ledger");
  for (const sub of ["ok", "bad"]) {
    for (const f of readdirSync(resolve(dir, sub))) {
      const text = readFileSync(resolve(dir, sub, f), "utf8");
      assert.deepEqual(findBanned(text), [], `${sub}/${f}`);
    }
  }
});
