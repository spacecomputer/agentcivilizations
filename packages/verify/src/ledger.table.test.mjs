// The verifier carries its own copy of the schema's closed-world field map
// (src/ledgerTable.ts, generated) so it has no run-time dependency on
// packages/schema. This test fails when the copy and the schema drift:
//   1. the generated table equals a fresh generation from the schema's dist;
//   2. for every path of every kind, the verifier's check and the schema's
//      check agree on a corpus of accepted and rejected values;
//   3. the fixture ledger passes the schema's own preimage check, so the
//      verifier's fixtures are schema-valid records.
// Needs packages/schema built (`npm run build` at the root does it).

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { specAccepts } from "../dist/index.js";
import { LEDGER_TABLE, INSTANT_RE_SOURCE, SUBJECT_NAME_RE_SOURCE, SUBJECT_NAME_RE_FLAGS } from "../dist/ledgerTable.js";
import { buildTable } from "../scripts/ledgerTableGen.mjs";
import { buildFixture } from "./__fixtures__/ledgerFixture.mjs";

const schemaDist = fileURLToPath(new URL("../../schema/dist", import.meta.url));
assert.ok(
  existsSync(`${schemaDist}/ledgerFields.js`),
  "packages/schema is not built; run `npm run build -w @agent-civilizations/schema` first (the drift check cannot be skipped)",
);
const schema = await import(pathToFileURL(`${schemaDist}/ledgerFields.js`).href);

// 1. the generated copy is current
const fresh = await buildTable(schemaDist);
assert.deepEqual(
  JSON.parse(JSON.stringify(LEDGER_TABLE)),
  fresh,
  "src/ledgerTable.ts is stale: run `node packages/verify/scripts/ledgerTableGen.mjs --write`",
);

// 2. behaviour agrees, value by value
const ULID = "01JY0000000000000000000001";
const corpus = [
  "", "x", "example-press", "Example-Press", "a".repeat(64), "A".repeat(64), `c1:${"a".repeat(64)}`, `c1:${"A".repeat(64)}`, "c1:xyz",
  "2026", "2026-05", "2026-05-31", "2026-02-30", "2026-13-01", "2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00Z", "2026-12-01T99:00:00.000Z",
  ULID, ...["ch", "hk", "cl", "sj", "dp", "rt", "wd", "xx"].map((p) => `${p}_${ULID}`), `hk_${ULID.toLowerCase()}`, `hk_${ULID.slice(1)}`,
  "C0001", "C001", "CVE-2026-0001", "CVE-2026-001", "cve-2026-0001", "AA23-158A", "ED 21-01", "GHSA-2222-cccc-xxxx", "GHSA-aaaa-bbbb-cccc",
  "Example Lab", "Example Model 1", "Café Example", "Café Example", "x".repeat(61), "-leading", "name\u0000",
  "https://t.me/x", "a/b", "x: y", "a  b", "a b ", " a", "Node.js", "C++", "GPT-4o", "Claude 3.5 Sonnet", "Cl\u0430ude", "G\u03a1T-4", "\u0418\u0432\u0430\u043d",
  "2026-12-01T10:00:00.5Z", "2026-12-01T10:00:00.50Z", "2026-12-01T10:00:00.0000Z",
  "ai-grade-v1", "c1", "multi", "unknown", "GB", "gb", "ZZ",
  0, 1, 2, -1, 1.5, 2 ** 53, null, true, false, {}, [], undefined,
];
let compared = 0;
for (const [kind, paths] of Object.entries(schema.LEDGER_FIELDS)) {
  assert.deepEqual(Object.keys(LEDGER_TABLE[kind]).sort(), Object.keys(paths).sort(), `paths of ${kind}`);
  for (const [path, sspec] of Object.entries(paths)) {
    const mine = LEDGER_TABLE[kind][path];
    const values = [...corpus, ...(sspec.values ?? []), ...(sspec.values ?? []).map((v) => (typeof v === "string" ? v.toUpperCase() : v))];
    for (const v of values) {
      const theirs = v === null ? sspec.nullable === true : sspec.check(v);
      assert.equal(specAccepts(mine, v), theirs, `${kind}${path} disagrees on ${JSON.stringify(v)}: verifier ${specAccepts(mine, v)}, schema ${theirs}`);
      compared++;
    }
  }
}
assert.ok(compared > 5000, `only ${compared} comparisons ran`);

// 2b. the regexes are the schema's, byte for byte (no hand copy)
const schemaLedger = await import(pathToFileURL(`${schemaDist}/ledger.js`).href);
assert.equal(INSTANT_RE_SOURCE, schemaLedger.INSTANT_RE.source, "the verifier's instant regex source is the schema's");
assert.equal(SUBJECT_NAME_RE_SOURCE, schemaLedger.SUBJECT_NAME_RE.source, "the verifier's subject-name regex source is the schema's");
assert.equal(SUBJECT_NAME_RE_FLAGS, schemaLedger.SUBJECT_NAME_RE.flags);
for (const bad of ["2026-12-01T10:00:00Z", "2026-12-01T10:00:00.5Z"]) assert.ok(!new RegExp(INSTANT_RE_SOURCE).test(bad), bad);
assert.ok(new RegExp(INSTANT_RE_SOURCE).test("2026-12-01T10:00:00.000Z"));
for (const bad of ["https://t.me/x", "a/b", "x: y"]) assert.ok(!new RegExp(SUBJECT_NAME_RE_SOURCE, SUBJECT_NAME_RE_FLAGS).test(bad), bad);

// 2c. the frozen-format snapshot (packages/schema): same paths, types and enum values
const frozen = JSON.parse(readFileSync(new URL("../../schema/src/__fixtures__/ledger/frozen-format.json", import.meta.url), "utf8"));
for (const kind of frozen.kinds) {
  assert.deepEqual(Object.keys(LEDGER_TABLE[kind]).sort(), Object.keys(frozen.fields[kind]).sort(), `frozen paths of ${kind}`);
  for (const [path, want] of Object.entries(frozen.fields[kind])) {
    const got = LEDGER_TABLE[kind][path];
    if (want.type === "enum") {
      assert.equal(got.t, "enum", `${kind}${path}`);
      assert.deepEqual(got.v, want.values, `frozen enum values of ${kind}${path}`);
    }
    assert.equal(!!got.nullable, !!want.nullable, `${kind}${path} nullable`);
    assert.equal(!!got.noReveal, !!want.noReveal, `${kind}${path} noReveal`);
  }
}
assert.ok(LEDGER_TABLE.retraction["/supersededBy"], "supersededBy is in the verifier's table");
assert.ok(LEDGER_TABLE.retraction["/reason"].v.includes("takedown"));

// 3. the verifier's fixtures are schema-valid
const fx = await buildFixture();
for (const rec of fx.records) {
  const problems = schema.checkPreimageTypes(rec.kind, rec);
  assert.deepEqual(problems, [], `${rec.id} fails the schema's preimage check`);
}

console.log(`ledger.table: table matches the schema (${compared} comparisons, ${fx.records.length} fixture records schema-valid)`);
