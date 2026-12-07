// Whether the register is still working, said out loud.
//
// On 2026-09-07 the classifier chain died and the register ingested
// nothing for eight hours. Every surface it has kept looking healthy: the
// masthead reported a sealed day, the catalog reported its files, the
// verifier confirmed every hash. All of that was true and none of it was
// the point — a register that has stopped recording is still perfectly
// verifiable, and verifiability is exactly what makes the failure quiet.
//
// So liveness is published like everything else here. Two thresholds, both
// printed beside the status they produce:
//
//   SCANS STALLED     no scan has finished in SCAN_STALE_MINUTES, which is
//                     three missed windows at a thirty-minute cadence.
//   CLASSIFIER DOWN   scans are finishing and putting items to the models,
//                     but no model has answered in CLASSIFIER_STALE_MINUTES.
//
// The second exists because "promoted nothing" is not a fault on its own:
// a genuinely quiet hour looks the same from outside. What separates them
// is whether a model answered at all, which is why each run records the
// model that did.
//
//   CLASSIFIER DEGRADED  models are answering, but more than
//                        DEGRADED_ABOVE_FRACTION of what scans put to them
//                        in the window went unjudged.
//
// Added in December, after "did a model answer" proved too weak. One model
// answering one batch in four, with the other three refused, kept this
// endpoint at "running" for days while the register recorded nothing — and
// the one model that did answer was returning empty replies that were being
// counted as answers. The share that went unjudged is the honest number.

import { getFirestore } from "firebase-admin/firestore";
import { NOT_RETURNED, UNANSWERED } from "./classify.js";
import {
  evaluateLedgerHealth,
  readLedgerHealthInput,
  backupFreshness,
  unreadableLedger,
  type BackupFreshness,
  type LedgerHealth,
} from "./ledgerHealth.js";
import { LEDGER_ENABLED } from "./ledger.js";

export const SCAN_EVERY_MINUTES = 30;
export const SCAN_STALE_MINUTES = 90;
export const CLASSIFIER_STALE_MINUTES = 180;
export const DEGRADED_ABOVE_FRACTION = 0.5;

export type HealthStatus =
  | "running"
  | "scans-stalled"
  | "classifier-down"
  | "classifier-degraded"
  | "opening";

export interface Health {
  status: HealthStatus;
  checkedAt: string;
  /** Plain words, so the status never needs a lookup table to read. */
  note: string;
  lastScanStartedAt: string | null;
  lastScanFinishedAt: string | null;
  lastScanStatus: string | null;
  minutesSinceScanFinished: number | null;
  /** The last model that actually answered, and when. */
  lastClassifierModel: string | null;
  lastClassifierAt: string | null;
  minutesSinceClassifier: number | null;
  /** Informational only: a quiet window is not a fault. */
  lastEntryRecordedAt: string | null;
  minutesSinceEntry: number | null;
  lastSealedDay: string | null;
  /** When the nightly backup last finished. Informational: it does not change the status. */
  lastBackupAt: string | null;
  /** Over the last CLASSIFIER_STALE_MINUTES: put to the models, and judged by none. */
  windowConsidered: number;
  windowUnclassified: number;
  unclassifiedFraction: number | null;
  /**
   * The backlog as the last finished scan measured it: fresh items waiting
   * after gating and dedupe, how long the oldest has waited, and items that
   * aged out of their feed unjudged in the window. Informational for now —
   * two days of these decide whether the register needs paid capacity.
   */
  backlog: number | null;
  backlogOldestMinutes: number | null;
  itemsLostInWindow: number;
  /** Batches judged by a paid route in the window, and their share. */
  paidBatchesInWindow: number;
  paidShareInWindow: number | null;
  /** The hack ledger: seal, stamp and head state. See ledgerHealth.ts. */
  ledger: LedgerHealth;
  /** Backup freshness. Stale (an error) once the ledger holds records. */
  backup: BackupFreshness;
  /** Open error-level alerts ("ledger:seal-overdue", "backup:stale"). Any one makes the route 503. */
  alerts: string[];
  thresholds: {
    scanEveryMinutes: number;
    scansStalledAfterMinutes: number;
    classifierDownAfterMinutes: number;
    degradedAboveFraction: number;
  };
}

const mins = (from: string | null, now: number): number | null =>
  from ? Math.round((now - Date.parse(from)) / 60_000) : null;

/**
 * Candidates put to the models in the window, and how many no model judged.
 * Pure, so it can be tested without a database.
 */
export function unclassifiedInWindow(
  runs: Array<Record<string, unknown>>,
  now: number,
  windowMinutes = CLASSIFIER_STALE_MINUTES,
): { considered: number; unclassified: number } {
  let considered = 0;
  let unclassified = 0;
  for (const r of runs) {
    if (typeof r.finishedAt !== "string") continue;
    const age = mins(r.finishedAt, now);
    if (age === null || age > windowMinutes) continue;
    const c = typeof r.itemsConsidered === "number" ? r.itemsConsidered : 0;
    if (!c) continue;
    considered += c;
    if (typeof r.itemsUnclassified === "number") {
      unclassified += r.itemsUnclassified;
      continue;
    }
    // Runs recorded before itemsUnclassified existed: recover the count from
    // the drop-reason tally. "failed validation: Required" was how a short
    // answer's padding was labelled then — the not-returned case.
    const reasons = (r.dropReasons ?? {}) as Record<string, unknown>;
    for (const [k, n] of Object.entries(reasons)) {
      if (
        k.startsWith(UNANSWERED) ||
        k.startsWith(NOT_RETURNED) ||
        k.startsWith("classifier output failed validation: Required")
      ) {
        unclassified += Number(n) || 0;
      }
    }
  }
  return { considered, unclassified: Math.min(unclassified, considered) };
}

export interface BuildHealthOptions {
  db?: FirebaseFirestore.Firestore;
  /** Defaults to LEDGER_ENABLED; a parameter so a test can turn it on. */
  ledgerEnabled?: boolean;
}

export async function buildHealth(nowIso?: string, opts: BuildHealthOptions = {}): Promise<Health> {
  const db = opts.db ?? getFirestore();
  const ledgerEnabled = opts.ledgerEnabled ?? LEDGER_ENABLED;
  const now = nowIso ? Date.parse(nowIso) : Date.now();
  const checkedAt = new Date(now).toISOString();

  const [runsSnap, eventSnap, rootSnap, backupSnap] = await Promise.all([
    db.collection("scanRuns").orderBy("startedAt", "desc").limit(20).get(),
    db.collection("events").orderBy("recordedAt", "desc").limit(1).get(),
    db.collection("roots").orderBy("id", "desc").limit(1).get(),
    db.collection("backups").doc("last").get(),
  ]);
  const lastBackupAt = backupSnap.exists ? ((backupSnap.data() as { finishedAt?: string }).finishedAt ?? null) : null;

  const runs = runsSnap.docs.map((d) => d.data() as Record<string, unknown>);
  const finished = runs.filter((r) => typeof r.finishedAt === "string");
  const lastFinished = finished[0] ?? null;
  const lastScanFinishedAt = (lastFinished?.finishedAt as string) ?? null;
  const lastScanStartedAt = (runs[0]?.startedAt as string) ?? null;
  const lastScanStatus = (lastFinished?.status as string) ?? null;

  // The most recent run in which a model actually answered.
  const answered = runs.find((r) => typeof r.classifierModel === "string" && r.classifierModel);
  const lastClassifierModel = (answered?.classifierModel as string) ?? null;
  const lastClassifierAt = (answered?.finishedAt as string) ?? null;

  const lastEntryRecordedAt = eventSnap.empty
    ? null
    : ((eventSnap.docs[0].data() as { recordedAt?: string }).recordedAt ?? null);
  const lastSealedDay = rootSnap.empty ? null : (rootSnap.docs[0].id ?? null);

  const minutesSinceScanFinished = mins(lastScanFinishedAt, now);
  const minutesSinceClassifier = mins(lastClassifierAt, now);
  const minutesSinceEntry = mins(lastEntryRecordedAt, now);

  // Did the register even try? A run that considered nothing cannot
  // implicate the classifier, however long it has been.
  const triedRecently = runs.some(
    (r) =>
      typeof r.finishedAt === "string" &&
      (mins(r.finishedAt as string, now) ?? Infinity) <= CLASSIFIER_STALE_MINUTES &&
      typeof r.itemsConsidered === "number" &&
      (r.itemsConsidered as number) > 0,
  );

  const win = unclassifiedInWindow(runs, now);
  const inWindow = runs.filter(
    (r) => typeof r.finishedAt === "string" && (mins(r.finishedAt as string, now) ?? Infinity) <= CLASSIFIER_STALE_MINUTES,
  );
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const itemsLostInWindow = inWindow.reduce((a, r) => a + num(r.itemsLost), 0);
  const paidBatchesInWindow = inWindow.reduce((a, r) => a + num(r.paidBatches), 0);
  const batchesInWindow = inWindow.reduce(
    (a, r) => a + Object.values((r.routesUsed ?? {}) as Record<string, number>).reduce((x, y) => x + y, 0),
    0,
  );
  const backlog = typeof lastFinished?.backlog === "number" ? (lastFinished.backlog as number) : null;
  const backlogOldestMinutes =
    typeof lastFinished?.backlogOldestMinutes === "number" ? (lastFinished.backlogOldestMinutes as number) : null;
  const unclassifiedFraction = win.considered
    ? Math.round((win.unclassified / win.considered) * 100) / 100
    : null;
  const windowHours = CLASSIFIER_STALE_MINUTES / 60;

  let status: HealthStatus;
  let note: string;
  if (!lastScanFinishedAt) {
    status = "opening";
    note = "No scan has completed yet.";
  } else if ((minutesSinceScanFinished ?? Infinity) > SCAN_STALE_MINUTES) {
    status = "scans-stalled";
    note = `No scan has finished for ${minutesSinceScanFinished} minutes, against a ${SCAN_EVERY_MINUTES}-minute cadence. The pipeline is not running.`;
  } else if (
    triedRecently &&
    (minutesSinceClassifier === null || minutesSinceClassifier > CLASSIFIER_STALE_MINUTES)
  ) {
    status = "classifier-down";
    note = `Scans are finishing and putting items to the models, but no model has answered for ${
      minutesSinceClassifier === null ? "as long as this record goes back" : `${minutesSinceClassifier} minutes`
    }. Nothing new can enter the register until one does.`;
  } else if (unclassifiedFraction !== null && unclassifiedFraction > DEGRADED_ABOVE_FRACTION) {
    status = "classifier-degraded";
    note = `In the last ${windowHours} hours ${win.unclassified} of ${win.considered} candidates put to the models went unjudged (${Math.round(
      unclassifiedFraction * 100,
    )}%). Models are answering some batches and refusing most. What they refuse is retried next scan, but the register is falling behind what it sees.`;
  } else {
    status = "running";
    note = `Last scan finished ${minutesSinceScanFinished} minutes ago${
      lastClassifierModel ? `, classified by ${lastClassifierModel}` : ""
    }${
      unclassifiedFraction === null
        ? ""
        : `; ${Math.round((1 - unclassifiedFraction) * 100)}% of candidates in the last ${windowHours} hours were judged`
    }. A window with no new entries is normal; a window with no answering model is not.`;
  }

  let ledger: LedgerHealth;
  if (!ledgerEnabled) {
    ledger = unreadableLedger(false, null);
  } else {
    try {
      ledger = evaluateLedgerHealth(await readLedgerHealthInput(db, true), now);
    } catch (e) {
      ledger = unreadableLedger(true, e);
    }
  }
  const backup = backupFreshness(lastBackupAt, now, ledger.records);
  const alerts = [
    ...ledger.alerts.filter((a) => a.severity === "error").map((a) => `ledger:${a.code}`),
    ...(backup.stale ? ["backup:stale"] : []),
  ];

  return {
    status,
    checkedAt,
    note,
    lastScanStartedAt,
    lastScanFinishedAt,
    lastScanStatus,
    minutesSinceScanFinished,
    lastClassifierModel,
    lastClassifierAt,
    minutesSinceClassifier,
    lastEntryRecordedAt,
    minutesSinceEntry,
    lastSealedDay,
    lastBackupAt,
    windowConsidered: win.considered,
    windowUnclassified: win.unclassified,
    unclassifiedFraction,
    backlog,
    backlogOldestMinutes,
    itemsLostInWindow,
    paidBatchesInWindow,
    paidShareInWindow: batchesInWindow ? Math.round((paidBatchesInWindow / batchesInWindow) * 100) / 100 : null,
    ledger,
    backup,
    alerts,
    thresholds: {
      scanEveryMinutes: SCAN_EVERY_MINUTES,
      scansStalledAfterMinutes: SCAN_STALE_MINUTES,
      classifierDownAfterMinutes: CLASSIFIER_STALE_MINUTES,
      degradedAboveFraction: DEGRADED_ABOVE_FRACTION,
    },
  };
}

/**
 * The HTTP status for the health route. The pipeline decides as before;
 * any open error alert turns a healthy pipeline into a 503 as well, because a
 * monitor that only reads status codes must still hear about the ledger.
 * Warnings alone stay 200.
 */
export function healthHttpStatus(h: Pick<Health, "status" | "alerts">): number {
  const pipelineOk = h.status === "running" || h.status === "opening";
  return pipelineOk && h.alerts.length === 0 ? 200 : 503;
}

/**
 * What the watchdog says. The pipeline line is unchanged; each error alert
 * is its own ERROR line with a fixed marker a log-based alert can match.
 */
export function reportHealth(
  h: Health,
  log: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void } = console,
): void {
  if (h.status === "running" || h.status === "opening") {
    log.log("register healthy", JSON.stringify(h));
  } else {
    log.error(`REGISTER UNHEALTHY ${h.status}: ${h.note}`, JSON.stringify(h));
  }
  for (const a of h.ledger.alerts) {
    if (a.severity === "error") log.error(`LEDGER UNHEALTHY ${a.code}: ${a.detail}`, JSON.stringify(h.ledger));
  }
  if (h.backup.stale) {
    log.error(`BACKUP STALE: last backup ${h.backup.lastBackupAt ?? "never"}`, JSON.stringify(h.backup));
  }
}
