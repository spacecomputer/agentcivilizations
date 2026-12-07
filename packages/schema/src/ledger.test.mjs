// Frozen ledger-v1 record kinds and bodies.
// Usage: node --test packages/schema/src/ledger.test.mjs (after `npm run build`)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  LEDGER_KINDS,
  ID_PREFIX,
  ID_RE,
  LEDGER_BODY_SCHEMAS,
  LEDGER_RETRACTION_REASONS,
  INSTANT_RE,
  COMMITMENT_RE,
  FuzzyDate,
  parseLedgerBody,
  parseLedgerRecord,
  RIGHTS_STATEMENT,
  LEDGER_RIGHTS_STATEMENT,
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const OK = resolve(here, "__fixtures__/ledger/ok");
const fixtures = readdirSync(OK).map((f) => JSON.parse(readFileSync(resolve(OK, f), "utf8")));
const byKind = (k) => structuredClone(fixtures.find((f) => f.kind === k).record);

test("the seven kinds and their id prefixes are frozen", () => {
  assert.deepEqual([...LEDGER_KINDS], ["charter", "hack", "claim", "subject", "dispute", "retraction", "withdrawal"]);
  assert.deepEqual(ID_PREFIX, { charter: "ch", hack: "hk", claim: "cl", subject: "sj", dispute: "dp", retraction: "rt", withdrawal: "wd" });
  for (const k of LEDGER_KINDS) assert.ok(LEDGER_BODY_SCHEMAS[k], `schema for ${k}`);
});

test("every ok fixture parses, as a body and as a stored record", () => {
  assert.equal(new Set(fixtures.map((f) => f.kind)).size, 7, "one ok fixture per kind");
  for (const f of fixtures) {
    const body = parseLedgerBody(f.record);
    assert.ok(body.success, `${f.kind}: ${body.success ? "" : JSON.stringify(body.error.issues)}`);
    const rec = parseLedgerRecord({ ...f.record, contentHash: "a".repeat(64) });
    assert.ok(rec.success, f.kind);
    assert.equal(parseLedgerRecord(f.record).success, false, "a record needs contentHash");
  }
});

test("ids must carry the prefix of their kind", () => {
  const c = byKind("claim");
  c.id = byKind("hack").id;
  assert.equal(parseLedgerBody(c).success, false);
  assert.ok(ID_RE.hack.test("hk_01JZZZZZZZZZZZZZZZZZZZZZZZ"));
  assert.ok(!ID_RE.hack.test("hk_01JZZZZZZZZZZZZZZZZZZZZZZI"), "I is not in the ULID alphabet");
});

test("bodies are strict: no extra key survives", () => {
  const h = byKind("hack");
  h.notes = "free text";
  assert.equal(parseLedgerBody(h).success, false);
  assert.equal(parseLedgerBody({ ...byKind("hack"), kind: "unknown" }).success, false);
});

test("charter uses the amended licence field names and pins the three rules", () => {
  const c = byKind("charter");
  for (const k of ["licenseLedgerSha256", "licenseLedgerVersion", "commitScheme", "gradeRule", "agentCountRule", "inclusionRule"]) {
    assert.ok(k in c, k);
  }
  const old = { ...c, licenseDataSha256: c.licenseLedgerSha256, licenseDataVersion: 1 };
  delete old.licenseLedgerSha256;
  delete old.licenseLedgerVersion;
  assert.equal(parseLedgerBody(old).success, false, "licenseData* names are not accepted");
  assert.equal(parseLedgerBody({ ...c, gradeRule: "ai-grade-v2" }).success, false);
});

test("only the charter is genesis", () => {
  assert.equal(parseLedgerBody({ ...byKind("charter"), seq: 1 }).success, false);
  assert.equal(parseLedgerBody({ ...byKind("charter"), prevHash: "a".repeat(64) }).success, false);
  assert.equal(parseLedgerBody({ ...byKind("hack"), seq: 0 }).success, false);
  assert.equal(parseLedgerBody({ ...byKind("hack"), prevHash: null }).success, false);
});

test("the ledger retraction reasons are the events reasons plus provenance-error and takedown", () => {
  const src = readFileSync(resolve(here, "../../../functions/src/retract.ts"), "utf8");
  const block = src.match(/RETRACTION_REASONS\s*=\s*\[([\s\S]*?)\]\s*as const/);
  assert.ok(block, "RETRACTION_REASONS found in functions/src/retract.ts");
  const eventsReasons = [...block[1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(eventsReasons.length >= 4);
  assert.deepEqual([...LEDGER_RETRACTION_REASONS], [...eventsReasons, "provenance-error", "takedown"]);
  const r = byKind("retraction");
  assert.ok(parseLedgerBody(r).success);
  assert.equal(parseLedgerBody({ ...r, reason: "because" }).success, false, "closed enum");
});

test("retraction: supersededBy is required to replace, single-target, and never the target itself", () => {
  const r = byKind("retraction");
  const ok = (x) => parseLedgerBody(x).success;
  assert.ok(ok(r), "provenance-error with supersededBy");
  const noSup = { ...r };
  delete noSup.supersededBy;
  assert.equal(ok(noSup), false, "provenance-error without supersededBy");
  assert.equal(ok({ ...noSup, reason: "duplicate" }), false, "duplicate without supersededBy");
  assert.ok(ok({ ...noSup, reason: "takedown" }), "takedown is accepted and needs no replacement");
  assert.ok(ok({ ...noSup, reason: "hoax" }));
  assert.ok(ok({ ...noSup, reason: "misclassified", supersededBy: r.supersededBy }), "optional for other reasons");
  assert.equal(ok({ ...r, retracts: [r.retracts[0], "cl_01JZZZZZZZZZZZZZZZZZZZZZ03"] }), false, "two targets");
  assert.ok(ok({ ...noSup, reason: "hoax", retracts: [r.retracts[0], "cl_01JZZZZZZZZZZZZZZZZZZZZZ03"] }), "two targets are fine without supersededBy");
  assert.equal(ok({ ...r, supersededBy: r.retracts[0] }), false, "supersededBy equal to the target");
  assert.equal(ok({ ...r, supersededBy: "not-an-id" }), false);
});

test("INSTANT_RE: exactly three fractional digits; string order is time order", () => {
  for (const bad of ["2026-12-07T12:00:00Z", "2026-12-07T12:00:00.5Z", "2026-12-07T12:00:00.50Z", "2026-12-07T12:00:00.0000Z", "2026-12-07T12:00:00.000+00:00", "2026-12-07 12:00:00.000Z"]) {
    assert.equal(INSTANT_RE.test(bad), false, bad);
  }
  assert.ok(INSTANT_RE.test("2026-12-07T12:00:00.000Z"));
  const h = byKind("hack");
  assert.equal(parseLedgerBody({ ...h, recordedAt: "2026-12-07T12:00:00Z" }).success, false);
  assert.equal(parseLedgerBody({ ...h, recordedAt: "2026-12-07T12:00:00.5Z" }).success, false);
  assert.ok(parseLedgerBody({ ...h, recordedAt: "2026-12-07T12:00:00.000Z" }).success);
  // The reason it is frozen this way: "Z" sorts after "." so the loose forms misorder.
  assert.ok("2026-12-07T12:00:00Z" > "2026-12-07T12:00:00.500Z");
  const a = "2026-12-07T12:00:00.000Z";
  const b = "2026-12-07T12:00:00.500Z";
  assert.ok(a < b && Date.parse(a) < Date.parse(b));
});

test("a subject name cannot be a URL, a handle or mix scripts in a token", () => {
  const s = byKind("subject");
  for (const name of ["https://t.me/x", "a/b", "x: y", "a  b", "a b ", " a"]) {
    assert.equal(parseLedgerBody({ ...s, name }).success, false, JSON.stringify(name));
  }
  for (const name of ["Node.js", "C++", "GPT-4o", "Claude 3.5 Sonnet"]) assert.ok(parseLedgerBody({ ...s, name }).success, name);
  assert.equal(parseLedgerBody({ ...s, name: "Cl\u0430ude" }).success, false, "Cyrillic a inside a Latin token");
  assert.equal(parseLedgerBody({ ...s, name: "G\u03a1T-4" }).success, false, "Greek rho inside a Latin token");
  assert.ok(parseLedgerBody({ ...s, name: "\u0418\u0432\u0430\u043d" }).success, "a wholly Cyrillic token is fine");
});

test("a claim needs agentAction exactly when the predicate is agent-initiated", () => {
  const c = byKind("claim");
  const noAction = { ...c };
  delete noAction.agentAction;
  assert.equal(parseLedgerBody(noAction).success, false);
  assert.equal(parseLedgerBody({ ...c, predicate: "ai-assisted" }).success, false, "agentAction on another predicate");
  assert.ok(parseLedgerBody({ ...noAction, predicate: "ai-assisted" }).success);
  assert.equal(parseLedgerBody({ ...c, predicate: "attributed-to-actor" }).success, false);
});

test("a subject is never a person, and its name is short", () => {
  const s = byKind("subject");
  assert.equal(parseLedgerBody({ ...s, isNaturalPerson: true }).success, false);
  assert.equal(parseLedgerBody({ ...s, name: "x".repeat(61) }).success, false);
  assert.ok(parseLedgerBody({ ...s, name: "x".repeat(60) }).success);
  assert.equal(parseLedgerBody({ ...s, name: "name@example.com" }).success, false);
});

test("withdrawal and dispute shapes", () => {
  const w = byKind("withdrawal");
  assert.equal(parseLedgerBody({ ...w, notes: "why" }).success, false, "no notes field");
  assert.equal(parseLedgerBody({ ...w, basis: "boredom" }).success, false);
  assert.equal(parseLedgerBody({ ...w, withdraws: [] }).success, false);
  assert.equal(parseLedgerBody({ ...w, withdraws: [{ ...w.withdraws[0], fieldPath: "/sector" }] }).success, false);
});

test("commitments are c1: plus 64 lower-case hex", () => {
  assert.ok(COMMITMENT_RE.test("c1:" + "0".repeat(64)));
  assert.ok(!COMMITMENT_RE.test("c1:" + "0".repeat(63)));
  assert.ok(!COMMITMENT_RE.test("c1:" + "A".repeat(64)));
  assert.ok(!COMMITMENT_RE.test("c2:" + "0".repeat(64)));
  assert.equal(COMMITMENT_RE.source, "^c1:[0-9a-f]{64}$");
});

test("FuzzyDate: precision and spans, never a reversed range", () => {
  for (const d of [{ from: "2026" }, { from: "2026-05" }, { from: "2026-05-17" }, { from: "2026-05", to: "2026-07" }]) {
    assert.ok(FuzzyDate.safeParse(d).success, JSON.stringify(d));
  }
  for (const d of [{ from: "2026-07", to: "2026-05" }, { from: "2026-13" }, { from: "2026-02-30" }, { from: "May 2026" }, { to: "2026" }, { from: "2026", extra: 1 }]) {
    assert.equal(FuzzyDate.safeParse(d).success, false, JSON.stringify(d));
  }
});

test("no float can pass a body schema", () => {
  const h = byKind("hack");
  h.inclusionBasis = [{ axis: "F", kind: "fine-usd", value: 1.5, unit: "USD", valuedAt: "2024-05-01", statedBy: "regulatory-filing", sourceId: "example-gov", sourceIndex: 0 }];
  assert.equal(parseLedgerBody(h).success, false);
});

test("RIGHTS_STATEMENT is byte-identical and LEDGER_RIGHTS_STATEMENT is the memo text", () => {
  assert.equal(
    RIGHTS_STATEMENT,
    "Register summaries and metadata are dedicated to the public domain under CC0 1.0. " +
      "Underlying sources retain their own rights. The code is MIT.",
  );
  assert.equal(
    LEDGER_RIGHTS_STATEMENT,
    "Register wording, identifiers, judgments and hashes: CC0 1.0. Fields listed in a record's provenance keep their source's licence. Quotations belong to their authors. Code: MIT. See LICENSE-LEDGER.",
  );
});
