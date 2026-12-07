// ledger-inclusion-v1, including the "corrected M3" cases. Every incident
// below is fictional; ids are placeholders.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inclusion,
  rankLedger,
  F_MIN_USD,
  F_MARKER_USD,
  R_MIN,
  R_MARKER,
  G_PENALTY_MIN_USD,
  S_SUPPLYCHAIN_MIN_ORGS,
  LEDGER_CAP,
  OCCURRED_FLOOR,
  INCLUSION_RULE,
} from "../dist/index.js";

let k = 0;
const item = (kind, o = {}) => ({
  axis: "G",
  kind,
  statedBy: "government-advisory",
  sourceId: "us-gov",
  sourceIndex: 0,
  ...o,
});
const usd = (kind, value, o = {}) => item(kind, { value, unit: "USD", valuedAt: "2024-05-01", ...o });
const rec = (kind, value, o = {}) => item(kind, { value, unit: "records", ...o });
const hack = (basis, o = {}) => ({
  id: `hk_fictional_${++k}`,
  nature: "intrusion",
  completed: true,
  occurred: { from: "2024-03" },
  firstDisclosedAt: { from: "2024-04-02" },
  campaignAnchors: {},
  identityAnchor: true,
  inclusionBasis: basis,
  ...o,
});
const conviction = () => item("conviction", { statedBy: "court-record" });

test("constants are the memo's", () => {
  assert.equal(INCLUSION_RULE, "ledger-inclusion-v1");
  assert.equal(F_MIN_USD, 100_000_000);
  assert.equal(F_MARKER_USD, 1_000_000_000);
  assert.equal(R_MIN, 100_000_000);
  assert.equal(R_MARKER, 500_000_000);
  assert.equal(G_PENALTY_MIN_USD, 10_000_000);
  assert.equal(S_SUPPLYCHAIN_MIN_ORGS, 1000);
  assert.equal(LEDGER_CAP, 50);
  assert.equal(OCCURRED_FLOOR, "2010-01-01");
});

test("M2: a fictional webmail breach of 3 billion accounts is in on Path 1", () => {
  const r = inclusion(hack([rec("records-stated", 3_000_000_000, { statedBy: "victim-statement" })]));
  assert.equal(r.path, 1);
  assert.deepEqual(r.axes, ["M2", "R"]);
  assert.equal(r.recordsLowerBound, 3_000_000_000);
});

test("M1: a fictional exchange theft of USD 6B is in on Path 1 (F also met)", () => {
  const r = inclusion(hack([usd("theft-usd", 6_000_000_000, { statedBy: "court-record" }), item("government-attribution")]));
  assert.equal(r.path, 1);
  assert.deepEqual(r.axes, ["M1", "F", "G"]);
  assert.equal(r.usdLowerBound, 6_000_000_000);
  assert.equal(inclusion(hack([usd("theft-usd", 999_999_999)])).axes.includes("M1"), false);
});

test("F + G: a fictional USD 115M settlement plus a conviction qualifies on Path 2 (wrongly excluded before)", () => {
  const r = inclusion(hack([usd("settlement-usd", 115_000_000, { statedBy: "court-record" }), conviction()]));
  assert.equal(r.path, 2);
  assert.deepEqual(r.axes, ["F", "G"]);
  const r2 = inclusion(hack([usd("settlement-usd", 148_000_000, { statedBy: "court-record" }), conviction()]));
  assert.equal(r2.path, 2);
});

test("R only is out: a fictional 150M-account breach with nothing else", () => {
  const r = inclusion(hack([rec("records-stated", 150_000_000, { statedBy: "victim-statement" })]));
  assert.equal(r.qualifies, false);
  assert.deepEqual(r.axes, ["R"]);
  assert.equal(r.path, null);
});

test("G only is out: a fictional borderline case with a penalty and nothing else", () => {
  const r = inclusion(hack([usd("regulator-penalty", 50_000_000, { statedBy: "regulatory-filing" })]));
  assert.deepEqual(r.axes, ["G"]);
  assert.equal(r.qualifies, false);
});

test("corrected M3: a vulnerability-only emergency directive does not count", () => {
  const vuln = inclusion(hack([item("cisa-ed-vulnerability", { axis: "M3" })]));
  assert.deepEqual(vuln.axes, []);
  assert.equal(vuln.qualifies, false);
  const vuln2 = inclusion(hack([item("cisa-ed-vulnerability", { axis: "M3" }), item("csrb-review-other", { axis: "M3" })]));
  assert.equal(vuln2.qualifies, false);
});

test("corrected M3: a directive about a named organisation's compromise does", () => {
  for (const kind of ["cisa-ed-compromise", "csrb-review-compromise", "national-emergency", "critical-incident", "rescue-measure"]) {
    const r = inclusion(hack([item(kind, { axis: "M3" })]));
    assert.equal(r.path, 1, kind);
    assert.deepEqual(r.axes, ["M3"], kind);
  }
});

test("a vulnerability-only directive can still be readmitted through S + G", () => {
  const r = inclusion(hack([item("cisa-ed-vulnerability", { axis: "M3" }), item("critical-infrastructure-disruption", { axis: "S" }), item("government-attribution")]));
  assert.equal(r.path, 2);
  assert.deepEqual(r.axes, ["S", "G"]);
});

test("HIBP: a verified count counts for M2, an unverified one (a fictional aggregator dump) does not", () => {
  const good = inclusion(hack([rec("records-hibp-verified", 600_000_000, { statedBy: "curated-database", sourceId: "hibp-breaches" })]));
  assert.equal(good.path, 1);
  const bad = inclusion(hack([rec("records-hibp-unverified", 600_000_000, { statedBy: "curated-database", sourceId: "hibp-breaches" })]));
  assert.deepEqual(bad.axes, []);
  assert.equal(bad.qualifies, false);
  // HIBP is admitted only for a verified record count, not for money.
  const money = inclusion(hack([usd("loss-usd", 2_000_000_000, { statedBy: "curated-database", sourceId: "hibp-breaches" })]));
  assert.deepEqual(money.axes, []);
});

test("the gate: vulnerabilities, outages and leak-site claims are out however large", () => {
  const big = [rec("records-stated", 900_000_000, { statedBy: "victim-statement" }), item("government-attribution")];
  for (const nature of ["vulnerability", "outage", "scrape", "aggregation"]) {
    const r = inclusion(hack(big, { nature }));
    assert.equal(r.qualifies, false, nature);
    assert.deepEqual(r.gate.failures, ["excluded-nature"]);
  }
  const leak = inclusion(hack(big, { nature: "leak-site-claim" }));
  assert.deepEqual(leak.gate.failures, ["leak-site-claim"]);
});

test("a scrape is admitted only because a regulator penalised it as a breach", () => {
  const basis = [
    rec("records-stated", 520_000_000, { statedBy: "regulatory-filing" }),
    usd("regulator-breach-penalty", 265_000_000, { statedBy: "regulatory-filing" }),
  ];
  const r = inclusion(hack(basis, { nature: "scrape" }));
  assert.equal(r.gate.ok, true);
  assert.equal(r.path, 1);
  assert.equal(inclusion(hack(basis.slice(0, 1), { nature: "scrape" })).qualifies, false, "without the penalty it is out");
  assert.equal(inclusion(hack(basis, { nature: "leak-site-claim" })).qualifies, false, "a leak-site claim is never admitted");
});

test("the gate: not completed, before the floor, or no anchor", () => {
  const strong = [usd("theft-usd", 2_000_000_000, { statedBy: "court-record" })];
  assert.deepEqual(inclusion(hack(strong, { completed: false })).gate.failures, ["not-completed"]);
  assert.deepEqual(inclusion(hack(strong, { occurred: { from: "2009-12-31" } })).gate.failures, ["before-floor"]);
  assert.deepEqual(inclusion(hack(strong, { occurred: { from: "2009" } })).gate.failures, ["before-floor"]);
  assert.equal(inclusion(hack(strong, { occurred: { from: "2010-01-01" } })).gate.ok, true);
  assert.equal(inclusion(hack(strong, { occurred: { from: "2010" } })).gate.ok, true);
  assert.deepEqual(inclusion(hack(strong, { identityAnchor: false })).gate.failures, ["no-anchor"]);
  assert.equal(inclusion(hack(strong, { identityAnchor: false, campaignAnchors: { cisaAdvisory: "AA24-001A" } })).gate.ok, true);
  assert.equal(inclusion(hack(strong, { identityAnchor: false, campaignAnchors: { cve: ["CVE-2024-0001"] } })).gate.ok, true);
});

test("evidence: only a government, court, regulator or the victim itself evidences an axis", () => {
  for (const statedBy of ["journalist-inference", "security-vendor", "attacker-self-claim", "auto-aggregator", "onchain-analysis"]) {
    const r = inclusion(hack([usd("theft-usd", 2_000_000_000, { statedBy })]));
    assert.equal(r.qualifies, false, statedBy);
    assert.ok(r.warnings.length > 0);
  }
  for (const statedBy of ["government-advisory", "court-record", "regulatory-filing", "victim-statement"]) {
    assert.equal(inclusion(hack([usd("theft-usd", 2_000_000_000, { statedBy })])).path, 1, statedBy);
  }
});

test("an axis whose source is link-only, excluded or unknown cannot satisfy the gate", () => {
  for (const sourceId of ["hackmageddon", "defillama-hacks", "no-such-source", "mitre-attack"]) {
    const r = inclusion(hack([usd("theft-usd", 2_000_000_000, { sourceId })]));
    assert.equal(r.qualifies, false, sourceId);
  }
});

test("thresholds are inclusive and exact", () => {
  const f = (v) => inclusion(hack([usd("fine-usd", v, { statedBy: "regulatory-filing" }), conviction()])).qualifies;
  assert.equal(f(F_MIN_USD), true, "exactly USD 100M qualifies");
  assert.equal(f(F_MIN_USD - 1), false);
  const s = (n) => inclusion(hack([item("supply-chain-orgs", { value: n, unit: "orgs" }), item("charge")])).qualifies;
  assert.equal(s(1000), true);
  assert.equal(s(999), false);
  const g = (v) => inclusion(hack([item("critical-infrastructure-disruption"), usd("regulator-penalty", v, { statedBy: "regulatory-filing" })])).qualifies;
  assert.equal(g(10_000_000), true);
  assert.equal(g(9_999_999), false);
  const r = (v) => inclusion(hack([rec("records-stated", v, { statedBy: "victim-statement" }), conviction()])).axes.includes("R");
  assert.equal(r(100_000_000), true);
  assert.equal(r(99_999_999), false);
});

test("a USD value needs its unit and an event-date valuation", () => {
  const noDate = item("theft-usd", { value: 2_000_000_000, unit: "USD", statedBy: "court-record" });
  assert.deepEqual(inclusion(hack([noDate])).axes, []);
  const wrongUnit = item("theft-usd", { value: 2_000_000_000, unit: "records", statedBy: "court-record" });
  assert.deepEqual(inclusion(hack([wrongUnit])).axes, []);
});

test("Path A: an AI claim graded reported or higher is included, uncapped, and skips the gate", () => {
  const weak = hack([], { aiGrade: "reported", nature: "intrusion", identityAnchor: false });
  const r = inclusion(weak);
  assert.equal(r.qualifies, false);
  assert.equal(r.pathA, true);
  assert.equal(r.included, true);
  for (const g of ["none-known", "suspected", undefined]) assert.equal(inclusion(hack([], { aiGrade: g })).pathA, false, String(g));
  for (const g of ["corroborated", "established"]) assert.equal(inclusion(hack([], { aiGrade: g })).pathA, true, g);
});

test("a mislabelled axis is reported but the kind and value decide", () => {
  const r = inclusion(hack([usd("theft-usd", 2_000_000_000, { axis: "G", statedBy: "court-record" })]));
  assert.equal(r.path, 1);
  assert.ok(r.warnings.some((w) => w.includes("labelled G")));
});

// ---- ranking ------------------------------------------------------------

test("sort: Path 1 first, then more axes, USD, records, earlier disclosure, then id", () => {
  const p2 = hack([usd("settlement-usd", 900_000_000, { statedBy: "court-record" }), conviction()], { id: "hk_p2" });
  const p1small = hack([item("cisa-ed-compromise", { axis: "M3" })], { id: "hk_p1small" });
  const p1many = hack([item("cisa-ed-compromise", { axis: "M3" }), usd("theft-usd", 300_000_000, { statedBy: "court-record" }), conviction()], { id: "hk_p1many" });
  const r = rankLedger([p2, p1small, p1many]);
  assert.deepEqual(r.ranked.map((x) => x.id), ["hk_p1many", "hk_p1small", "hk_p2"]);
  assert.deepEqual(r.ranked.map((x) => x.rank), [1, 2, 3]);

  const mk = (id, value, extra = {}) => hack([usd("settlement-usd", value, { statedBy: "court-record" }), conviction()], { id, ...extra });
  const byUsd = rankLedger([mk("hk_a", 200_000_000), mk("hk_b", 300_000_000)]);
  assert.deepEqual(byUsd.ranked.map((x) => x.id), ["hk_b", "hk_a"]);
  const early = rankLedger([mk("hk_a", 200_000_000, { firstDisclosedAt: { from: "2024-06" } }), mk("hk_b", 200_000_000, { firstDisclosedAt: { from: "2024-02" } })]);
  assert.deepEqual(early.ranked.map((x) => x.id), ["hk_b", "hk_a"], "earlier first disclosure first");
  const ties = rankLedger([mk("hk_z", 200_000_000), mk("hk_m", 200_000_000)]);
  assert.deepEqual(ties.ranked.map((x) => x.id), ["hk_m", "hk_z"], "id breaks a full tie");
  const recs = (id, n) => hack([rec("records-stated", n, { statedBy: "victim-statement" }), usd("settlement-usd", 150_000_000, { statedBy: "court-record" })], { id });
  assert.deepEqual(rankLedger([recs("hk_x", 150_000_000), recs("hk_y", 180_000_000)]).ranked.map((x) => x.id), ["hk_y", "hk_x"], "records break a USD tie");
});

test("the cap displaces the lowest and leaves every record intact", () => {
  const hacks = Array.from({ length: LEDGER_CAP + 2 }, (_, i) =>
    hack([usd("settlement-usd", 100_000_000 + i * 1_000_000, { statedBy: "court-record" }), conviction()], { id: `hk_cap_${String(i).padStart(2, "0")}` }),
  );
  const before = JSON.stringify(hacks);
  const r = rankLedger(hacks);
  assert.equal(r.ranked.length, LEDGER_CAP);
  assert.deepEqual(r.displaced, ["hk_cap_01", "hk_cap_00"]);
  assert.equal(r.ranked[0].id, "hk_cap_51");
  assert.equal(JSON.stringify(hacks), before, "inputs are not mutated");
  const dropped = hacks.find((h) => h.id === "hk_cap_00");
  assert.equal(inclusion(dropped).qualifies, true, "a displaced hack still qualifies; only the view drops it");
  assert.equal(rankLedger(hacks.slice(2)).ranked.length, LEDGER_CAP);
  assert.deepEqual(rankLedger(hacks, undefined, 10).displaced.length, LEDGER_CAP + 2 - 10);
  assert.equal(r.cap, 50);
});

test("the AI section is uncapped and ordered by first disclosure", () => {
  const ai = Array.from({ length: 60 }, (_, i) =>
    hack([], { id: `hk_ai_${String(i).padStart(2, "0")}`, aiGrade: "reported", firstDisclosedAt: { from: `2026-${String(1 + (i % 9)).padStart(2, "0")}` } }),
  );
  const r = rankLedger([...ai, hack([], { id: "hk_none", aiGrade: "suspected" })]);
  assert.equal(r.aiSection.length, 60);
  assert.ok(!r.aiSection.includes("hk_none"));
  assert.equal(r.ranked.length, 0);
  assert.equal(r.aiSection[0], "hk_ai_00");
});
