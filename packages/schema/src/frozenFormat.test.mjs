// The frozen-format snapshot: every preimage path of every record kind, with
// its type and (for an enum) every allowed value, plus the id prefixes, the
// instant and subject-name regex sources and every closed enum. Once the
// ledger is minted, a change to any of this makes old records unreadable or
// new ones unverifiable by old verifiers, so an accidental edit must fail
// loudly here.
//
// Enums are APPEND-ONLY after the freeze, and a new value needs a verifier
// release (old verifiers reject unknown values). To change the snapshot on
// purpose, review the diff with the owner, then:
//   node packages/schema/src/frozenFormat.test.mjs --print > packages/schema/src/__fixtures__/ledger/frozen-format.json
//
// packages/verify has the matching test: its generated table must equal
// this same file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import * as S from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = resolve(here, "__fixtures__/ledger/frozen-format.json");

export function buildSnapshot() {
  const fields = {};
  for (const kind of [...S.LEDGER_KINDS].sort()) {
    fields[kind] = {};
    for (const path of Object.keys(S.LEDGER_FIELDS[kind]).sort()) {
      const spec = S.LEDGER_FIELDS[kind][path];
      fields[kind][path] = {
        type: spec.type,
        ...(spec.nullable && { nullable: true }),
        ...(spec.noReveal && { noReveal: true }),
        ...(spec.values && { values: [...spec.values] }),
      };
    }
  }
  return {
    schema: S.LEDGER_SCHEMA,
    kinds: [...S.LEDGER_KINDS],
    idPrefixes: S.ID_PREFIX,
    fields,
    regex: {
      instant: S.INSTANT_RE.source,
      subjectName: S.SUBJECT_NAME_RE.source,
      subjectNameFlags: S.SUBJECT_NAME_RE.flags,
    },
    enums: {
      hackTypes: [...S.HACK_TYPES],
      sectors: [...S.SECTORS],
      victimClasses: [...S.VICTIM_CLASSES],
      countries: [...S.COUNTRY_CODES],
      predicates: [...S.PREDICATES],
      claimScopes: [...S.CLAIM_SCOPES],
      claimantRoles: [...S.CLAIMANT_ROLES],
      autonomyLevels: [...S.AUTONOMY_LEVELS],
      hedges: [...S.HEDGES],
      evidenceTypes: [...S.EVIDENCE_TYPES],
      subjectKinds: [...S.SUBJECT_KINDS],
      withdrawalBases: [...S.WITHDRAWAL_BASES],
      retractionReasons: [...S.LEDGER_RETRACTION_REASONS],
      inclusionAxes: [...S.INCLUSION_AXES],
      basisKinds: [...S.BASIS_KINDS],
      basisUnits: [...S.BASIS_UNITS],
      provenanceUses: [...S.PROVENANCE_USES],
      commitmentFields: S.COMMITMENT_FIELDS,
      agentContexts: [...S.AGENT_CONTEXTS],
      harmedParties: [...S.HARMED_PARTIES],
      agentOutcomes: [...S.AGENT_OUTCOMES],
      agentActionKinds: [...S.AGENT_ACTION_KINDS],
    },
    supersedingReasons: [...S.SUPERSEDING_REASONS],
  };
}

if (process.argv.includes("--print")) {
  process.stdout.write(JSON.stringify(buildSnapshot(), null, 1) + "\n");
} else {
  test("the ledger-v1 format matches the frozen snapshot", () => {
    const want = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
    assert.deepEqual(buildSnapshot(), want);
  });

  test("the snapshot is sorted and the path list is non-trivial", () => {
    const want = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
    for (const k of want.kinds) {
      const paths = Object.keys(want.fields[k]);
      assert.deepEqual(paths, [...paths].sort(), k);
    }
    assert.ok(Object.keys(want.fields.hack).length > 20);
    assert.ok(want.fields.retraction["/supersededBy"], "supersededBy is in the format");
    assert.ok(want.enums.retractionReasons.includes("takedown"));
  });

  test("the frozen enums are append-only: the pre-freeze lists are prefixes of today's", () => {
    // Order matters for nothing in the hash, but a removed or renamed value breaks old records.
    const base = {
      retractionReasons: ["duplicate", "source-retracted", "misclassified", "hoax", "provenance-error"],
      withdrawalBases: ["legal", "privacy", "copyright", "editorial"],
      predicates: ["ai-assisted", "ai-agent-unauthorized-action", "ai-targeted"],
    };
    const now = buildSnapshot().enums;
    for (const [k, v] of Object.entries(base)) assert.deepEqual(now[k].slice(0, v.length), v, k);
  });
}
