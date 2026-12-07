// The hack ledger: the only writer of the `ledger`, `ledgerHead` and
// `ledgerReveals` collections, the daily checkpoint seal, and the read-only
// route logic.
//
// This is a SEPARATE stream from the `events` register. Nothing in this file
// reads, writes or queries `roots` or `events`, and the existing hash chain
// is not touched. A ledger record is fully immutable: its preimage is every
// field except `contentHash`.
//
// SWITCH. LEDGER_ENABLED gates every deployed entry point (the schedule and
// every HTTP route, see ledgerFunctions.ts and index.ts). While it is false
// nothing in this file is reachable from a deployed function.
//
// Collections (all public read, no client write, see firestore.rules):
//   ledger/{id}              one doc per record, kind in a field
//   ledgerHead/main          {seq, headHash, recordedAt}
//   ledgerCheckpoints/{day}  the daily seal (a chain head, not a second tree)
//   ledgerReveals/{hex}      {c, recordId, fieldPath, salt, value, revealedAt}
//                            deletable: deleting a doc is the takedown

import { getFirestore } from "firebase-admin/firestore";
import { ulid } from "ulid";
import {
  computeLedgerHash,
  verifyReveal,
  newSalt,
  computeCommitment,
  getAtPointer,
  LEDGER_ID_PREFIX,
  type LedgerRecord,
  type LedgerCheckpoint,
  type LedgerHead,
} from "@agent-civilizations/verify";
import {
  checkMintable,
  subjectSkeleton,
  parseLedgerBody,
  INSTANT_RE,
  COMMITMENT_FIELDS,
  MintViolationError,
  type MintRequest,
  type RevealInput,
  type LedgerKind,
} from "@agent-civilizations/schema";

/** Deploy switch. True: the backend (API, nightly seal, OTS upgrade) deploys. It publishes no record by itself; minting is a separate, owner-run act. */
export const LEDGER_ENABLED = true as boolean;

export const LEDGER = "ledger";
export const LEDGER_HEAD = "ledgerHead";
export const LEDGER_CHECKPOINTS = "ledgerCheckpoints";
export const LEDGER_REVEALS = "ledgerReveals";

type Db = FirebaseFirestore.Firestore;

export type LedgerErrorCode =
  | "bad-input"
  | "schema"
  | "genesis"
  | "second-charter"
  | "head-mismatch"
  | "seal-window"
  | "sealed-day"
  | "reference"
  | "corrupt"
  | "clock"
  | "out-of-order";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;
  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

export interface MintOptions {
  /** Firestore handle. Defaults to getFirestore(). */
  db?: Db;
  /** Clock. Defaults to the real time. */
  now?: Date | (() => Date);
  /** Sourceable top-level fields the register wrote itself, e.g. ["/titleC"]. */
  own?: readonly string[];
  /** The owner has looked at a person-like name and says it is not a natural person. */
  confirmNotPerson?: boolean;
  /**
   * The owner typed the subject's name back, as foldSubjectName(name). A
   * subject name is permanent clear text and can never be withdrawn, so every
   * subject that is not on the reviewed seed list or `subjectAllowlist` needs
   * this, and it approves that one name only.
   */
  confirmSubject?: string;
  /** @deprecated Ignored by the mint (a bare boolean approved any name). Use confirmSubject. */
  confirmNotVictim?: boolean;
  /** Reviewed subject names that need no confirmSubject (compared folded). */
  subjectAllowlist?: readonly string[];
  /**
   * Accept RevealSpec.salt. Tests and replays only, and only together with
   * `id`. A real mint always draws its own salts.
   */
  allowCallerSalt?: boolean;
  /**
   * The server's idea of now. Defaults to the transaction's read time, then
   * the real clock. A record may not be dated more than two minutes ahead of it.
   */
  serverNow?: Date | (() => Date);
  /** Replace the source policy (tests only). */
  policy?: MintRequest["policy"];
  /**
   * A record id chosen in advance, for a caller that must commit to a field
   * before minting (a commitment includes the id). Otherwise one is made.
   */
  id?: string;
}

/** What a caller supplies per committed field. The mint makes the salt and the commitment. */
export interface RevealSpec {
  /** A top-level commitment path of the kind, e.g. "/victimC". */
  fieldPath: string;
  /** The cleartext. Committed to, then stored only in ledgerReveals. */
  value: unknown;
  /** 64 hex characters. Refused unless opts.allowCallerSalt and opts.id are set (tests and replays). */
  salt?: string;
}

/** A `ledgerReveals/{hex}` document. */
export interface RevealDoc {
  c: string;
  recordId: string;
  fieldPath: string;
  salt: string;
  value: unknown;
  revealedAt: string;
}

export interface MintResult {
  record: LedgerRecord;
  reveals: RevealDoc[];
}

/** UTC minutes: records are refused from 23:55 to 00:20 so a seal never races a mint. */
export const SEAL_WINDOW_START_MIN = 23 * 60 + 55;
export const SEAL_WINDOW_END_MIN = 20;

export function inSealWindow(t: Date): boolean {
  const m = t.getUTCHours() * 60 + t.getUTCMinutes();
  return m >= SEAL_WINDOW_START_MIN || m < SEAL_WINDOW_END_MIN;
}

const ENVELOPE_KEYS = ["schema", "id", "kind", "recordedAt", "seq", "prevHash", "contentHash"];
const ID_RE = /^(ch|hk|cl|sj|dp|rt|wd)_[0-9A-HJKMNP-TV-Z]{26}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function clock(now: MintOptions["now"]): Date {
  return typeof now === "function" ? now() : (now ?? new Date());
}

function isDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const d = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** A plain-JSON copy: drops undefined, so what Firestore stores is what was hashed. */
function plain<T>(v: T, what = "value"): T {
  try {
    return JSON.parse(JSON.stringify(v)) as T;
  } catch {
    // Never echo the value: it may be the very thing that must not leak.
    throw new LedgerError("bad-input", `${what} cannot be serialised as JSON`);
  }
}

const MAX_DEPTH = 64;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Refuse lone surrogates (in strings and keys) and over-deep nesting; the message names no value. */
function assertWellFormed(v: unknown, what: string, depth = 0): void {
  if (depth > MAX_DEPTH) throw new LedgerError("bad-input", `${what} is nested too deeply`);
  if (typeof v === "string") {
    if (LONE_SURROGATE.test(v)) throw new LedgerError("bad-input", `${what} holds a lone surrogate (not valid Unicode text)`);
  } else if (Array.isArray(v)) {
    for (const x of v) assertWellFormed(x, what, depth + 1);
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      assertWellFormed(k, what, depth + 1);
      assertWellFormed(x, what, depth + 1);
    }
  }
}

/** A salt with fewer than 16 distinct bytes is degenerate (all zero, a repeated byte, a short pattern). */
function degenerateSalt(saltHex: string): boolean {
  return new Set(saltHex.match(/../g)).size < 16;
}

/** How far ahead of server time a record's clock may run. */
const MAX_CLOCK_AHEAD_MS = 2 * 60_000;

/** The ids a record points at, and what each must be. `null` means any kind but the charter. */
function referencedIds(kind: LedgerKind, rec: Record<string, unknown>): { id: string; want: LedgerKind | null }[] {
  const out: { id: string; want: LedgerKind | null }[] = [];
  const add = (v: unknown, want: LedgerKind | null) => {
    if (typeof v === "string") out.push({ id: v, want });
  };
  const addAll = (v: unknown, want: LedgerKind | null) => {
    if (Array.isArray(v)) v.forEach((x) => add(x, want));
  };
  switch (kind) {
    case "hack":
      add(rec.partOf, "hack");
      break;
    case "claim":
      add(rec.objectId, "hack");
      addAll(rec.subjectIds, "subject");
      add(rec.claimantId, "subject");
      break;
    case "dispute":
      add(rec.targetId, null);
      add(rec.partyId, "subject");
      break;
    case "retraction":
      addAll(rec.retracts, null);
      add(rec.supersededBy, null);
      break;
    case "withdrawal":
      if (Array.isArray(rec.withdraws)) {
        for (const w of rec.withdraws as { recordId?: unknown }[]) add(w?.recordId, null);
      }
      break;
    default:
      break;
  }
  return out;
}

// ---------------------------------------------------------------- mint

/**
 * Append one record to the ledger. The ONLY writer of `ledger` and
 * `ledgerReveals`.
 *
 * `body` is the kind's own fields plus `provenance` and `refs` (both default
 * to []). The envelope (schema, id, kind, recordedAt, seq, prevHash,
 * contentHash) is assigned here and may not be supplied. For every committed
 * field pass a RevealSpec instead of a commitment: the mint draws the salt,
 * computes the c1 commitment against the record id and puts it in the body.
 *
 * One Firestore transaction reads the head, refuses inside the sealing
 * window or on a sealed day, assigns seq and prevHash, runs checkMintable,
 * then creates the record and every reveal and moves the head. Two mints at
 * once serialise on the head document (the loser retries). Any refusal
 * throws before the first write, so nothing is stored.
 */
export async function mintRecord(
  kind: LedgerKind,
  body: Record<string, unknown>,
  reveals: readonly RevealSpec[] = [],
  opts: MintOptions = {},
): Promise<MintResult> {
  if (!Object.hasOwn(LEDGER_ID_PREFIX, kind)) throw new LedgerError("bad-input", `unknown ledger kind ${String(kind)}`);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new LedgerError("bad-input", "body must be an object");
  }
  for (const k of ENVELOPE_KEYS) {
    if (k in body) throw new LedgerError("bad-input", `body must not set ${k}; the mint assigns it`);
  }
  const allowedPaths = COMMITMENT_FIELDS[kind] as readonly string[];

  const prefix = LEDGER_ID_PREFIX[kind];
  const id = opts.id ?? `${prefix}_${ulid()}`;
  if (!ID_RE.test(id) || !id.startsWith(`${prefix}_`)) {
    throw new LedgerError("bad-input", `id ${id} is not a ${kind} id`);
  }

  // Commitments depend on the record id and nothing else, so they are made
  // once, before the transaction, and survive a retry unchanged.
  assertWellFormed(body, "body");
  const fields: Record<string, unknown> = plain(body, "body");
  const prepared: Omit<RevealDoc, "revealedAt">[] = [];
  const seen = new Set<string>();
  const usedSalts = new Set<string>();
  const callerSalts: string[] = [];
  for (const spec of reveals) {
    if (!allowedPaths.includes(spec.fieldPath)) {
      throw new LedgerError("bad-input", `${spec.fieldPath} is not a commitment field of ${kind}`);
    }
    if (seen.has(spec.fieldPath)) throw new LedgerError("bad-input", `two reveals for ${spec.fieldPath}`);
    seen.add(spec.fieldPath);
    if (spec.salt !== undefined) {
      if (!opts.allowCallerSalt || opts.id === undefined) {
        throw new LedgerError("bad-input", "a caller-supplied salt is refused (replays and tests only); the mint draws its own");
      }
      if (!/^[0-9a-f]{64}$/.test(spec.salt)) throw new LedgerError("bad-input", "a salt is 64 lowercase hex characters");
      if (degenerateSalt(spec.salt)) throw new LedgerError("bad-input", "a salt must have at least 16 distinct bytes");
      callerSalts.push(spec.salt);
    }
    if (spec.value === undefined) throw new LedgerError("bad-input", `${spec.fieldPath} has no value`);
    const salt = spec.salt ?? toHex(newSalt());
    if (usedSalts.has(salt)) throw new LedgerError("bad-input", "a salt may not be shared by two fields of one record");
    usedSalts.add(salt);
    assertWellFormed(spec.value, spec.fieldPath);
    const value = plain(spec.value, spec.fieldPath);
    let c: string;
    try {
      c = await computeCommitment(id, spec.fieldPath, salt, value);
    } catch (err) {
      throw new LedgerError("bad-input", `cannot commit ${spec.fieldPath}: ${(err as Error).message}`);
    }
    const key = spec.fieldPath.slice(1);
    if (fields[key] !== undefined && fields[key] !== c) {
      throw new LedgerError("bad-input", `${key} already holds a different commitment`);
    }
    fields[key] = c;
    prepared.push({ c, recordId: id, fieldPath: spec.fieldPath, salt, value });
  }

  // checkMintable's recompute hook is synchronous and verifyReveal is not,
  // so every reveal is checked here and the result handed over.
  const recomputes = new Map<string, boolean>();
  for (const r of prepared) recomputes.set(r.fieldPath, await verifyReveal(r));

  const db = opts.db ?? getFirestore();

  const out = await db.runTransaction(async (txn) => {
    // ---- reads (all of them, before any write)
    const headRef = db.collection(LEDGER_HEAD).doc("main");
    // One after the other: with parallel reads, a contended attempt that the
    // server aborts leaves the second read failing with INVALID_ARGUMENT
    // ("Transaction is invalid or closed"), which is not retried.
    const headSnap = await txn.get(headRef);
    const lastQ = await txn.get(db.collection(LEDGER).orderBy("seq", "desc").limit(1));

    // Server time: the transaction's read time, else the real clock. A real
    // mint (no opts.now) is stamped with it. A caller clock (tests, replays)
    // may not run more than two minutes ahead of it: a future-dated record
    // would pin every later record to that date and keep them all from being
    // sealed, and an append-only ledger cannot take it back.
    const readTime = (headSnap as { readTime?: { toDate?: () => Date } }).readTime;
    const server = opts.serverNow !== undefined ? clock(opts.serverNow) : readTime?.toDate?.() ?? new Date();
    const t = opts.now === undefined ? server : clock(opts.now);
    if (t.getTime() > server.getTime() + MAX_CLOCK_AHEAD_MS) {
      throw new LedgerError("clock", "the minting clock is more than two minutes ahead of server time; refusing a future-dated record");
    }
    if (inSealWindow(t)) {
      throw new LedgerError("seal-window", "no records between 23:55 and 00:20 UTC; the nightly seal runs then");
    }

    const head = headSnap.exists ? (headSnap.data() as LedgerHead & { recordedAt?: string }) : null;
    const last = lastQ.empty ? null : (lastQ.docs[0].data() as LedgerRecord);

    if (!head && !last) {
      if (kind !== "charter") {
        throw new LedgerError("genesis", "the first record must be the charter");
      }
    } else if (!head || !last) {
      throw new LedgerError(
        "head-mismatch",
        `${head ? "ledgerHead/main exists but the ledger is empty" : "the ledger has records but ledgerHead/main is missing"}; refusing to extend it`,
      );
    } else {
      if (head.seq !== last.seq || head.headHash !== last.contentHash) {
        throw new LedgerError(
          "head-mismatch",
          `ledgerHead/main (seq ${head.seq}) disagrees with the last record (seq ${last.seq}); refusing to extend it`,
        );
      }
      if (kind === "charter") throw new LedgerError("second-charter", "the ledger already has its charter");

      // Integrity of the tip, not just agreement of two numbers: the head
      // record must still hash to its contentHash and must link to seq-1.
      // Otherwise a record edited in place, or a deleted middle record,
      // would be built upon and then sealed and anchored.
      if ((await computeLedgerHash(last as Partial<LedgerRecord>)) !== last.contentHash) {
        throw new LedgerError("corrupt", `the last record (seq ${last.seq}) no longer hashes to its contentHash; refusing to extend it`);
      }
      if (last.seq === 0) {
        if (last.prevHash !== null) throw new LedgerError("corrupt", "the first record has a predecessor; refusing to extend it");
      } else {
        const prevQ = await txn.get(db.collection(LEDGER).where("seq", "==", last.seq - 1).limit(1));
        const prevRec = prevQ.empty ? null : (prevQ.docs[0].data() as LedgerRecord);
        if (!prevRec || prevRec.contentHash !== last.prevHash) {
          throw new LedgerError("corrupt", `the last record (seq ${last.seq}) does not link to a record at seq ${last.seq - 1}; refusing to extend it`);
        }
      }
    }

    // A clock that stepped backwards must not make recordedAt go backwards.
    let recordedAt = t.toISOString();
    if (last && last.recordedAt > recordedAt) recordedAt = last.recordedAt;
    // The hashed format has exactly one spelling of an instant (three digits of
    // milliseconds). A stored tip in any other spelling would be copied by the
    // clamp above, so check the final value, not the clock's.
    if (!INSTANT_RE.test(recordedAt)) {
      throw new LedgerError("clock", "recordedAt is not YYYY-MM-DDTHH:MM:SS.mmmZ; refusing to extend a ledger whose last record is dated otherwise");
    }
    if (Date.parse(recordedAt) > server.getTime() + MAX_CLOCK_AHEAD_MS) {
      throw new LedgerError("clock", "the ledger's last record is dated in the future; refusing to extend it");
    }
    const days = [...new Set([t.toISOString().slice(0, 10), recordedAt.slice(0, 10)])];
    const cps = await Promise.all(days.map((d) => txn.get(db.collection(LEDGER_CHECKPOINTS).doc(d))));
    cps.forEach((snap, i) => {
      if (snap.exists) throw new LedgerError("sealed-day", `${days[i]} is already sealed; no record can join it`);
    });

    const seq = last ? last.seq + 1 : 0;
    const prevHash = last ? last.contentHash : null;
    const record: Record<string, unknown> = {
      provenance: [],
      refs: [],
      ...fields,
      schema: "ledger-v1",
      id,
      kind,
      recordedAt,
      seq,
      prevHash,
    };

    // References must point at records that exist now (and so are earlier).
    const refs = referencedIds(kind, record);
    const targets = new Map<string, LedgerRecord>();
    const snaps = await Promise.all(
      [...new Set(refs.map((r) => r.id))].map((rid) => txn.get(db.collection(LEDGER).doc(rid))),
    );
    for (const s of snaps) if (s.exists) targets.set(s.id, s.data() as LedgerRecord);
    for (const r of refs) {
      const target = targets.get(r.id);
      if (!target) throw new LedgerError("reference", `${r.id} is not an earlier record`);
      if (target.kind === "charter") throw new LedgerError("reference", "the charter cannot be referenced");
      if (r.want && target.kind !== r.want) throw new LedgerError("reference", `${r.id} is not a ${r.want}`);
    }
    // Retractions are monotonic and permanent (see decision D4), so the mint
    // refuses semantic misuse. "Directly retracted" is read from the chain here.
    const needsRetracted = kind === "retraction" || kind === "claim" || kind === "hack";
    const retracted = new Set<string>();
    if (needsRetracted) {
      const rts = await txn.get(db.collection(LEDGER).where("kind", "==", "retraction"));
      for (const d of rts.docs) {
        const ids = (d.data() as { retracts?: unknown }).retracts;
        if (Array.isArray(ids)) for (const x of ids) if (typeof x === "string") retracted.add(x);
      }
    }
    const refuseRetracted = (rid: unknown, what: string) => {
      if (typeof rid === "string" && retracted.has(rid)) throw new LedgerError("reference", `${what} ${rid} is retracted`);
    };
    if (kind === "retraction") {
      const retracts = (record.retracts as string[]) ?? [];
      for (const r of refs) {
        const target = targets.get(r.id);
        if (r.id === record.supersededBy && !retracts.includes(r.id)) {
          // The replacement is an earlier record of the same kind as the one it replaces.
          const old = targets.get(retracts[0]);
          if (target && old && target.kind !== old.kind) {
            throw new LedgerError("reference", `supersededBy ${r.id} is a ${target.kind}, not a ${old.kind}`);
          }
          refuseRetracted(r.id, "the replacement");
          continue;
        }
        if (target && (target.kind === "retraction" || target.kind === "withdrawal")) {
          throw new LedgerError("reference", `${r.id} is a ${target.kind}; a ${target.kind} cannot be retracted`);
        }
        if (retracted.has(r.id)) throw new LedgerError("reference", `${r.id} is already retracted; the first retraction stands`);
      }
    } else if (kind === "claim") {
      refuseRetracted(record.objectId, "the hack");
      const action = (record.agentAction ?? {}) as Record<string, unknown>;
      const named = [
        ...(Array.isArray(record.subjectIds) ? (record.subjectIds as unknown[]) : []),
        record.claimantId,
        action.deployerId,
        action.evaluatorId,
      ];
      for (const sid of named) refuseRetracted(sid, "the subject");
    } else if (kind === "hack") {
      refuseRetracted(record.partOf, "the hack");
    } else if (kind === "dispute") {
      // A dispute may stand against a retracted record, but only against a
      // claim, a hack or another dispute: the rest are not assertions.
      const t = targets.get(String(record.targetId));
      if (t && (t.kind === "subject" || t.kind === "retraction" || t.kind === "withdrawal")) {
        throw new LedgerError("reference", `a ${t.kind} cannot be disputed`);
      }
    }
    if (kind === "withdrawal") {
      for (const w of record.withdraws as { recordId: string; fieldPath: string; c: string }[]) {
        const target = targets.get(w.recordId);
        if (target && getAtPointer(target, w.fieldPath) !== w.c) {
          throw new LedgerError("reference", `${w.recordId}${w.fieldPath} does not hold ${w.c}`);
        }
      }
    }

    // A caller's salt must never have been used before (a shared salt would
    // let a withdrawn field's commitment be guessed from a kept field's).
    for (const s of callerSalts) {
      const used = await txn.get(db.collection(LEDGER_REVEALS).where("salt", "==", s).limit(1));
      if (!used.empty) throw new LedgerError("bad-input", "a salt is already used by an existing reveal");
    }

    // Subject names are permanent clear text: no look-alike twins. Retracted
    // subjects are still on the chain, so they still block their name.
    if (kind === "subject" && typeof record.name === "string") {
      const mine = subjectSkeleton(record.name);
      const others = await txn.get(db.collection(LEDGER).where("kind", "==", "subject"));
      for (const d of others.docs) {
        const n = (d.data() as { name?: unknown }).name;
        if (typeof n === "string" && subjectSkeleton(n) === mine) {
          throw new LedgerError("bad-input", "a subject with this name (ignoring case, spacing, punctuation and compatibility forms) already exists");
        }
      }
    }

    // ---- checks
    const parsed = parseLedgerBody(record);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join("/") || "(record)"}: ${i.message}`).join("; ");
      throw new LedgerError("schema", detail);
    }
    const revealDocs: RevealDoc[] = prepared.map((r) => ({ ...r, revealedAt: recordedAt }));
    const request: MintRequest = {
      own: opts.own,
      confirmNotPerson: opts.confirmNotPerson,
      confirmSubject: opts.confirmSubject,
      confirmNotVictim: opts.confirmNotVictim,
      subjectAllowlist: opts.subjectAllowlist,
      policy: opts.policy,
      verifyReveal: (r: RevealInput) => recomputes.get(r.fieldPath) === true,
    };
    const violations = checkMintable(kind, record, revealDocs, request);
    if (violations.length > 0) throw new MintViolationError(violations);

    const contentHash = await computeLedgerHash(record as Partial<LedgerRecord>);
    const stored = { ...record, contentHash } as LedgerRecord;

    // ---- writes
    txn.create(db.collection(LEDGER).doc(id), stored);
    for (const r of revealDocs) txn.create(db.collection(LEDGER_REVEALS).doc(r.c.slice(3)), r);
    txn.set(headRef, { seq, headHash: contentHash, recordedAt });
    return { record: stored, reveals: revealDocs };
  }, { maxAttempts: 25 });
  return out;
}

/**
 * Takedown helper: delete reveal documents by commitment. Deleting a reveal
 * is the removal; the withdrawal record is minted separately with mintRecord.
 * Returns how many existed.
 */
export async function deleteReveals(cs: readonly string[], opts: { db?: Db } = {}): Promise<number> {
  const db = opts.db ?? getFirestore();
  let n = 0;
  for (const c of cs) {
    if (!/^c1:[0-9a-f]{64}$/.test(c)) throw new LedgerError("bad-input", `not a commitment: ${c}`);
    const ref = db.collection(LEDGER_REVEALS).doc(c.slice(3));
    if ((await ref.get()).exists) {
      await ref.delete();
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- seal

export interface SealOptions {
  db?: Db;
  now?: Date | (() => Date);
}

/**
 * Seal `day`: write the day's chain head to ledgerCheckpoints/{day}.
 * Returns false when the day recorded nothing and so has no checkpoint, and
 * true when it is sealed (including already sealed: it is never rewritten,
 * so a stamp attached to it survives).
 *
 * Guards match computeDailyRoot: only completed UTC days, no overwrite,
 * create() never set(). It writes only to `ledgerCheckpoints`.
 */
export async function sealLedgerDay(day: string, opts: SealOptions = {}): Promise<boolean> {
  const t = clock(opts.now);
  if (!isDay(day) || day >= t.toISOString().slice(0, 10)) {
    throw new Error(`refusing to seal ${day}: only completed UTC days can be sealed`);
  }
  const db = opts.db ?? getFirestore();
  const cpRef = db.collection(LEDGER_CHECKPOINTS).doc(day);
  if ((await cpRef.get()).exists) return true;

  const q = await db
    .collection(LEDGER)
    .where("recordedAt", ">=", `${day}T00:00:00.000Z`)
    .where("recordedAt", "<=", `${day}T23:59:59.999Z`)
    .get();
  const recs = q.docs.map((d) => d.data() as LedgerRecord).sort((a, b) => a.seq - b.seq);
  if (recs.length === 0) return false;

  const first = recs[0];
  const lastRec = recs[recs.length - 1];
  // Every stored record must still hash to its contentHash before a seal
  // (and the Bitcoin stamp after it) locks the day in.
  for (const r of recs) {
    if ((await computeLedgerHash(r as Partial<LedgerRecord>)) !== r.contentHash) {
      throw new LedgerError("corrupt", `${day}: the record at seq ${r.seq} no longer hashes to its contentHash`);
    }
  }
  for (let i = 1; i < recs.length; i++) {
    if (recs[i].seq !== recs[i - 1].seq + 1 || recs[i].prevHash !== recs[i - 1].contentHash) {
      throw new LedgerError("corrupt", `${day}: the records are not one unbroken run at seq ${recs[i].seq}`);
    }
  }

  // The previous checkpoint must end exactly where this day begins; a day
  // skipped would leave a gap that the verifier reports. Seal oldest first.
  const prevQ = await db
    .collection(LEDGER_CHECKPOINTS)
    .where("id", "<", day)
    .orderBy("id", "desc")
    .limit(1)
    .get();
  const prev = prevQ.empty ? null : (prevQ.docs[0].data() as LedgerCheckpoint);
  if (first.seq === 0) {
    if (first.prevHash !== null) throw new LedgerError("corrupt", `${day}: the first record of the ledger has a predecessor`);
    if (prev) throw new LedgerError("corrupt", `${day} starts the ledger but ${prev.id} is already sealed`);
  } else {
    if (!prev || prev.seq !== first.seq - 1) {
      throw new LedgerError("out-of-order", `${day} cannot be sealed before the days that precede it`);
    }
    if (first.prevHash !== prev.headHash) {
      throw new LedgerError("corrupt", `${day}: the first record does not follow ${prev.id}'s head`);
    }
  }

  const checkpoint: LedgerCheckpoint = {
    id: day,
    seq: lastRec.seq,
    firstSeq: first.seq,
    recordCount: recs.length,
    headHash: lastRec.contentHash,
    prevCheckpointHash: prev ? prev.headHash : null,
    computedAt: t.toISOString(),
  };
  // create(), not set(): if another run sealed the day meanwhile this fails
  // rather than overwrites.
  try {
    await cpRef.create(checkpoint);
  } catch (err) {
    // 6 = ALREADY_EXISTS: a concurrent run sealed it first. Same day, same
    // records, so nothing is lost; the first writer's checkpoint stands.
    if ((err as { code?: number }).code !== 6) throw err;
  }
  return true;
}

/**
 * Seal every completed day that has records and no checkpoint, oldest
 * first, and return the days sealed. A night the job missed is caught up
 * the next night.
 */
export async function sealLedgerPending(opts: SealOptions = {}): Promise<string[]> {
  const db = opts.db ?? getFirestore();
  const today = clock(opts.now).toISOString().slice(0, 10);
  const sealed: string[] = [];
  for (let i = 0; i < 400; i++) {
    const cpQ = await db.collection(LEDGER_CHECKPOINTS).orderBy("id", "desc").limit(1).get();
    const afterSeq = cpQ.empty ? -1 : (cpQ.docs[0].data() as LedgerCheckpoint).seq;
    const nextQ = await db.collection(LEDGER).where("seq", ">", afterSeq).orderBy("seq", "asc").limit(1).get();
    if (nextQ.empty) break;
    const day = (nextQ.docs[0].data() as LedgerRecord).recordedAt.slice(0, 10);
    if (day >= today) break;
    if (!(await sealLedgerDay(day, opts))) break;
    sealed.push(day);
  }
  return sealed;
}

/** Stamp one checkpoint's headHash with OpenTimestamps (best effort). */
export async function anchorLedgerCheckpoint(day: string): Promise<void> {
  const { anchorDailyRoot } = await import("./opentimestamps.js");
  await anchorDailyRoot(day, LEDGER_CHECKPOINTS, "headHash");
}

/** Retry every checkpoint that has no stamp. */
export async function stampMissingLedger(): Promise<{ attempted: number; stamped: number }> {
  const { stampMissing } = await import("./opentimestamps.js");
  return stampMissing(LEDGER_CHECKPOINTS, "headHash");
}

/** Weekly: attach the Bitcoin header to incomplete checkpoint proofs. */
export async function upgradeLedgerProofs(): Promise<{ attempted: number; upgraded: number }> {
  const { upgradeAllPendingProofs } = await import("./opentimestamps.js");
  return upgradeAllPendingProofs(LEDGER_CHECKPOINTS);
}

// ---------------------------------------------------------------- read

export interface LedgerResponse {
  status: number;
  /** A JSON body... */
  json?: unknown;
  /** ...or raw bytes (an .ots proof). */
  bytes?: Uint8Array;
  contentType?: string;
}

const MAX_LIMIT = 500;
const JSON_MAX_AGE = "public, max-age=60";

function notFound(what: string): LedgerResponse {
  return { status: 404, json: { error: `${what} not found` } };
}
function bad(what: string): LedgerResponse {
  return { status: 400, json: { error: what } };
}

function intParam(v: unknown, dflt: number, min: number, max: number): number | null {
  if (v === undefined || v === "") return dflt;
  if (typeof v !== "string" || !/^-?\d{1,9}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/** A checkpoint as served as JSON: the stamp itself has its own route. */
function publicCheckpoint(cp: LedgerCheckpoint & { otsProof?: string }): Record<string, unknown> {
  const { otsProof, ...rest } = cp;
  return { ...rest, otsStamped: Boolean(otsProof) };
}

/**
 * Read-only route logic for `/api/ledger/**`. `path` is the part after
 * `/api/ledger` (or the whole request path; the prefix is stripped).
 *
 * It reads `ledger`, `ledgerHead` and `ledgerCheckpoints` only. It never
 * reads `ledgerReveals`: a reveal is fetched by the browser straight from
 * Firestore REST by its document id, so cleartext never passes through
 * (or is cached by) this function.
 *
 *   /head
 *   /records?kind=&after=<seq>&limit=<n>      ascending by seq
 *   /records?order=recent&kind=&limit=<n>     newest first
 *   /records/{id}
 *   /checkpoints?after=<day>&limit=<n>
 *   /checkpoints/{day}
 *   /checkpoints/{day}/ots                    the raw .ots proof
 *   /proof/{id}                               record to its checkpoint
 */
export async function handleLedgerRead(
  db: Db,
  rawPath: string,
  query: Record<string, unknown> = {},
): Promise<LedgerResponse> {
  const path = rawPath.replace(/^\/api\/ledger(?=\/|$)/, "").replace(/\/+$/, "");
  const parts = path.split("/").filter(Boolean);
  const [head, a, b] = parts;

  if (parts.length === 1 && head === "head") {
    const s = await db.collection(LEDGER_HEAD).doc("main").get();
    return s.exists ? { status: 200, json: s.data() } : notFound("head");
  }

  if (head === "records" && parts.length === 1) {
    const limit = intParam(query.limit, 100, 1, MAX_LIMIT);
    if (limit === null) return bad(`limit is 1 to ${MAX_LIMIT}`);
    const kind = typeof query.kind === "string" ? query.kind : undefined;
    if (kind !== undefined && !Object.hasOwn(LEDGER_ID_PREFIX, kind)) return bad("unknown kind");
    let q: FirebaseFirestore.Query = db.collection(LEDGER);
    if (kind) q = q.where("kind", "==", kind);
    if (query.order === "recent") {
      q = q.orderBy("recordedAt", "desc").limit(limit);
    } else {
      const after = intParam(query.after, -1, -1, 2_000_000_000);
      if (after === null) return bad("after is a seq number");
      q = q.where("seq", ">", after).orderBy("seq", "asc").limit(limit);
    }
    const snap = await q.get();
    const records = snap.docs.map((d) => d.data());
    return { status: 200, json: { records, count: records.length } };
  }

  if (head === "records" && parts.length === 2) {
    if (!ID_RE.test(a)) return bad("not a ledger id");
    const s = await db.collection(LEDGER).doc(a).get();
    return s.exists ? { status: 200, json: s.data() } : notFound("record");
  }

  if (head === "checkpoints" && parts.length === 1) {
    const limit = intParam(query.limit, 100, 1, MAX_LIMIT);
    if (limit === null) return bad(`limit is 1 to ${MAX_LIMIT}`);
    let q: FirebaseFirestore.Query = db.collection(LEDGER_CHECKPOINTS);
    if (query.after !== undefined && query.after !== "") {
      if (typeof query.after !== "string" || !isDay(query.after)) return bad("after is a day, YYYY-MM-DD");
      q = q.where("id", ">", query.after);
    }
    const snap = await q.orderBy("id", "asc").limit(limit).get();
    const checkpoints = snap.docs.map((d) => publicCheckpoint(d.data() as LedgerCheckpoint));
    return { status: 200, json: { checkpoints, count: checkpoints.length } };
  }

  if (head === "checkpoints" && (parts.length === 2 || (parts.length === 3 && b === "ots"))) {
    if (!isDay(a)) return bad("not a day");
    const s = await db.collection(LEDGER_CHECKPOINTS).doc(a).get();
    if (!s.exists) return notFound("checkpoint");
    const cp = s.data() as LedgerCheckpoint & { otsProof?: string };
    if (parts.length === 2) return { status: 200, json: publicCheckpoint(cp) };
    if (!cp.otsProof) return notFound("stamp");
    return {
      status: 200,
      bytes: new Uint8Array(Buffer.from(cp.otsProof, "base64")),
      contentType: "application/octet-stream",
    };
  }

  if (head === "proof" && parts.length === 2) {
    if (!ID_RE.test(a)) return bad("not a ledger id");
    const rs = await db.collection(LEDGER).doc(a).get();
    if (!rs.exists) return notFound("record");
    const rec = rs.data() as LedgerRecord;
    const cq = await db
      .collection(LEDGER_CHECKPOINTS)
      .where("seq", ">=", rec.seq)
      .orderBy("seq", "asc")
      .limit(1)
      .get();
    if (cq.empty) return { status: 404, json: { error: "not sealed yet", recordId: a } };
    const cp = cq.docs[0].data() as LedgerCheckpoint;
    const sq = await db
      .collection(LEDGER)
      .where("seq", ">=", rec.seq)
      .where("seq", "<=", cp.seq)
      .orderBy("seq", "asc")
      .get();
    return {
      status: 200,
      json: { recordId: a, checkpoint: publicCheckpoint(cp), segment: sq.docs.map((d) => d.data()) },
    };
  }

  return notFound("route");
}

export { JSON_MAX_AGE };
