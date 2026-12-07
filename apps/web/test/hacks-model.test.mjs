// The hack pages' derived numbers, from the chain alone: retractions follow
// the verifier's effectiveRetractions (including the cascade), so a hack whose
// only claims sit under a retracted hack or subject is ungraded and uncounted.
// Also: ledger-build reads an http:// base (an emulator or a test server).
// Every value is fictional.
//   node --test apps/web/test/hacks-model.test.mjs

import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(web, "node_modules", ".cache", "hacks-model-test", "bundle.mjs");
mkdirSync(dirname(outfile), { recursive: true });
await build({
  stdin: {
    contents: `
      export * from "@/lib/ledger-model";
      export { ledgerAtBuild } from "@/lib/ledger-build";
      export { gradeAi, summariseAgentCount } from "@agent-civilizations/schema";`,
    resolveDir: web,
    loader: "js",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  alias: { "@": web },
  external: ["node:*"],
  logLevel: "error",
});

// FIRESTORE_BASE is read when ledger-build loads, so serve before importing.
const served = { ledger: [], ledgerCheckpoints: [] };
const hits = [];
const server = createServer((req, res) => {
  hits.push(req.url);
  const name = new URL(req.url, "http://x").pathname.split("/").pop();
  const rows = served[name];
  if (!rows) {
    res.statusCode = 404;
    res.end("{}");
    return;
  }
  const field = (v) => (typeof v === "string" ? { stringValue: v } : { integerValue: String(v) });
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ documents: rows.map((r) => ({ fields: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, field(v)])) })) }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
process.env.FIRESTORE_BASE = `http://127.0.0.1:${port}/v1/projects/demo-test/databases/(default)/documents`;
delete process.env.AC_HACKS_FIXTURE;
const m = await import(pathToFileURL(outfile).href);

let seq = 0;
const rec = (kind, id, extra = {}) => {
  const n = seq++;
  return { id, kind, seq: n, recordedAt: `2026-12-${String(1 + n).padStart(2, "0")}T09:00:00.000Z`, contentHash: "00", prevHash: null, ...extra };
};
const claim = (id, objectId, extra = {}) =>
  rec("claim", id, {
    objectId, scope: "incident", predicate: "ai-assisted", claimantRole: "government",
    evidenceType: "government-advisory", hedges: [], subjectIds: ["sj1"], claimantId: "sj2", ...extra,
  });

function chain(extra) {
  seq = 0;
  return [
    rec("charter", "ch1"),
    rec("subject", "sj1"),
    rec("subject", "sj2"),
    rec("hack", "hk1"),
    rec("hack", "hk2"),
    claim("cl1", "hk1"),
    claim("cl2", "hk2", { subjectIds: [] }),
    ...extra(),
  ];
}

const gradeOf = (records, hackId) => {
  const retracted = new Set(m.retractionIndex(records).keys());
  const claims = m.ofKind(records, "claim").filter((c) => c.objectId === hackId).map((c) => ({
    id: c.id, scope: c.scope, evidenceType: c.evidenceType, hedges: c.hedges,
    claimantDomain: "gov.example", sourceUrls: ["https://gov.example/a"], citesUrls: [],
  }));
  return m.gradeAi(claims, { retractedIds: retracted }).grade;
};

test("with no retraction, a government claim grades reported", () => {
  const records = chain(() => []);
  assert.equal(m.retractionIndex(records).size, 0);
  assert.equal(gradeOf(records, "hk1"), "reported");
});

test("a claim whose subject was retracted is retracted by cascade; its hack is ungraded", () => {
  const records = chain(() => [rec("retraction", "rt1", { retracts: ["sj1"], reason: "duplicate", supersededBy: "sj2" })]);
  const idx = m.retractionIndex(records);
  assert.equal(idx.get("sj1")?.via, "direct");
  assert.equal(idx.get("cl1")?.via, "subject");
  assert.equal(idx.get("cl1")?.rootId, "sj1");
  assert.equal(idx.has("cl2"), false, "a claim naming no retracted subject is untouched");
  assert.equal(gradeOf(records, "hk1"), "none-known");
  assert.equal(gradeOf(records, "hk2"), "reported");
});

test("a claim under a retracted hack is retracted by cascade and uncounted", () => {
  const records = chain(() => [rec("retraction", "rt1", { retracts: ["hk1"], reason: "provenance-error" })]);
  const idx = m.retractionIndex(records);
  assert.equal(idx.get("hk1")?.via, "direct");
  assert.equal(idx.get("cl1")?.via, "hack");
  assert.equal(idx.get("cl1")?.rootId, "hk1");
  assert.equal(gradeOf(records, "hk1"), "none-known");
});

test("the agent count drops a claim retracted by cascade", () => {
  const agent = (id, objectId) =>
    claim(id, objectId, {
      predicate: "ai-agent-unauthorized-action", claimantRole: "evaluator", evidenceType: "model-vendor-firstparty",
      agentAction: { context: "test-escape", harmedParty: "third-party", outcome: "completed", actionKinds: ["unauthorized-access"], deployerId: "sj3", evaluatorId: "sj2", disclosedIncidentCount: 2 },
    });
  const base = () => [rec("subject", "sj3"), agent("ag1", "hk1")];
  const count = (records) => {
    const retracted = new Set(m.retractionIndex(records).keys());
    const claims = m.ofKind(records, "claim").map((c) => ({ id: c.id, objectId: c.objectId, predicate: c.predicate, claimantRole: c.claimantRole, agentAction: c.agentAction }));
    return m.summariseAgentCount(claims, () => "reported", { retractedIds: retracted });
  };
  assert.equal(count(chain(base)).incidents, 2);
  // the deployer it names is retracted: the claim cascades out of the count
  const gone = chain(() => [...base(), rec("retraction", "rt1", { retracts: ["sj3"], reason: "other" })]);
  assert.equal(m.retractionIndex(gone).get("ag1")?.via, "subject");
  assert.equal(count(gone).incidents, 0);
  assert.equal(count(gone).claims, 0);
});

test("first retraction wins; a retraction of a retraction is ignored", () => {
  const records = chain(() => [
    rec("retraction", "rt1", { retracts: ["cl1"], reason: "duplicate", supersededBy: "cl2" }),
    rec("retraction", "rt2", { retracts: ["cl1"], reason: "other" }),
    rec("retraction", "rt3", { retracts: ["rt1"], reason: "other" }),
  ]);
  const idx = m.retractionIndex(records);
  assert.equal(idx.get("cl1")?.reason, "duplicate");
  assert.equal(idx.has("rt1"), false);
});

test("a retracted dispute is in the index and stays in the hack's slice, so it is shown, not hidden", () => {
  const records = chain(() => [
    rec("dispute", "dp1", { targetId: "cl1", partyId: "sj2" }),
    rec("retraction", "rt1", { retracts: ["dp1"], reason: "other" }),
    rec("retraction", "rt2", { retracts: ["sj1"], reason: "other" }),
  ]);
  const idx = m.retractionIndex(records);
  assert.equal(idx.get("dp1")?.via, "direct");
  const slice = m.sliceForHack(records, "hk1");
  assert.ok(slice.some((r) => r.id === "dp1"), "the dispute is still on the page");
  assert.ok(slice.some((r) => r.id === "rt1"), "its retraction travels with it");
  assert.ok(slice.some((r) => r.id === "rt2"), "a retraction of a subject a claim names travels with the hack");
  // and the slice alone gives the same answer as the whole chain for this hack
  const sliced = m.retractionIndex(slice);
  assert.equal(sliced.get("cl1")?.via, "subject");
  assert.equal(sliced.get("dp1")?.via, "direct");
});

test("ledger-build reads an http:// base from a local server", async () => {
  served.ledger = [
    { id: "ch1", kind: "charter", seq: 0 },
    { id: "hk1", kind: "hack", seq: 1 },
  ];
  served.ledgerCheckpoints = [{ id: "2026-12-01", seq: 1, firstSeq: 0, recordCount: 2 }];
  const l = await m.ledgerAtBuild();
  assert.deepEqual(l.records.map((r) => r.id), ["ch1", "hk1"]);
  assert.equal(l.checkpoints[0].id, "2026-12-01");
  assert.ok(hits.some((u) => u.startsWith("/v1/projects/demo-test/databases/(default)/documents/ledger?")), hits.join(" "));
  assert.ok(!hits.some((u) => u.includes("ledgerReveals")), "the build never reads reveals");
  server.close();
});
