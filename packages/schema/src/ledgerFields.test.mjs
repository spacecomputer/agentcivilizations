// The closed-world path map: an unknown path fails.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  LEDGER_KINDS,
  LEDGER_FIELDS,
  FIELD_TYPES,
  LEDGER_BODY_SCHEMAS,
  SOURCEABLE_FIELDS,
  checkPreimageTypes,
  preimageLeaves,
  fieldSpec,
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const OK = resolve(here, "__fixtures__/ledger/ok");
const fixtures = readdirSync(OK).map((f) => JSON.parse(readFileSync(resolve(OK, f), "utf8")));
const rec = (k) => structuredClone(fixtures.find((f) => f.kind === k).record);

test("every path maps to one of the eight types", () => {
  for (const k of LEDGER_KINDS) {
    for (const [path, spec] of Object.entries(LEDGER_FIELDS[k])) {
      assert.ok(path.startsWith("/"), path);
      assert.ok(FIELD_TYPES.includes(spec.type), `${k} ${path} ${spec.type}`);
      assert.equal(typeof spec.check, "function");
    }
  }
  assert.deepEqual([...FIELD_TYPES], ["enum", "id", "date", "int", "hash", "commitment", "anchor", "subjectName"]);
});

test("every top-level key of every body schema is covered by the map", () => {
  for (const k of LEDGER_KINDS) {
    const shape = LEDGER_BODY_SCHEMAS[k]._def.schema.shape;
    for (const key of Object.keys(shape)) {
      const covered = Object.keys(LEDGER_FIELDS[k]).some((p) => p === `/${key}` || p.startsWith(`/${key}/`));
      assert.ok(covered, `${k}: /${key} has no field-map entry`);
    }
  }
});

test("every leaf of every ok fixture is typed and valid", () => {
  for (const f of fixtures) assert.deepEqual(checkPreimageTypes(f.kind, f.record), [], f.kind);
});

test("an unknown path fails, at any depth", () => {
  const h = rec("hack");
  h.extra = "x";
  assert.deepEqual(checkPreimageTypes("hack", h).map((p) => p.code), ["unknown-field"]);
  const h2 = rec("hack");
  h2.campaignAnchors.freeText = "a sentence";
  assert.deepEqual(checkPreimageTypes("hack", h2).map((p) => p.code), ["unknown-field"]);
  const h3 = rec("hack");
  h3.inclusionBasis[0].note = "hello";
  assert.deepEqual(checkPreimageTypes("hack", h3).map((p) => p.code), ["unknown-field"]);
  // A path that is real for another kind is unknown for this one.
  const c = rec("claim");
  c.sector = "finance";
  assert.deepEqual(checkPreimageTypes("claim", c).map((p) => p.code), ["unknown-field"]);
});

test("contentHash is not part of the preimage", () => {
  const h = { ...rec("hack"), contentHash: "a".repeat(64) };
  assert.ok(!preimageLeaves(h).some((l) => l.path === "/contentHash"));
  assert.deepEqual(checkPreimageTypes("hack", h), []);
});

test("null is allowed only at /prevHash", () => {
  assert.deepEqual(checkPreimageTypes("charter", rec("charter")), []);
  const h = rec("hack");
  h.sector = null;
  assert.deepEqual(checkPreimageTypes("hack", h).map((p) => p.code), ["untyped-string"]);
});

test("strings that are not their typed form are untyped-string; floats are float-number", () => {
  const h = rec("hack");
  h.country = "Britain";
  h.occurred = { from: "last spring" };
  h.campaignAnchors = { cve: ["CVE-1"] };
  const codes = checkPreimageTypes("hack", h).map((p) => `${p.code} ${p.path}`);
  assert.deepEqual(codes.sort(), ["untyped-string /campaignAnchors/cve/0", "untyped-string /country", "untyped-string /occurred/from"]);
  const f = rec("hack");
  f.seq = 2.5;
  assert.deepEqual(checkPreimageTypes("hack", f).map((p) => p.code), ["float-number"]);
  const n = rec("hack");
  n.seq = Number.NaN;
  assert.deepEqual(checkPreimageTypes("hack", n).map((p) => p.code), ["float-number"]);
  const big = rec("hack");
  big.seq = 2 ** 60;
  assert.deepEqual(checkPreimageTypes("hack", big).map((p) => p.code), ["untyped-string"], "an unsafe integer is not a typed int");
});

test("a malformed commitment is bad-commitment, not untyped-string", () => {
  const h = rec("hack");
  h.titleC = "title in the clear";
  assert.deepEqual(checkPreimageTypes("hack", h).map((p) => p.code), ["bad-commitment"]);
});

test("a subject name is the only clear-text string; handles and long text fail", () => {
  const s = rec("subject");
  for (const bad of ["@handle", "a@b.co", "x".repeat(61), "", "line\nbreak"]) {
    s.name = bad;
    assert.equal(checkPreimageTypes("subject", s).length, 1, JSON.stringify(bad));
  }
  s.name = "Fictional Model 2.1 (preview)";
  assert.deepEqual(checkPreimageTypes("subject", s), []);
});

test("provenance may only name a sourceable field of the kind", () => {
  const h = rec("hack");
  h.provenance[0].field = "/hackType";
  assert.deepEqual(checkPreimageTypes("hack", h).map((p) => p.path), ["/provenance/0/field"]);
  assert.ok(SOURCEABLE_FIELDS.hack.includes("/victimC"));
  assert.deepEqual(SOURCEABLE_FIELDS.subject, []);
  assert.ok(fieldSpec("hack", "/provenance/*/field").check("/victimC"));
  assert.ok(!fieldSpec("subject", "/provenance/*/field").check("/name"));
});

test("withdrawal commitments need no reveal in their own record", () => {
  assert.equal(fieldSpec("withdrawal", "/withdraws/*/c").noReveal, true);
  assert.equal(fieldSpec("hack", "/titleC").noReveal, undefined);
});
