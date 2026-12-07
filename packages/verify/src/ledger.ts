// The hack-ledger: record hashing, chain verification, daily checkpoints,
// inclusion proofs and reveal checking.
//
// This is a SEPARATE stream from the `events` register. It never reads or
// writes `roots` or `events`, and nothing here changes how events are
// hashed or sealed. A ledger record is fully immutable: its preimage is
// every field except `contentHash`, so there is no MUTABLE_FIELDS list.
//
// Every string in a ledger preimage is a typed value (an enum, an id, an
// ISO date, a hash, a `c1:` commitment or a campaign anchor). The
// verifier enforces that CLOSED-WORLD: every leaf of a record must sit at
// a path the embedded table (ledgerTable.ts, a generated copy of the
// schema's field map) lists for the record's kind, with the shape the
// table gives. An unknown key, a case variant, or a sentence where a
// typed value belongs fails. It also checks commitment shape, no floats,
// id prefixes, references that point backwards, and the per-kind required
// fields.

import { canonicalize } from "./index.js";
import { COMMITMENT_RE, verifyReveal, type Reveal } from "./commit.js";
import { sha256Hex } from "./util.js";
import { computeMerkleRoot } from "./index.js";
import {
  LEDGER_TABLE,
  INSTANT_RE_SOURCE,
  SUBJECT_NAME_RE_SOURCE,
  SUBJECT_NAME_RE_FLAGS,
  type FieldSpec,
} from "./ledgerTable.js";
import { effectiveRetractions, effectiveRetractionsSummary } from "./ledgerEffects.js";

export const LEDGER_SCHEMA = "ledger-v1";

export const LEDGER_KINDS = [
  "charter",
  "hack",
  "claim",
  "subject",
  "dispute",
  "retraction",
  "withdrawal",
] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const LEDGER_ID_PREFIX: Record<LedgerKind, string> = {
  charter: "ch",
  hack: "hk",
  claim: "cl",
  subject: "sj",
  dispute: "dp",
  retraction: "rt",
  withdrawal: "wd",
};

// prefix + "_" + a 26-character ULID (Crockford base32, no I L O U).
export const LEDGER_ID_RE = /^(ch|hk|cl|sj|dp|rt|wd)_[0-9A-HJKMNP-TV-Z]{26}$/;

export interface LedgerRecord {
  schema: string;
  id: string;
  kind: LedgerKind;
  recordedAt: string;
  seq: number;
  prevHash: string | null;
  contentHash: string;
  provenance: unknown[];
  refs: unknown[];
  [k: string]: unknown;
}

/** A daily seal: the chain head of a completed UTC day. */
export interface LedgerCheckpoint {
  /** The UTC day, YYYY-MM-DD. */
  id: string;
  /** Seq of the day's last record. */
  seq: number;
  firstSeq: number;
  recordCount: number;
  /** contentHash of the record at `seq`. */
  headHash: string;
  /** The previous checkpoint's headHash, or null for the first. */
  prevCheckpointHash: string | null;
  computedAt: string;
  /**
   * Optional. When present it must equal the RFC 6962 root (the same
   * merkle-v2 code the events register uses) over the day's contentHashes.
   */
  merkleRoot?: string;
  [k: string]: unknown;
}

/** `ledgerHead/main`. */
export interface LedgerHead {
  seq: number;
  headHash: string;
  recordedAt?: string;
  [k: string]: unknown;
}

export interface LedgerBundle {
  records: LedgerRecord[];
  checkpoints: LedgerCheckpoint[];
  head?: LedgerHead | null;
  reveals?: Reveal[];
}

type R = Record<string, unknown>;

// ------------------------------------------------------------ hashing

/** The deepest nesting a ledger record may have. Real records are about four deep. */
export const MAX_LEDGER_DEPTH = 32;

/** Thrown (not crashed on) when a record nests deeper than MAX_LEDGER_DEPTH. */
export class LedgerDepthError extends Error {
  constructor(path: string) {
    super(`ledger preimage nests deeper than ${MAX_LEDGER_DEPTH} levels at ${path.slice(0, 80) || "/"}`);
    this.name = "LedgerDepthError";
  }
}

function assertNoFloats(v: unknown, path: string, depth = 0): void {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) {
      throw new Error(`ledger preimage has a non-integer number at ${path || "/"}`);
    }
    return;
  }
  if (v === null || typeof v !== "object") return;
  if (depth >= MAX_LEDGER_DEPTH) throw new LedgerDepthError(path);
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      if (x === undefined) throw new Error(`ledger preimage has an undefined array element at ${path}/${i}`);
      assertNoFloats(x, `${path}/${i}`, depth + 1);
    });
    return;
  }
  for (const [k, x] of Object.entries(v as R)) assertNoFloats(x, `${path}/${k}`, depth + 1);
}

/** Everything in the record except `contentHash`. Nothing else is mutable. */
export function ledgerHashPreimage(record: Partial<LedgerRecord>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record };
  delete out.contentHash;
  return out;
}

/** Throws unless the record is `ledger-v1` and holds no float. */
export async function computeLedgerHash(record: Partial<LedgerRecord>): Promise<string> {
  if (record.schema !== LEDGER_SCHEMA) {
    throw new Error(`not a ${LEDGER_SCHEMA} record (schema: ${String(record.schema)})`);
  }
  const pre = ledgerHashPreimage(record);
  assertNoFloats(pre, "");
  return sha256Hex(canonicalize(pre));
}
export const ledgerContentHash = computeLedgerHash;

// -------------------------------------------------- failures and result

export type LedgerFailureCode =
  | "shape"
  | "schema"
  | "kind"
  | "id"
  | "duplicate-id"
  | "seq"
  | "prevHash"
  | "contentHash"
  | "genesis"
  | "recordedAt"
  | "float"
  | "depth"
  | "empty"
  | "free-text"
  | "commitment"
  | "reference"
  | "kind-constraint"
  | "head"
  | "checkpoint-id"
  | "checkpoint-day"
  | "checkpoint-head"
  | "checkpoint-range"
  | "checkpoint-count"
  | "checkpoint-link"
  | "checkpoint-time"
  | "checkpoint-merkle";

export interface LedgerFailure {
  code: LedgerFailureCode;
  recordId?: string;
  seq?: number;
  day?: string;
  detail: string;
}

export interface LedgerVerifyResult {
  ok: boolean;
  /** Records with no failure attributed to them. */
  verified: number;
  /** One-line facts about the chain, e.g. "effective retractions: 1 direct, 2 by cascade, 0 ignored". */
  summary: string[];
  total: number;
  checkpointsChecked: number;
  failures: LedgerFailure[];
  warnings: string[];
  /**
   * What a passing result does NOT establish. Always present: a pass is
   * not a statement about the unsealed tail, and OpenTimestamps proofs on
   * checkpoints are not validated here.
   */
  limits: string[];
}

export interface VerifyLedgerOptions {
  checkpoints?: LedgerCheckpoint[];
  head?: LedgerHead | null;
  /**
   * Used to refuse a checkpoint for today or a later day, and to flag any
   * record or checkpoint timestamped after it (a 5-minute clock skew is
   * tolerated with a warning; beyond that it is a failure).
   */
  now?: Date | string;
}

// --------------------------------------------------------------- shapes

const ISO_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FUZZY_RE = /^\d{4}(-\d{2}(-\d{2})?)?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Clock skew tolerated between the register and the verifier. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

function isObj(v: unknown): v is R {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isValidDay(s: unknown): s is string {
  if (typeof s !== "string" || !DAY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/** A real calendar instant in the exact form the register writes: new Date(x).toISOString() === x. */
function isStrictInstant(s: unknown): s is string {
  if (typeof s !== "string" || !ISO_MS_RE.test(s)) return false;
  const t = Date.parse(s);
  return !Number.isNaN(t) && new Date(t).toISOString() === s;
}
function dayOf(recordedAt: string): string {
  return recordedAt.slice(0, 10);
}
function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// ------------------------------------------------------ JSON pointers

/** Resolve an RFC 6901 pointer such as "/victimC" or "/sourcesC/0". */
export function getAtPointer(obj: unknown, ptr: string): unknown {
  if (ptr === "") return obj;
  if (!ptr.startsWith("/")) return undefined;
  let cur: unknown = obj;
  for (const raw of ptr.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = (cur as R)[key];
  }
  return cur;
}
const escapePtr = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

// ------------------------------------------------ per-record validation

type Fail = (code: LedgerFailureCode, detail: string) => void;

// ---- the closed-world field table

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const DAY_STRICT_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FUZZY_PART_RE = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;
// Built from the sources the schema's generated table carries, never a hand
// copy: ledger.table.test.mjs fails if these drift from packages/schema.
// An instant has exactly three fractional digits, so string order is time order.
const INSTANT_RE = new RegExp(INSTANT_RE_SOURCE);
const SUBJECT_NAME_RE = new RegExp(SUBJECT_NAME_RE_SOURCE, SUBJECT_NAME_RE_FLAGS);
/** A homoglyph name: one token that mixes Latin letters with Cyrillic or Greek. */
function hasMixedScriptToken(name: string): boolean {
  return name.split(/\s+/u).some((t) => /\p{Script=Latin}/u.test(t) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(t));
}
const ID_BY_KIND: Record<string, RegExp> = Object.fromEntries(
  Object.entries(LEDGER_ID_PREFIX).map(([k, p]) => [p, new RegExp(`^${p}_[0-9A-HJKMNP-TV-Z]{26}$`)]),
);
const ANCHOR_RE: Record<string, RegExp> = {
  attackCampaign: /^C\d{4}$/,
  cve: /^CVE-\d{4}-\d{4,}$/,
  cisaAdvisory: /^(AA|ED|IR)\d{2}-\d{3}[A-Z]?$|^ED \d{2}-\d{2}$/,
  ghsa: /^GHSA(-[2-9cfghjmpqrvwx]{4}){3}$/,
};

function isRealDay(s: string): boolean {
  if (!DAY_STRICT_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function isFuzzyPart(s: string): boolean {
  return FUZZY_PART_RE.test(s) && (s.length !== 10 || isRealDay(s));
}

/** Is `v` acceptable for this spec? Pure; mirrors packages/schema ledgerFields. */
export function specAccepts(spec: FieldSpec, v: unknown): boolean {
  if (v === null) return spec.nullable === true;
  switch (spec.t) {
    case "enum":
      return (typeof v === "string" || typeof v === "boolean") && spec.v.includes(v);
    case "id": {
      if (typeof v !== "string") return false;
      if (spec.k === "any") return LEDGER_ID_RE.test(v);
      if (spec.k === "source") return SOURCE_ID_RE.test(v);
      if (spec.k === "ulid") return ULID_RE.test(v);
      return ID_BY_KIND[spec.k]?.test(v) ?? false;
    }
    case "anchor":
      return typeof v === "string" && (ANCHOR_RE[spec.k]?.test(v) ?? false);
    case "int":
      return typeof v === "number" && Number.isSafeInteger(v) && v >= spec.min;
    case "intEq":
      return v === spec.v;
    case "hash":
      return typeof v === "string" && HEX64.test(v);
    case "commitment":
      return typeof v === "string" && COMMITMENT_RE.test(v);
    case "day":
      return typeof v === "string" && isRealDay(v);
    case "instant":
      return typeof v === "string" && INSTANT_RE.test(v) && !Number.isNaN(Date.parse(v));
    case "fuzzy":
      return typeof v === "string" && isFuzzyPart(v);
    case "subjectName":
      return typeof v === "string" && SUBJECT_NAME_RE.test(v) && v === v.normalize("NFC") && !hasMixedScriptToken(v);
  }
}

/**
 * Walk every leaf of a record (all but the top-level `contentHash`) and
 * demand a typed place for it in the closed table. Fails closed on depth.
 */
function scanClear(rec: R, kind: LedgerKind, fail: Fail): void {
  const table = LEDGER_TABLE[kind];
  const has = (p: string) => Object.prototype.hasOwnProperty.call(table, p);
  const walk = (v: unknown, path: string, at: string, depth: number): void => {
    if (v === undefined) return;
    if (v !== null && typeof v === "object") {
      if (depth >= MAX_LEDGER_DEPTH) {
        fail("depth", `nesting deeper than ${MAX_LEDGER_DEPTH} levels at ${at.slice(0, 80)}`);
        return;
      }
      if (Array.isArray(v)) {
        v.forEach((x, i) => walk(x, `${path}/*`, `${at}/${i}`, depth + 1));
        return;
      }
      for (const [k, x] of Object.entries(v as R)) {
        if (k === "*" || k.includes("/")) {
          fail("free-text", `${at}/${k.slice(0, 40)} is not a permitted key`);
          continue;
        }
        walk(x, `${path}/${k}`, `${at}/${k}`, depth + 1);
      }
      return;
    }
    if (typeof v === "number" && !Number.isInteger(v)) {
      fail("float", `${at} is not an integer`);
      return;
    }
    if (!has(path)) {
      const hint = typeof v === "string" && v.length > 40 ? ` (a string of ${v.length} characters)` : "";
      fail("free-text", `${at.slice(0, 120)} is not a field of a ${kind} record${hint}; free text belongs in a commitment`);
      return;
    }
    const spec = table[path];
    if (specAccepts(spec, v)) return;
    if (typeof v === "string" && v.length > 200) {
      fail("free-text", `${at} is a string of ${v.length} characters where a short typed value belongs`);
    } else if (spec.t === "commitment") fail("commitment", `${at} must be a c1:<64 hex> commitment`);
    else fail("kind-constraint", `${at} is not a valid ${spec.t}${spec.t === "enum" ? " value" : ""}`);
  };
  for (const [k, x] of Object.entries(rec)) {
    if (k === "contentHash" || x === undefined) continue;
    if (k === "*" || k.includes("/")) {
      fail("free-text", `/${k.slice(0, 40)} is not a permitted key`);
      continue;
    }
    walk(x, `/${k}`, `/${k}`, 1);
  }
}

// Presence checks only: the table above is what checks values.
function reqCommit(rec: R, key: string, fail: Fail): void {
  const v = rec[key];
  if (typeof v !== "string" || !COMMITMENT_RE.test(v)) {
    fail("kind-constraint", `${key} must be a c1: commitment`);
  }
}
function reqPresent(rec: R, key: string, fail: Fail): void {
  if (rec[key] === undefined) fail("kind-constraint", `${key} is required`);
}
function reqFuzzy(rec: R, key: string, fail: Fail): void {
  const v = rec[key];
  if (!isObj(v) || typeof v.from !== "string" || !isFuzzyPart(v.from) ||
      (v.to !== undefined && (typeof v.to !== "string" || !isFuzzyPart(v.to) || fuzzyFloor(v.to) < fuzzyFloor(v.from)))) {
    fail("kind-constraint", `${key} must be a FuzzyDate {from, to?}`);
  }
}
function fuzzyFloor(s: string): string {
  return s.length === 4 ? `${s}-01-01` : s.length === 7 ? `${s}-01` : s;
}

function checkKind(rec: R, kind: LedgerKind, earlier: Map<string, R>, fail: Fail): void {
  const refKind = (key: string, id: unknown, want: LedgerKind | null) => {
    const target = typeof id === "string" ? earlier.get(id) : undefined;
    if (!target) fail("reference", `${key} ${String(id)} is not an earlier record`);
    else if (want && target.kind !== want) fail("reference", `${key} ${String(id)} is not a ${want}`);
  };
  switch (kind) {
    case "charter": {
      for (const k of ["licenseLedgerSha256", "licenseLedgerVersion", "commitScheme", "gradeRule", "agentCountRule", "inclusionRule"]) {
        reqPresent(rec, k, fail);
      }
      break;
    }
    case "hack": {
      for (const k of ["hackType", "victimClass", "sector", "country"]) reqPresent(rec, k, fail);
      reqFuzzy(rec, "occurred", fail);
      reqFuzzy(rec, "firstDisclosedAt", fail);
      for (const k of ["titleC", "summaryC", "victimC", "sourcesC"]) reqCommit(rec, k, fail);
      if (rec.partOf !== undefined) refKind("partOf", rec.partOf, "hack");
      if (rec.campaignAnchors !== undefined && !isObj(rec.campaignAnchors)) {
        fail("kind-constraint", "campaignAnchors must be an object");
      }
      if (!Array.isArray(rec.inclusionBasis)) fail("kind-constraint", "inclusionBasis must be an array");
      break;
    }
    case "claim": {
      refKind("objectId", rec.objectId, "hack");
      if (!Array.isArray(rec.subjectIds) || rec.subjectIds.length === 0) {
        fail("kind-constraint", "subjectIds must be a non-empty array");
      } else rec.subjectIds.forEach((s) => refKind("subjectIds[]", s, "subject"));
      refKind("claimantId", rec.claimantId, "subject");
      for (const k of ["predicate", "scope", "claimantRole", "statedAt", "autonomy", "evidenceType"]) reqPresent(rec, k, fail);
      if (!Array.isArray(rec.hedges)) fail("kind-constraint", "hedges must be an array of enum values");
      reqCommit(rec, "verbatimC", fail);
      reqCommit(rec, "sourcesC", fail);
      if (rec.predicate === "ai-agent-unauthorized-action" && !isObj(rec.agentAction)) {
        fail("kind-constraint", "an ai-agent-unauthorized-action claim requires agentAction");
      }
      break;
    }
    case "subject": {
      for (const k of ["name", "isNaturalPerson", "subjectKind"]) reqPresent(rec, k, fail);
      break;
    }
    case "dispute": {
      refKind("targetId", rec.targetId, null);
      refKind("partyId", rec.partyId, "subject");
      reqCommit(rec, "statementC", fail);
      reqCommit(rec, "sourcesC", fail);
      break;
    }
    case "retraction": {
      // The schema's shape: 1 to 10 distinct ids, each an earlier record, none the charter.
      const list = rec.retracts;
      if (!Array.isArray(list) || list.length < 1 || list.length > 10) {
        fail("kind-constraint", "retracts must be an array of 1 to 10 record ids");
        break;
      }
      if (new Set(list).size !== list.length) fail("kind-constraint", "retracts must not repeat an id");
      for (const id of list) {
        refKind("retracts[]", id, null);
        if (typeof id === "string" && earlier.get(id)?.kind === "charter") {
          fail("reference", "the charter cannot be retracted");
        }
      }
      reqPresent(rec, "reason", fail);
      // supersededBy: an earlier record of the same kind as the one target,
      // never itself a target. Required for a replacing reason.
      const sup = rec.supersededBy;
      if (sup === undefined) {
        if (rec.reason === "duplicate" || rec.reason === "provenance-error") {
          fail("kind-constraint", `reason ${String(rec.reason)} requires supersededBy`);
        }
      } else if (typeof sup !== "string") {
        fail("kind-constraint", "supersededBy must be a record id");
      } else {
        if (list.length !== 1) fail("kind-constraint", "supersededBy needs exactly one target in retracts");
        if (list.includes(sup)) fail("kind-constraint", "a record cannot supersede itself");
        refKind("supersededBy", sup, null);
        const replaced = typeof list[0] === "string" ? earlier.get(list[0])?.kind : undefined;
        const by = earlier.get(sup)?.kind;
        if (list.length === 1 && replaced && by && replaced !== by) {
          fail("reference", `supersededBy ${sup} is a ${String(by)}, not a ${String(replaced)}`);
        }
      }
      break;
    }
    case "withdrawal": {
      reqPresent(rec, "basis", fail);
      if (!Array.isArray(rec.withdraws) || rec.withdraws.length === 0) {
        fail("kind-constraint", "withdraws must be a non-empty array");
        break;
      }
      for (const w of rec.withdraws) {
        if (!isObj(w) || typeof w.recordId !== "string" || typeof w.fieldPath !== "string" ||
            typeof w.c !== "string" || !COMMITMENT_RE.test(w.c)) {
          fail("kind-constraint", "each withdraws entry needs recordId, fieldPath and a c1: commitment");
          continue;
        }
        const target = earlier.get(w.recordId);
        if (!target) fail("reference", `withdraws ${w.recordId}, which is not an earlier record`);
        else if (getAtPointer(target, w.fieldPath) !== w.c) {
          fail("reference", `${w.recordId}${w.fieldPath} does not hold ${w.c}`);
        }
      }
      break;
    }
  }
}

// ------------------------------------------------------------ the chain

/**
 * Verify a ledger: the chain itself, and optionally its checkpoints and
 * `ledgerHead/main`. Collects every failure with the record it belongs to.
 */
export async function verifyLedger(
  records: LedgerRecord[],
  opts: VerifyLedgerOptions = {},
): Promise<LedgerVerifyResult> {
  const failures: LedgerFailure[] = [];
  const warnings: string[] = [];
  const bad = new Set<string>();
  const push = (f: LedgerFailure) => {
    failures.push(f);
    if (f.recordId) bad.add(f.recordId);
  };

  const shaped: LedgerRecord[] = [];
  for (const r of records) {
    if (!isObj(r) || typeof r.id !== "string" || !Number.isSafeInteger(r.seq)) {
      push({ code: "shape", detail: "a record has no string id or integer seq" });
      continue;
    }
    shaped.push(r as LedgerRecord);
  }
  const ordered = [...shaped].sort((a, b) => a.seq - b.seq);
  const nowMs = opts.now === undefined ? undefined : new Date(opts.now).getTime();
  if (nowMs !== undefined && Number.isNaN(nowMs)) throw new Error("verifyLedger: `now` is not a valid date");
  if (ordered.length === 0) {
    push({ code: "empty", detail: "the ledger has no records; an empty ledger verifies nothing" });
  }

  const earlier = new Map<string, R>();
  let prev: LedgerRecord | null = null;
  for (const rec of ordered) {
    const at = (code: LedgerFailureCode, detail: string) =>
      push({ code, recordId: rec.id, seq: rec.seq, detail });

    const expectedSeq = prev ? prev.seq + 1 : 0;
    if (rec.seq !== expectedSeq) {
      at(
        "seq",
        prev && rec.seq === prev.seq
          ? `duplicate seq ${rec.seq}`
          : `expected seq ${expectedSeq}, found ${rec.seq}${rec.seq > expectedSeq ? " (a record is missing)" : ""}`,
      );
    }
    const expectedPrev = prev ? prev.contentHash : null;
    if (rec.prevHash !== expectedPrev) {
      at("prevHash", `prevHash ${String(rec.prevHash)} does not match the previous record (${String(expectedPrev)})`);
    }

    if (rec.schema !== LEDGER_SCHEMA) at("schema", `schema must be "${LEDGER_SCHEMA}"`);
    else {
      try {
        const recomputed = await computeLedgerHash(rec);
        if (recomputed !== rec.contentHash) {
          at("contentHash", `contentHash ${String(rec.contentHash)} does not match the recomputed ${recomputed}`);
        }
      } catch (e) {
        at(e instanceof LedgerDepthError ? "depth" : "float", e instanceof Error ? e.message : String(e));
      }
    }

    const kindOk = (LEDGER_KINDS as readonly string[]).includes(rec.kind);
    if (!kindOk) at("kind", `unknown kind ${String(rec.kind)}`);
    if (typeof rec.id === "string") {
      if (!LEDGER_ID_RE.test(rec.id)) at("id", "id must be a kind prefix, an underscore and a 26-character ULID");
      else if (kindOk && rec.id.slice(0, 2) !== LEDGER_ID_PREFIX[rec.kind]) {
        at("id", `id prefix ${rec.id.slice(0, 2)} does not match kind ${rec.kind}`);
      }
      if (earlier.has(rec.id)) at("duplicate-id", `id ${rec.id} appears twice`);
    }
    if (!isStrictInstant(rec.recordedAt)) {
      at("recordedAt", "recordedAt must be a real ISO UTC timestamp with milliseconds");
    } else if (nowMs !== undefined && Date.parse(rec.recordedAt) > nowMs + FUTURE_SKEW_MS) {
      at("recordedAt", `recordedAt ${rec.recordedAt} is after now (${new Date(nowMs).toISOString()})`);
    } else if (nowMs !== undefined && Date.parse(rec.recordedAt) > nowMs) {
      warnings.push(`${rec.id} is recorded ${rec.recordedAt}, slightly after now (clock skew?)`);
    } else if (prev && typeof prev.recordedAt === "string" && rec.recordedAt < prev.recordedAt) {
      at("recordedAt", `recordedAt ${rec.recordedAt} is earlier than the previous record's`);
    }

    if (!prev) {
      if (rec.kind !== "charter") at("genesis", "the first record must be the charter");
    } else if (rec.kind === "charter") {
      at("genesis", "a charter is allowed only at seq 0");
    }
    if (!Array.isArray(rec.provenance)) at("kind-constraint", "provenance must be an array");
    if (!Array.isArray(rec.refs)) at("kind-constraint", "refs must be an array");
    else {
      for (const ref of rec.refs) {
        if (!isObj(ref) || typeof ref.eventId !== "string" ||
            typeof ref.eventContentHash !== "string" || !HEX64.test(ref.eventContentHash)) {
          at("kind-constraint", "each ref needs an eventId and a hex eventContentHash");
        }
      }
    }

    if (kindOk) {
      scanClear(rec as R, rec.kind, at);
      checkKind(rec as R, rec.kind, earlier, at);
    }

    earlier.set(rec.id, rec as R);
    prev = rec;
  }

  let checkpointsChecked = 0;
  if (opts.checkpoints) {
    const cp = await verifyCheckpoints(ordered, opts.checkpoints, opts.now);
    checkpointsChecked = cp.checked;
    for (const f of cp.failures) push(f);
    warnings.push(...cp.warnings);
  }
  if (opts.head) {
    const last = ordered[ordered.length - 1];
    if (!last) push({ code: "head", detail: "ledgerHead/main exists but the ledger has no records" });
    else if (opts.head.seq !== last.seq || opts.head.headHash !== last.contentHash) {
      push({
        code: "head",
        recordId: last.id,
        seq: last.seq,
        detail: `ledgerHead/main says seq ${String(opts.head.seq)} ${String(opts.head.headHash)}; the last record is seq ${last.seq} ${last.contentHash}`,
      });
    }
  }

  const limits = [OTS_LIMIT];
  const lastSealed = (opts.checkpoints ?? []).reduce(
    (m, c) => (Number.isSafeInteger(c.seq) && c.seq > m ? c.seq : m),
    -1,
  );
  const lastSeq = ordered.length ? ordered[ordered.length - 1].seq : -1;
  if (lastSeq > lastSealed) {
    limits.push(unsealedLimit(lastSeq - lastSealed, lastSealed));
  }

  // Retractions that break the semantic rules are ignored with a warning,
  // never a failure (the charter and unknown ids are failures above).
  const effects = effectiveRetractions(ordered);
  for (const w of effects.warnings) warnings.push(w);
  const summary = [effectiveRetractionsSummary(effects)];

  return {
    ok: failures.length === 0,
    verified: ordered.filter((r) => !bad.has(r.id)).length,
    summary,
    total: records.length,
    checkpointsChecked,
    failures,
    warnings,
    limits,
  };
}

export const OTS_LIMIT =
  "OpenTimestamps proofs on checkpoints are not validated by this check; it does not show that a checkpoint was anchored in Bitcoin.";

export function unsealedLimit(count: number, lastSealedSeq: number): string {
  return `${count} ${count === 1 ? "record" : "records"} after seq ${lastSealedSeq} ${count === 1 ? "is" : "are"} not sealed by any checkpoint: only the hash chain and ledgerHead/main protect them, and whoever controls the store can re-mint that tail until the next checkpoint seals it.`;
}

// ---------------------------------------------------------- checkpoints

/**
 * Check each checkpoint against the chain. A checkpoint seals the chain
 * head of one completed UTC day. Because every record commits to its
 * predecessor, the head hash commits to the whole ledger up to that day.
 *
 * This checks only what the checkpoints say about the records; whether
 * the records themselves chain is verifyLedger's job.
 */
export async function verifyCheckpoints(
  records: LedgerRecord[],
  checkpoints: LedgerCheckpoint[],
  now?: Date | string,
): Promise<{ checked: number; failures: LedgerFailure[]; warnings: string[] }> {
  const failures: LedgerFailure[] = [];
  const warnings: string[] = [];
  const bySeq = new Map<number, LedgerRecord>();
  for (const r of records) bySeq.set(r.seq, r);
  const nowMs = now === undefined ? undefined : new Date(now).getTime();
  const today = nowMs === undefined || Number.isNaN(nowMs) ? undefined : new Date(nowMs).toISOString().slice(0, 10);

  const cps = [...checkpoints].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let prevCp: LedgerCheckpoint | null = null;
  let checked = 0;
  const fail = (cp: LedgerCheckpoint, code: LedgerFailureCode, detail: string) =>
    failures.push({ code, day: String(cp.id), seq: Number.isSafeInteger(cp.seq) ? cp.seq : undefined, detail });

  for (const cp of cps) {
    checked++;
    if (!isValidDay(cp.id)) {
      fail(cp, "checkpoint-id", `checkpoint id ${String(cp.id)} is not a UTC day`);
      continue;
    }
    if (prevCp && prevCp.id === cp.id) fail(cp, "checkpoint-id", `two checkpoints for ${cp.id}`);
    if (today !== undefined && cp.id >= today) {
      fail(cp, "checkpoint-day", `${cp.id} is not a completed UTC day (today is ${today})`);
    }
    if (!Number.isSafeInteger(cp.seq) || !Number.isSafeInteger(cp.firstSeq) || cp.firstSeq > cp.seq || cp.firstSeq < 0) {
      fail(cp, "checkpoint-range", "seq and firstSeq must be integers with firstSeq <= seq");
      prevCp = cp;
      continue;
    }
    const wantFirst = prevCp && Number.isSafeInteger(prevCp.seq) ? prevCp.seq + 1 : 0;
    if (cp.firstSeq !== wantFirst) {
      fail(cp, "checkpoint-range", `firstSeq is ${cp.firstSeq}; the previous checkpoint ends at seq ${wantFirst - 1}`);
    }
    if (cp.recordCount !== cp.seq - cp.firstSeq + 1) {
      fail(cp, "checkpoint-count", `recordCount ${String(cp.recordCount)} but seq ${cp.firstSeq}..${cp.seq} is ${cp.seq - cp.firstSeq + 1} records`);
    }
    const head = bySeq.get(cp.seq);
    if (!head) fail(cp, "checkpoint-head", `no record at seq ${cp.seq}`);
    else if (head.contentHash !== cp.headHash) {
      fail(cp, "checkpoint-head", `headHash ${String(cp.headHash)} does not match the record at seq ${cp.seq} (${head.contentHash})`);
    }
    const wantPrev = prevCp ? prevCp.headHash : null;
    if (cp.prevCheckpointHash !== wantPrev) {
      fail(cp, "checkpoint-link", `prevCheckpointHash ${String(cp.prevCheckpointHash)} does not match the previous checkpoint (${String(wantPrev)})`);
    }
    if (!isStrictInstant(cp.computedAt)) {
      fail(cp, "checkpoint-time", `computedAt ${String(cp.computedAt).slice(0, 40)} is not a real ISO UTC timestamp with milliseconds`);
    } else {
      if (cp.computedAt.slice(0, 10) < nextDay(cp.id)) {
        fail(cp, "checkpoint-time", `computedAt ${cp.computedAt} is before ${cp.id} ended`);
      }
      if (nowMs !== undefined && Date.parse(cp.computedAt) > nowMs + FUTURE_SKEW_MS) {
        fail(cp, "checkpoint-time", `computedAt ${cp.computedAt} is after now`);
      }
    }

    // The checkpoint's range must be exactly the day's records.
    const dayHashes: string[] = [];
    for (const r of records) {
      if (typeof r.recordedAt !== "string") continue;
      const inRange = r.seq >= cp.firstSeq && r.seq <= cp.seq;
      const onDay = dayOf(r.recordedAt) === cp.id;
      if (onDay) dayHashes.push(r.contentHash);
      if (inRange && !onDay) {
        failures.push({ code: "checkpoint-range", day: cp.id, recordId: r.id, seq: r.seq, detail: `${r.id} was recorded ${r.recordedAt}, outside ${cp.id}` });
      } else if (onDay && !inRange) {
        failures.push({ code: "checkpoint-range", day: cp.id, recordId: r.id, seq: r.seq, detail: `${r.id} was recorded on ${cp.id} but lies outside the sealed range ${cp.firstSeq}..${cp.seq}` });
      }
    }
    if (cp.merkleRoot !== undefined) {
      const want = await computeMerkleRoot(dayHashes);
      if (cp.merkleRoot !== want) {
        fail(cp, "checkpoint-merkle", `merkleRoot ${String(cp.merkleRoot)} does not match the day's records (${want})`);
      }
    }
    prevCp = cp;
  }
  if (today !== undefined) {
    const last = cps[cps.length - 1];
    const max = records.reduce((m, r) => (r.seq > m ? r.seq : m), -1);
    if (max >= 0 && (!last || max > last.seq)) {
      warnings.push(`records after seq ${last ? last.seq : -1} are not yet sealed by a checkpoint`);
    }
  }
  return { checked, failures, warnings };
}

// ------------------------------------------------------- inclusion proof

/**
 * The proof that one record is inside a sealed day: the records from it up
 * to the checkpoint's head, plus the checkpoint. Each record commits to its
 * predecessor, so replaying the segment and landing on `headHash` shows
 * the record is part of what the checkpoint sealed. The segment is at most
 * one day's records.
 */
export interface LedgerInclusionProof {
  recordId: string;
  checkpoint: LedgerCheckpoint;
  segment: LedgerRecord[];
}

/** Null when the record is unknown or not yet covered by any checkpoint. */
export function ledgerInclusionProof(
  records: LedgerRecord[],
  checkpoints: LedgerCheckpoint[],
  recordId: string,
): LedgerInclusionProof | null {
  const rec = records.find((r) => r.id === recordId);
  if (!rec) return null;
  const cp = [...checkpoints]
    .filter((c) => Number.isSafeInteger(c.seq) && c.seq >= rec.seq)
    .sort((a, b) => a.seq - b.seq)[0];
  if (!cp) return null;
  const segment = records.filter((r) => r.seq >= rec.seq && r.seq <= cp.seq).sort((a, b) => a.seq - b.seq);
  return { recordId, checkpoint: cp, segment };
}

export interface LedgerInclusionResult {
  ok: boolean;
  reason?: string;
  day: string;
  headHash: string;
  steps: number;
}

/** Replay a proof with nothing but the proof itself. */
export async function verifyLedgerInclusion(proof: LedgerInclusionProof): Promise<LedgerInclusionResult> {
  const cp = proof.checkpoint;
  const base = { day: String(cp.id), headHash: String(cp.headHash), steps: proof.segment.length };
  const seg = [...proof.segment].sort((a, b) => a.seq - b.seq);
  if (seg.length === 0 || seg[0].id !== proof.recordId) {
    return { ...base, ok: false, reason: "the segment does not start at the record" };
  }
  if (seg[seg.length - 1].seq !== cp.seq) {
    return { ...base, ok: false, reason: `the segment ends at seq ${seg[seg.length - 1].seq}, not the checkpoint's seq ${cp.seq}` };
  }
  let prev: LedgerRecord | null = null;
  for (const r of seg) {
    let recomputed: string;
    try {
      recomputed = await computeLedgerHash(r);
    } catch (e) {
      return { ...base, ok: false, reason: `${r.id}: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (recomputed !== r.contentHash) return { ...base, ok: false, reason: `${r.id}: contentHash does not recompute` };
    if (prev) {
      if (r.seq !== prev.seq + 1) return { ...base, ok: false, reason: `a record is missing before ${r.id}` };
      if (r.prevHash !== prev.contentHash) return { ...base, ok: false, reason: `${r.id}: prevHash does not link to ${prev.id}` };
    }
    prev = r;
  }
  if (prev!.contentHash !== cp.headHash) {
    return { ...base, ok: false, reason: `the segment ends at ${prev!.contentHash}, not the checkpoint's headHash` };
  }
  return { ...base, ok: true };
}

// --------------------------------------------------------------- reveals

export interface LedgerCommitment {
  recordId: string;
  fieldPath: string;
  c: string;
}

/**
 * Every commitment a record defines, with the JSON pointer it sits at.
 * A withdrawal's `withdraws[].c` only names commitments elsewhere, so it
 * is not listed.
 */
export function ledgerCommitments(records: LedgerRecord[]): LedgerCommitment[] {
  const out: LedgerCommitment[] = [];
  for (const rec of records) {
    const walk = (v: unknown, path: string, depth = 0) => {
      if (depth > MAX_LEDGER_DEPTH) return;
      if (typeof v === "string") {
        if (COMMITMENT_RE.test(v)) out.push({ recordId: rec.id, fieldPath: path, c: v });
        return;
      }
      if (v === null || typeof v !== "object") return;
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}/${i}`, depth + 1));
      for (const [k, x] of Object.entries(v as R)) {
        if (rec.kind === "withdrawal" && path === "" && k === "withdraws") continue;
        walk(x, `${path}/${escapePtr(k)}`, depth + 1);
      }
    };
    walk(rec, "");
  }
  return out;
}

export type RevealStatus = "revealed-ok" | "withdrawn" | "unrevealed" | "MISMATCH";

export interface RevealReport extends LedgerCommitment {
  status: RevealStatus;
  detail?: string;
}

export interface RevealCheckResult {
  /** False when any commitment is MISMATCH. Unrevealed is a warning only. */
  ok: boolean;
  items: RevealReport[];
  orphans: Reveal[];
  warnings: string[];
}

/**
 * One status per commitment:
 *   revealed-ok  a reveal reproduces it and sits where the ledger put it
 *   withdrawn    a withdrawal record names it (a leftover reveal is a warning)
 *   unrevealed   no reveal and no withdrawal (a warning)
 *   MISMATCH     a reveal exists but does not reproduce the commitment, or
 *                claims a different record or path
 */
export async function checkReveals(records: LedgerRecord[], reveals: Reveal[]): Promise<RevealCheckResult> {
  const commitments = ledgerCommitments(records);
  const known = new Set(commitments.map((c) => c.c));
  const withdrawn = new Set<string>();
  for (const rec of records) {
    if (rec.kind !== "withdrawal" || !Array.isArray(rec.withdraws)) continue;
    for (const w of rec.withdraws as unknown[]) {
      if (!isObj(w) || typeof w.c !== "string") continue;
      const hit = commitments.find((c) => c.c === w.c && c.recordId === w.recordId && c.fieldPath === w.fieldPath);
      if (hit) withdrawn.add(w.c);
    }
  }
  const byC = new Map<string, Reveal[]>();
  for (const r of reveals) byC.set(r.c, [...(byC.get(r.c) ?? []), r]);

  const warnings: string[] = [];
  const items: RevealReport[] = [];
  for (const cm of commitments) {
    const rs = byC.get(cm.c) ?? [];
    let status: RevealStatus;
    let detail: string | undefined;
    if (rs.length === 0) {
      status = withdrawn.has(cm.c) ? "withdrawn" : "unrevealed";
      if (status === "unrevealed") warnings.push(`unrevealed ${cm.recordId}${cm.fieldPath}`);
    } else {
      status = "revealed-ok";
      for (const r of rs) {
        if (r.recordId !== cm.recordId || r.fieldPath !== cm.fieldPath) {
          status = "MISMATCH";
          detail = `the reveal claims ${r.recordId}${r.fieldPath}, but the commitment sits at ${cm.recordId}${cm.fieldPath}`;
        } else if (!(await verifyReveal(r))) {
          status = "MISMATCH";
          detail = "the revealed value and salt do not reproduce the commitment";
        }
      }
      if (status === "revealed-ok" && withdrawn.has(cm.c)) {
        status = "withdrawn";
        detail = "a withdrawal names this commitment but its reveal document is still present";
        warnings.push(`withdrawn ${cm.recordId}${cm.fieldPath} still has a reveal`);
      }
    }
    items.push({ ...cm, status, ...(detail && { detail }) });
  }
  const orphans = reveals.filter((r) => !known.has(r.c));
  for (const o of orphans) warnings.push(`reveal for ${String(o.c)} matches no commitment in the ledger`);
  return { ok: items.every((i) => i.status !== "MISMATCH"), items, orphans, warnings };
}

// ------------------------------------------------------- input shaping

function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v)) return Object.values(v);
  return [];
}

/**
 * Accepts a bare array of records, or an object holding `records` (or
 * `ledger`), `checkpoints` (or `ledgerCheckpoints`), `head` (or
 * `ledgerHead`) and optionally `reveals`.
 */
export function normalizeLedgerBundle(json: unknown): LedgerBundle {
  if (Array.isArray(json)) return { records: json as LedgerRecord[], checkpoints: [] };
  if (!isObj(json)) throw new Error("a ledger file must be an array of records or an object");
  const records = asList(json.records ?? json.ledger) as LedgerRecord[];
  const checkpoints = asList(json.checkpoints ?? json.ledgerCheckpoints) as LedgerCheckpoint[];
  const headRaw = json.head ?? json.ledgerHead;
  const head = isObj(headRaw) ? (headRaw.main && isObj(headRaw.main) ? headRaw.main : headRaw) as LedgerHead : null;
  const reveals = json.reveals !== undefined ? normalizeReveals(json.reveals) : undefined;
  return { records, checkpoints, head, ...(reveals && { reveals }) };
}

/** An array of reveal documents, or an object keyed by the hex of `c`. */
export function normalizeReveals(json: unknown): Reveal[] {
  const src = isObj(json) && json.reveals !== undefined ? json.reveals : json;
  const out: Reveal[] = [];
  const entries: Array<[string | null, unknown]> = Array.isArray(src)
    ? src.map((v) => [null, v])
    : isObj(src)
      ? Object.entries(src)
      : [];
  for (const [key, v] of entries) {
    if (!isObj(v)) continue;
    const c = typeof v.c === "string" ? v.c : key && /^[0-9a-f]{64}$/.test(key) ? `c1:${key}` : "";
    out.push({ ...(v as object), c } as Reveal);
  }
  return out;
}
