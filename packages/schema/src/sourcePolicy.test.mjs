// The source policy table: structure, and the rule that an id's licence
// fields never change (a licence change at a source is a NEW id).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  SOURCE_POLICY,
  LicenceId,
  NON_SPDX_LICENCES,
  OPEN_LICENCES,
  permittedUses,
  isLinkOnly,
  hostMatches,
  getSourcePolicy,
  licenceFingerprint,
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const snapshot = JSON.parse(readFileSync(resolve(here, "__fixtures__/source-policy.snapshot.json"), "utf8"));
const row = (id) => getSourcePolicy(id);

test("ids are unique and every row is complete", () => {
  const ids = SOURCE_POLICY.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of SOURCE_POLICY) {
    assert.match(p.id, /^[a-z0-9][a-z0-9.-]*$/, p.id);
    assert.ok(p.licenceUrl.startsWith("https://"), `${p.id} licenceUrl`);
    assert.ok(p.checkedAt === null || /^\d{4}-\d{2}-\d{2}$/.test(p.checkedAt), `${p.id} checkedAt`);
    assert.match(p.since, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof p.titleAllowed, "boolean", `${p.id} titleAllowed`);
    assert.ok(p.attributionEmitted === undefined || p.attributionEmitted === false, `${p.id}: no attribution is emitted yet`);
    assert.ok(p.hosts.length > 0, `${p.id} hosts`);
    assert.ok(LicenceId.safeParse(p.licence).success);
  }
});

test("every row's allowed is a subset of permittedUses", () => {
  for (const p of SOURCE_POLICY) {
    const ok = permittedUses(p);
    for (const u of p.allowed) assert.ok(ok.has(u), `${p.id} allows ${u}`);
  }
});

test("no open-db-value row without a checkedAt", () => {
  for (const p of SOURCE_POLICY) {
    if (p.allowed.includes("open-db-value")) assert.notEqual(p.checkedAt, null, p.id);
  }
});

test("licence ids are SPDX where an SPDX id exists, and documented where not", () => {
  const spdx = new Set(["CC0-1.0", "CC-BY-4.0", "CC-BY-3.0", "OGL-UK-3.0", "MIT", "Apache-2.0", "BSD-2-Clause", "CC-BY-NC-4.0", "CC-BY-SA-4.0", "CC-BY-NC-SA-3.0"]);
  for (const id of LicenceId.options) {
    assert.ok(spdx.has(id) || NON_SPDX_LICENCES[id], `${id} is neither SPDX nor documented`);
  }
  assert.deepEqual(Object.keys(NON_SPDX_LICENCES).sort(), ["MITRE-ATTACK-ToU", "US-PD", "all-rights-reserved", "no-licence-found"]);
  assert.ok(!LicenceId.options.includes("public-domain"), "the vague id is replaced by US-PD");
});

test("rows the memo names are present with the memo's licences", () => {
  const want = {
    wikidata: "CC0-1.0",
    "us-gov": "US-PD",
    "uk-gov": "OGL-UK-3.0",
    "hibp-breaches": "CC-BY-4.0",
    "eurepoc-v1.2": "CC-BY-4.0",
    "eurepoc-live": "CC-BY-NC-4.0",
    "mitre-attack": "MITRE-ATTACK-ToU",
    "mstic-naming": "CC-BY-4.0",
    hackmageddon: "no-licence-found",
    comparitech: "all-rights-reserved",
    "wikipedia-lists": "CC-BY-SA-4.0",
    malpedia: "CC-BY-NC-SA-3.0",
    "defillama-hacks": "all-rights-reserved",
  };
  for (const [id, lic] of Object.entries(want)) assert.equal(row(id)?.licence, lic, id);
  assert.ok(row("misp-galaxy"));
});

test("DefiLlama is present, excluded, and allows nothing", () => {
  const d = row("defillama-hacks");
  assert.deepEqual(d.allowed, []);
  assert.equal(d.excluded, true);
  assert.equal(d.contractBarsRepublication, true);
  assert.equal(permittedUses(d).size, 0);
  assert.ok(d.termsClauses.some((c) => c.includes("14(4)") && c.includes("100,000")));
});

test("mitre-attack, mstic-naming and misp-galaxy are link-only until their terms are read", () => {
  for (const id of ["mitre-attack", "mstic-naming", "misp-galaxy"]) {
    const p = row(id);
    assert.equal(p.checkedAt, null, id);
    assert.deepEqual(p.allowed, ["link"], id);
    assert.ok(isLinkOnly(p));
  }
});

test("HIBP: per-value attribution, never-read fields, not yet emitted", () => {
  const h = row("hibp-breaches");
  assert.equal(h.attribution, "Have I Been Pwned (https://haveibeenpwned.com), CC BY 4.0");
  assert.equal(h.attributionDisplay, "per-value");
  assert.deepEqual(h.neverRead, ["Description", "Attribution"]);
  assert.ok(!h.attributionEmitted);
});

test("permittedUses: documents quote, open databases give values, contract bars leave a link", () => {
  assert.deepEqual([...permittedUses(row("us-gov"))].sort(), ["link", "own", "quote"]);
  assert.deepEqual([...permittedUses(row("wikidata"))].sort(), ["link", "open-db-value", "own"]);
  assert.deepEqual([...permittedUses(row("malpedia"))].sort(), ["link", "own"], "NC-SA database is not open");
  assert.ok(OPEN_LICENCES.has("US-PD") && !OPEN_LICENCES.has("CC-BY-NC-4.0"));
});

test("hostMatches: the host or a subdomain, nothing that merely ends the same", () => {
  assert.ok(hostMatches("www.justice.gov", ["justice.gov"]));
  assert.ok(hostMatches("JUSTICE.GOV", ["justice.gov"]));
  assert.ok(!hostMatches("notjustice.gov", ["justice.gov"]));
  assert.ok(!hostMatches("justice.gov.evil.example", ["justice.gov"]));
});

// ---- an id's licence fields never change --------------------------------

test("the table matches the committed licence snapshot (a licence change is a new id)", () => {
  for (const id of Object.keys(snapshot)) {
    const p = row(id);
    assert.ok(p, `${id} was removed: an id is never removed or reused`);
    assert.deepEqual(licenceFingerprint(p), snapshot[id], `${id}: licence fields changed; add a NEW id instead of editing this one`);
  }
  for (const p of SOURCE_POLICY) {
    assert.ok(snapshot[p.id], `${p.id} is new: add it to __fixtures__/source-policy.snapshot.json in the same commit`);
  }
});

test("the snapshot guard bites: editing any licence field changes the fingerprint", () => {
  const base = row("wikidata");
  for (const [field, value] of [
    ["licence", "CC-BY-4.0"],
    ["licenceUrl", "https://example.com/changed"],
    ["contractBarsRepublication", true],
    ["shape", "document"],
    ["attribution", "new line"],
    ["attributionDisplay", "notice"],
    ["excluded", true],
  ]) {
    const edited = { ...base, [field]: value };
    assert.notDeepEqual(licenceFingerprint(edited), snapshot.wikidata, field);
  }
  assert.deepEqual(licenceFingerprint({ ...base, notes: "reworded", checkedAt: "2027-01-01" }), snapshot.wikidata, "non-licence fields may change");
});
