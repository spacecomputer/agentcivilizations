// The closed-world map of ledger-v1 preimage paths.
//
// Every leaf of a ledger preimage (everything except `contentHash`) must
// have a path in this map, and its value must have the shape the map says.
// A path the map does not know is a violation: that is what keeps free
// text out of the hash. Adding a field to a record kind therefore means
// adding it here, in the same commit, or no record carrying it can be
// minted.
//
// Path syntax: "/a/b" for object keys; an array index is written "*", so
// the second CVE of a hack is "/campaignAnchors/cve/*".

import {
  LEDGER_KINDS,
  ID_RE,
  ANY_LEDGER_ID_RE,
  SOURCE_ID_RE,
  HASH_RE,
  COMMITMENT_RE,
  DAY_RE,
  INSTANT_RE,
  isFuzzyPart,
  ANCHOR_PATTERNS,
  HACK_TYPES,
  SECTORS,
  VICTIM_CLASSES,
  COUNTRY_CODES,
  PREDICATES,
  CLAIM_SCOPES,
  CLAIMANT_ROLES,
  AUTONOMY_LEVELS,
  HEDGES,
  EVIDENCE_TYPES,
  SUBJECT_KINDS,
  WITHDRAWAL_BASES,
  LEDGER_RETRACTION_REASONS,
  INCLUSION_AXES,
  BASIS_KINDS,
  BASIS_UNITS,
  LEDGER_SCHEMA,
  type LedgerKind,
} from "./ledgerPrimitives.js";
import { AGENT_CONTEXTS, HARMED_PARTIES, AGENT_OUTCOMES, AGENT_ACTION_KINDS } from "./agents.js";
import { SUBJECT_NAME_RE, hasMixedScriptToken, PROVENANCE_USES, COMMITMENT_FIELDS } from "./ledger.js";
import { LicenceId } from "./sourcePolicy.js";

export const FIELD_TYPES = [
  "enum",
  "id",
  "date",
  "int",
  "hash",
  "commitment",
  "anchor",
  "subjectName",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface FieldSpec {
  type: FieldType;
  /** Is this exact value acceptable at this path? */
  check: (v: unknown) => boolean;
  /** `null` is allowed (only /prevHash). */
  nullable?: boolean;
  /** A commitment that has no reveal in this record (withdrawal targets). */
  noReveal?: boolean;
  /** For enums, the closed list; for documentation and tests. */
  values?: readonly (string | boolean)[];
}

const str = (v: unknown): v is string => typeof v === "string";

const enumOf = (values: readonly (string | boolean)[]): FieldSpec => ({
  type: "enum",
  values,
  check: (v) => (typeof v === "string" || typeof v === "boolean") && values.includes(v),
});
const idMatching = (re: RegExp): FieldSpec => ({ type: "id", check: (v) => str(v) && re.test(v) });
const intSpec = (min = 0): FieldSpec => ({
  type: "int",
  check: (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min,
});
const hash: FieldSpec = { type: "hash", check: (v) => str(v) && HASH_RE.test(v) };
const commitment: FieldSpec = { type: "commitment", check: (v) => str(v) && COMMITMENT_RE.test(v) };
const anchor = (re: RegExp): FieldSpec => ({ type: "anchor", check: (v) => str(v) && re.test(v) });
const day: FieldSpec = { type: "date", check: (v) => str(v) && DAY_RE.test(v) && isFuzzyPart(v) };
const instant: FieldSpec = {
  type: "date",
  check: (v) => str(v) && INSTANT_RE.test(v) && !Number.isNaN(Date.parse(v)),
};
const fuzzy: FieldSpec = { type: "date", check: (v) => str(v) && isFuzzyPart(v) };
const subjectName: FieldSpec = {
  type: "subjectName",
  check: (v) => str(v) && SUBJECT_NAME_RE.test(v) && v === v.normalize("NFC") && !hasMixedScriptToken(v),
};

/**
 * Top-level fields whose content comes from outside the register. Each
 * must be listed in `provenance` or declared `own` in the mint request
 * (violation missing-origin otherwise).
 */
export const SOURCEABLE_FIELDS: Record<LedgerKind, readonly string[]> = {
  charter: [],
  hack: [
    "/occurred",
    "/firstDisclosedAt",
    "/sector",
    "/country",
    "/victimClass",
    "/campaignAnchors",
    "/inclusionBasis",
    "/titleC",
    "/summaryC",
    "/victimC",
  ],
  claim: ["/statedAt", "/verbatimC"],
  subject: [],
  dispute: ["/statementC"],
  retraction: [],
  withdrawal: [],
};

function envelopeFields(kind: LedgerKind): Record<string, FieldSpec> {
  return {
    "/schema": enumOf([LEDGER_SCHEMA]),
    "/id": idMatching(ID_RE[kind]),
    "/kind": enumOf([kind]),
    "/recordedAt": instant,
    "/seq": intSpec(0),
    "/prevHash": { ...hash, nullable: true },
    "/provenance/*/field": enumOf(SOURCEABLE_FIELDS[kind]),
    "/provenance/*/sourceId": idMatching(SOURCE_ID_RE),
    "/provenance/*/use": enumOf(PROVENANCE_USES),
    "/provenance/*/licence": enumOf(LicenceId.options),
    "/refs/*/eventId": idMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
    "/refs/*/eventContentHash": hash,
  };
}

const FIELDS_BY_KIND: Record<LedgerKind, Record<string, FieldSpec>> = {
  charter: {
    "/licenseLedgerSha256": hash,
    "/licenseLedgerVersion": { type: "int", check: (v) => v === 1 },
    "/commitScheme": enumOf(["c1"]),
    "/gradeRule": enumOf(["ai-grade-v1"]),
    "/agentCountRule": enumOf(["agent-count-v1"]),
    "/inclusionRule": enumOf(["ledger-inclusion-v1"]),
  },
  hack: {
    "/hackType": enumOf(HACK_TYPES),
    "/occurred/from": fuzzy,
    "/occurred/to": fuzzy,
    "/firstDisclosedAt/from": fuzzy,
    "/firstDisclosedAt/to": fuzzy,
    "/sector": enumOf(SECTORS),
    "/country": enumOf(COUNTRY_CODES),
    "/victimClass": enumOf(VICTIM_CLASSES),
    "/partOf": idMatching(ID_RE.hack),
    "/campaignAnchors/attackCampaign": anchor(ANCHOR_PATTERNS.attackCampaign),
    "/campaignAnchors/cve/*": anchor(ANCHOR_PATTERNS.cve),
    "/campaignAnchors/cisaAdvisory": anchor(ANCHOR_PATTERNS.cisaAdvisory),
    "/campaignAnchors/ghsa": anchor(ANCHOR_PATTERNS.ghsa),
    "/inclusionBasis/*/axis": enumOf(INCLUSION_AXES),
    "/inclusionBasis/*/kind": enumOf(BASIS_KINDS),
    "/inclusionBasis/*/value": intSpec(0),
    "/inclusionBasis/*/unit": enumOf(BASIS_UNITS),
    "/inclusionBasis/*/valuedAt": day,
    "/inclusionBasis/*/statedBy": enumOf(EVIDENCE_TYPES),
    "/inclusionBasis/*/sourceId": idMatching(SOURCE_ID_RE),
    "/inclusionBasis/*/sourceIndex": intSpec(0),
    "/titleC": commitment,
    "/summaryC": commitment,
    "/victimC": commitment,
    "/sourcesC": commitment,
  },
  claim: {
    "/objectId": idMatching(ID_RE.hack),
    "/subjectIds/*": idMatching(ID_RE.subject),
    "/predicate": enumOf(PREDICATES),
    "/scope": enumOf(CLAIM_SCOPES),
    "/claimantId": idMatching(ID_RE.subject),
    "/claimantRole": enumOf(CLAIMANT_ROLES),
    "/statedAt": day,
    "/autonomy": enumOf(AUTONOMY_LEVELS),
    "/hedges/*": enumOf(HEDGES),
    "/evidenceType": enumOf(EVIDENCE_TYPES),
    "/agentAction/context": enumOf(AGENT_CONTEXTS),
    "/agentAction/harmedParty": enumOf(HARMED_PARTIES),
    "/agentAction/outcome": enumOf(AGENT_OUTCOMES),
    "/agentAction/actionKinds/*": enumOf(AGENT_ACTION_KINDS),
    "/agentAction/deployerId": idMatching(ID_RE.subject),
    "/agentAction/evaluatorId": idMatching(ID_RE.subject),
    "/agentAction/disclosedIncidentCount": intSpec(1),
    "/verbatimC": commitment,
    "/sourcesC": commitment,
  },
  subject: {
    "/name": subjectName,
    "/isNaturalPerson": enumOf([false]),
    "/subjectKind": enumOf(SUBJECT_KINDS),
  },
  dispute: {
    "/targetId": idMatching(ANY_LEDGER_ID_RE),
    "/partyId": idMatching(ID_RE.subject),
    "/statementC": commitment,
    "/sourcesC": commitment,
  },
  retraction: {
    "/retracts/*": idMatching(ANY_LEDGER_ID_RE),
    "/reason": enumOf(LEDGER_RETRACTION_REASONS),
    "/supersededBy": idMatching(ANY_LEDGER_ID_RE),
  },
  withdrawal: {
    "/withdraws/*/recordId": idMatching(ANY_LEDGER_ID_RE),
    "/withdraws/*/fieldPath": enumOf([...new Set(Object.values(COMMITMENT_FIELDS).flat())]),
    "/withdraws/*/c": { ...commitment, noReveal: true },
    "/basis": enumOf(WITHDRAWAL_BASES),
  },
};

export const LEDGER_FIELDS: Record<LedgerKind, Record<string, FieldSpec>> = Object.fromEntries(
  LEDGER_KINDS.map((k) => [k, { ...envelopeFields(k), ...FIELDS_BY_KIND[k] }]),
) as Record<LedgerKind, Record<string, FieldSpec>>;

export function fieldSpec(kind: LedgerKind, path: string): FieldSpec | undefined {
  const t = LEDGER_FIELDS[kind];
  return t && Object.prototype.hasOwnProperty.call(t, path) ? t[path] : undefined;
}

// ---- walking a preimage -------------------------------------------------

export interface Leaf {
  /** Path with array indexes written "*". */
  path: string;
  /** The concrete path, with real indexes, for messages. */
  at: string;
  value: unknown;
}

/** Every leaf of a record, except `contentHash` at the top level. */
export function preimageLeaves(record: Record<string, unknown>): Leaf[] {
  const out: Leaf[] = [];
  const walk = (v: unknown, path: string, at: string): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}/*`, `${at}/${i}`));
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (x === undefined) continue;
        walk(x, `${path}/${k}`, `${at}/${k}`);
      }
    } else {
      out.push({ path, at, value: v });
    }
  };
  for (const [k, x] of Object.entries(record)) {
    if (k === "contentHash" || x === undefined) continue;
    walk(x, `/${k}`, `/${k}`);
  }
  return out;
}

export type FieldProblemCode = "unknown-field" | "untyped-string" | "bad-commitment" | "float-number";
export interface FieldProblem {
  code: FieldProblemCode;
  path: string;
  detail: string;
}

/** Check every leaf of a preimage against the closed-world map. */
export function checkPreimageTypes(kind: LedgerKind, record: Record<string, unknown>): FieldProblem[] {
  const problems: FieldProblem[] = [];
  for (const leaf of preimageLeaves(record)) {
    const spec = fieldSpec(kind, leaf.path);
    const v = leaf.value;
    if (typeof v === "number" && !Number.isInteger(v)) {
      problems.push({ code: "float-number", path: leaf.at, detail: "only integers may be hashed" });
      continue;
    }
    if (!spec) {
      problems.push({ code: "unknown-field", path: leaf.at, detail: `no such path in ${kind}: ${leaf.path}` });
      continue;
    }
    if (v === null && spec.nullable) continue;
    if (spec.check(v)) continue;
    if (spec.type === "commitment") {
      problems.push({ code: "bad-commitment", path: leaf.at, detail: "not a c1:<64 hex> commitment" });
    } else {
      problems.push({
        code: "untyped-string",
        path: leaf.at,
        detail: `not a valid ${spec.type}${typeof v === "string" ? "" : " (wrong JS type)"}`,
      });
    }
  }
  return problems;
}
