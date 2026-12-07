// Whether the hack ledger is still being sealed and stamped, said out loud.
//
// The ledger can fail the same quiet way the register did on 2026-09-07: it
// stays perfectly verifiable while it has stopped working. A seal job that
// fails leaves records unsealed, so "anchored" is false. A stamp that never
// lands leaves a checkpoint with no outside witness. A head that disagrees
// with the last record makes every mint refuse. A backup that stopped is the
// only copy of irreplaceable data going stale. None of these show up in a
// hash check, so each has a named alert here.
//
// evaluateLedgerHealth is pure (state in, alerts out) so it is tested with a
// fixed clock. readLedgerHealthInput does the reads: all single-field queries
// on automatic indexes, so firestore.indexes.json does not change.

import { getFirestore } from "firebase-admin/firestore";
import { LEDGER_ENABLED, LEDGER, LEDGER_HEAD, LEDGER_CHECKPOINTS } from "./ledger.js";

/** The nightly seal runs at 00:25 UTC. */
export const SEAL_JOB_MINUTE = 25;
/** A sealed-by deadline: the job's minute plus this much slack. */
export const SEAL_GRACE_MINUTES = 90;
/** A checkpoint with no OpenTimestamps stamp this long after sealing is a fault. */
export const OTS_STAMP_STALE_HOURS = 36;
/** A stamp with no Bitcoin attestation this long after stamping is late (warn only). */
export const OTS_BITCOIN_LATE_DAYS = 10;
/** The nightly backup runs at 02:30 UTC; a night missed is visible after this. */
export const BACKUP_STALE_HOURS = 30;

export type LedgerAlertCode =
  | "head-mismatch"
  | "seal-overdue"
  | "seal-run-failed"
  | "ots-missing"
  | "ots-bitcoin-late"
  | "ledger-unreadable";

export interface LedgerAlert {
  code: LedgerAlertCode;
  severity: "error" | "warn";
  detail: string;
}

export interface LedgerHealthInput {
  enabled: boolean;
  head: { seq: number; headHash: string; recordedAt?: string } | null;
  lastRecord: { seq: number; contentHash: string; recordedAt: string } | null;
  lastCheckpoint: { id: string; seq: number; computedAt: string } | null;
  /** The oldest record after the last checkpoint, if any. */
  firstUnsealed: { seq: number; recordedAt: string } | null;
  recentCheckpoints: Array<{
    id: string;
    computedAt: string;
    otsProof: boolean;
    otsStampedAt?: string;
    otsBitcoinBlockHeight?: number;
  }>;
  /** ledgerRuns/last, written by every run of the nightly seal. */
  lastSealRun: { at: string; sealed: string[]; error?: string } | null;
}

export interface LedgerHealth {
  enabled: boolean;
  status: "off" | "empty" | "ok" | "alert";
  records: number;
  headSeq: number | null;
  headRecordedAt: string | null;
  lastCheckpointDay: string | null;
  lastCheckpointSeq: number | null;
  unsealedRecords: number;
  minutesSealOverdue: number | null;
  otsMissingDays: string[];
  otsBitcoinPendingDays: string[];
  lastSealRunAt: string | null;
  lastSealRunError: string | null;
  alerts: LedgerAlert[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function blank(enabled: boolean, status: LedgerHealth["status"]): LedgerHealth {
  return {
    enabled,
    status,
    records: 0,
    headSeq: null,
    headRecordedAt: null,
    lastCheckpointDay: null,
    lastCheckpointSeq: null,
    unsealedRecords: 0,
    minutesSealOverdue: null,
    otsMissingDays: [],
    otsBitcoinPendingDays: [],
    lastSealRunAt: null,
    lastSealRunError: null,
    alerts: [],
  };
}

/** The state to report when the ledger cannot be read at all. */
export function unreadableLedger(enabled: boolean, err: unknown): LedgerHealth {
  if (!enabled) return blank(false, "off");
  const h = blank(true, "alert");
  h.alerts.push({
    code: "ledger-unreadable",
    severity: "error",
    detail: `the ledger could not be read: ${String((err as Error)?.message ?? err).slice(0, 200)}`,
  });
  return h;
}

/** Pure. `nowMs` is passed in so a test can fix the clock. */
export function evaluateLedgerHealth(i: LedgerHealthInput, nowMs: number): LedgerHealth {
  if (!i.enabled) return blank(false, "off");
  if (!i.head && !i.lastRecord) {
    const h = blank(true, "empty");
    h.lastSealRunAt = i.lastSealRun?.at ?? null;
    h.lastSealRunError = i.lastSealRun?.error ?? null;
    return h;
  }

  const alerts: LedgerAlert[] = [];
  const records = i.lastRecord ? i.lastRecord.seq + 1 : 0;
  const sealedThrough = i.lastCheckpoint ? i.lastCheckpoint.seq : -1;
  const unsealedRecords = i.lastRecord ? Math.max(0, i.lastRecord.seq - sealedThrough) : 0;

  if (!i.head || !i.lastRecord || i.head.seq !== i.lastRecord.seq || i.head.headHash !== i.lastRecord.contentHash) {
    alerts.push({
      code: "head-mismatch",
      severity: "error",
      detail: `ledgerHead/main (seq ${i.head ? i.head.seq : "missing"}) disagrees with the last record (seq ${
        i.lastRecord ? i.lastRecord.seq : "missing"
      }); every mint refuses until this is resolved`,
    });
  }

  let minutesSealOverdue: number | null = null;
  if (i.firstUnsealed) {
    const day = i.firstUnsealed.recordedAt.slice(0, 10);
    const dueMs = Date.parse(`${day}T00:00:00Z`) + DAY + (SEAL_JOB_MINUTE + SEAL_GRACE_MINUTES) * MIN;
    if (nowMs > dueMs) {
      minutesSealOverdue = Math.round((nowMs - dueMs) / MIN);
      alerts.push({
        code: "seal-overdue",
        severity: "error",
        detail: `${day} should have been sealed by ${new Date(dueMs).toISOString()}; ${unsealedRecords} record(s) are unsealed, ${minutesSealOverdue} minutes past the deadline`,
      });
    }
  }

  const run = i.lastSealRun;
  if (run?.error && (!i.lastCheckpoint || run.at >= i.lastCheckpoint.computedAt)) {
    alerts.push({
      code: "seal-run-failed",
      severity: "error",
      detail: `the nightly seal failed at ${run.at}: ${run.error}`,
    });
  }

  const otsMissingDays: string[] = [];
  const otsBitcoinPendingDays: string[] = [];
  for (const c of i.recentCheckpoints) {
    if (!c.otsProof) {
      if (nowMs - Date.parse(c.computedAt) > OTS_STAMP_STALE_HOURS * HOUR) otsMissingDays.push(c.id);
    } else if (!c.otsBitcoinBlockHeight) {
      const stamped = Date.parse(c.otsStampedAt ?? c.computedAt);
      if (nowMs - stamped > OTS_BITCOIN_LATE_DAYS * DAY) otsBitcoinPendingDays.push(c.id);
    }
  }
  if (otsMissingDays.length) {
    alerts.push({
      code: "ots-missing",
      severity: "error",
      detail: `no OpenTimestamps stamp more than ${OTS_STAMP_STALE_HOURS} hours after sealing: ${otsMissingDays.join(", ")}`,
    });
  }
  if (otsBitcoinPendingDays.length) {
    alerts.push({
      code: "ots-bitcoin-late",
      severity: "warn",
      detail: `stamped more than ${OTS_BITCOIN_LATE_DAYS} days ago with no Bitcoin attestation yet: ${otsBitcoinPendingDays.join(", ")}`,
    });
  }

  return {
    enabled: true,
    status: alerts.some((a) => a.severity === "error") ? "alert" : "ok",
    records,
    headSeq: i.head ? i.head.seq : null,
    headRecordedAt: i.head?.recordedAt ?? i.lastRecord?.recordedAt ?? null,
    lastCheckpointDay: i.lastCheckpoint?.id ?? null,
    lastCheckpointSeq: i.lastCheckpoint?.seq ?? null,
    unsealedRecords,
    minutesSealOverdue,
    otsMissingDays,
    otsBitcoinPendingDays,
    lastSealRunAt: run?.at ?? null,
    lastSealRunError: run?.error ?? null,
    alerts,
  };
}

export interface BackupFreshness {
  lastBackupAt: string | null;
  ageHours: number | null;
  stale: boolean;
}

/**
 * A backup is stale when none has finished, or the last one is older than
 * BACKUP_STALE_HOURS. While the ledger has no records there is nothing
 * irreplaceable to lose, so a first deploy never alerts.
 */
export function backupFreshness(lastBackupAt: string | null, nowMs: number, ledgerRecords: number): BackupFreshness {
  const t = lastBackupAt ? Date.parse(lastBackupAt) : NaN;
  const ageHours = Number.isFinite(t) ? Math.round(((nowMs - t) / HOUR) * 10) / 10 : null;
  const exactAgeHours = Number.isFinite(t) ? (nowMs - t) / HOUR : null;
  const stale = ledgerRecords > 0 && (exactAgeHours === null || exactAgeHours > BACKUP_STALE_HOURS);
  return { lastBackupAt, ageHours, stale };
}

type Db = FirebaseFirestore.Firestore;

/** Read everything evaluateLedgerHealth needs. Throws if the ledger cannot be read. */
export async function readLedgerHealthInput(
  db: Db = getFirestore(),
  enabled: boolean = LEDGER_ENABLED,
): Promise<LedgerHealthInput> {
  const [headSnap, lastQ, cpQ, runSnap] = await Promise.all([
    db.collection(LEDGER_HEAD).doc("main").get(),
    db.collection(LEDGER).orderBy("seq", "desc").limit(1).get(),
    db.collection(LEDGER_CHECKPOINTS).orderBy("id", "desc").limit(8).get(),
    db.collection("ledgerRuns").doc("last").get(),
  ]);
  const head = headSnap.exists ? (headSnap.data() as LedgerHealthInput["head"]) : null;
  const last = lastQ.empty ? null : (lastQ.docs[0].data() as Record<string, unknown>);
  const cps = cpQ.docs.map((d) => d.data() as Record<string, unknown>);
  const lastCp = cps[0] ?? null;

  const unsealedQ = await db
    .collection(LEDGER)
    .where("seq", ">", lastCp ? (lastCp.seq as number) : -1)
    .orderBy("seq", "asc")
    .limit(1)
    .get();
  const first = unsealedQ.empty ? null : (unsealedQ.docs[0].data() as Record<string, unknown>);

  return {
    enabled,
    head: head ? { seq: head.seq, headHash: head.headHash, recordedAt: head.recordedAt } : null,
    lastRecord: last
      ? { seq: last.seq as number, contentHash: last.contentHash as string, recordedAt: last.recordedAt as string }
      : null,
    lastCheckpoint: lastCp
      ? { id: lastCp.id as string, seq: lastCp.seq as number, computedAt: lastCp.computedAt as string }
      : null,
    firstUnsealed: first ? { seq: first.seq as number, recordedAt: first.recordedAt as string } : null,
    recentCheckpoints: cps.map((c) => ({
      id: c.id as string,
      computedAt: c.computedAt as string,
      otsProof: Boolean(c.otsProof),
      ...(typeof c.otsStampedAt === "string" && { otsStampedAt: c.otsStampedAt }),
      ...(typeof c.otsBitcoinBlockHeight === "number" && { otsBitcoinBlockHeight: c.otsBitcoinBlockHeight }),
    })),
    lastSealRun: runSnap.exists ? (runSnap.data() as LedgerHealthInput["lastSealRun"]) : null,
  };
}
