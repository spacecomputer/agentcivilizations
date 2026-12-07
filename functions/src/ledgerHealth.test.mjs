// Ledger health: the pure evaluator, backup freshness, and buildHealth
// against the in-memory Firestore. Every name is fictional.
// Usage: node functions/src/ledgerHealth.test.mjs
import assert from "node:assert/strict";
import {
  evaluateLedgerHealth,
  backupFreshness,
  BACKUP_STALE_HOURS,
  SEAL_GRACE_MINUTES,
  SEAL_JOB_MINUTE,
} from "../lib-modules/ledgerHealth.js";
import { buildHealth, healthHttpStatus } from "../lib-modules/health.js";
import { fakeFirestore } from "./__fixtures__/fakeFirestore.mjs";

const T = (s) => Date.parse(s);
const codes = (h) => h.alerts.map((a) => a.code);
const base = (over = {}) => ({
  enabled: true,
  head: { seq: 2, headHash: "h2", recordedAt: "2026-12-01T10:00:00.000Z" },
  lastRecord: { seq: 2, contentHash: "h2", recordedAt: "2026-12-01T10:00:00.000Z" },
  lastCheckpoint: { id: "2026-12-01", seq: 2, computedAt: "2026-12-02T00:25:05.000Z" },
  firstUnsealed: null,
  recentCheckpoints: [
    { id: "2026-12-01", computedAt: "2026-12-02T00:25:05.000Z", otsProof: true, otsStampedAt: "2026-12-02T00:25:30.000Z", otsBitcoinBlockHeight: 900000 },
  ],
  lastSealRun: { at: "2026-12-02T00:25:00.000Z", sealed: ["2026-12-01"] },
  ...over,
});
const now = T("2026-12-02T12:00:00Z");

// off, empty, ok
let h = evaluateLedgerHealth(base({ enabled: false }), now);
assert.equal(h.status, "off");
assert.deepEqual(h.alerts, []);
h = evaluateLedgerHealth(base({ head: null, lastRecord: null, lastCheckpoint: null, recentCheckpoints: [], lastSealRun: null }), now);
assert.equal(h.status, "empty");
assert.equal(h.records, 0);
assert.deepEqual(h.alerts, []);
h = evaluateLedgerHealth(base(), now);
assert.equal(h.status, "ok");
assert.equal(h.records, 3);
assert.equal(h.unsealedRecords, 0);
assert.equal(h.lastCheckpointDay, "2026-12-01");

// seal-overdue: record on day D 23:50; due D+1 00:25 + 90 minutes = 01:55.
assert.equal(SEAL_JOB_MINUTE + SEAL_GRACE_MINUTES, 115);
const unsealed = base({
  head: { seq: 3, headHash: "h3" },
  lastRecord: { seq: 3, contentHash: "h3", recordedAt: "2026-12-02T23:50:00.000Z" },
  lastCheckpoint: { id: "2026-12-01", seq: 2, computedAt: "2026-12-02T00:25:05.000Z" },
  firstUnsealed: { seq: 3, recordedAt: "2026-12-02T23:50:00.000Z" },
});
const due = T("2026-12-03T01:55:00Z");
h = evaluateLedgerHealth(unsealed, due - 60_000);
assert.ok(!codes(h).includes("seal-overdue"), "one minute before");
assert.equal(h.unsealedRecords, 1);
h = evaluateLedgerHealth(unsealed, due);
assert.ok(!codes(h).includes("seal-overdue"), "exactly at the deadline");
h = evaluateLedgerHealth(unsealed, due + 60_000);
assert.ok(codes(h).includes("seal-overdue"), "one minute after");
assert.equal(h.status, "alert");
assert.equal(h.minutesSealOverdue, 1);
assert.equal(h.alerts[0].severity, "error");
// A day still being written is never overdue.
h = evaluateLedgerHealth(unsealed, T("2026-12-02T23:59:00Z"));
assert.ok(!codes(h).includes("seal-overdue"));
// unsealedRecords arithmetic: several unsealed, none sealed yet.
h = evaluateLedgerHealth(
  base({ lastRecord: { seq: 6, contentHash: "h2", recordedAt: "2026-12-02T01:00:00.000Z" }, head: { seq: 6, headHash: "h2" }, lastCheckpoint: null, recentCheckpoints: [] }),
  now,
);
assert.equal(h.unsealedRecords, 7);
assert.equal(h.records, 7);

// seal-run-failed, and cleared by a later success
const failed = base({ lastSealRun: { at: "2026-12-03T00:25:00.000Z", sealed: [], error: "boom" } });
h = evaluateLedgerHealth(failed, T("2026-12-03T06:00:00Z"));
assert.ok(codes(h).includes("seal-run-failed"));
assert.equal(h.lastSealRunError, "boom");
h = evaluateLedgerHealth(
  base({
    lastSealRun: { at: "2026-12-04T00:25:00.000Z", sealed: ["2026-12-03"] },
    lastCheckpoint: { id: "2026-12-03", seq: 2, computedAt: "2026-12-04T00:25:04.000Z" },
  }),
  T("2026-12-04T06:00:00Z"),
);
assert.ok(!codes(h).includes("seal-run-failed"));
// A failure older than the latest checkpoint is history, not an alert.
h = evaluateLedgerHealth(base({ lastSealRun: { at: "2026-12-02T00:00:00.000Z", sealed: [], error: "old" } }), now);
assert.ok(!codes(h).includes("seal-run-failed"));

// head-mismatch by seq and by hash
h = evaluateLedgerHealth(base({ head: { seq: 1, headHash: "h2" } }), now);
assert.deepEqual(codes(h), ["head-mismatch"]);
h = evaluateLedgerHealth(base({ head: { seq: 2, headHash: "other" } }), now);
assert.deepEqual(codes(h), ["head-mismatch"]);
h = evaluateLedgerHealth(base({ head: null }), now);
assert.deepEqual(codes(h), ["head-mismatch"]);

// ots-missing: 35 h no, 37 h yes
const noProof = (computedAt) => base({ recentCheckpoints: [{ id: "2026-12-01", computedAt, otsProof: false }] });
const c0 = T("2026-12-02T00:25:05Z");
h = evaluateLedgerHealth(noProof("2026-12-02T00:25:05.000Z"), c0 + 35 * 3_600_000);
assert.ok(!codes(h).includes("ots-missing"));
h = evaluateLedgerHealth(noProof("2026-12-02T00:25:05.000Z"), c0 + 37 * 3_600_000);
assert.ok(codes(h).includes("ots-missing"));
assert.deepEqual(h.otsMissingDays, ["2026-12-01"]);

// ots-bitcoin-late is a warning only, and only after 10 days
const stamped = base({
  recentCheckpoints: [{ id: "2026-12-01", computedAt: "2026-12-02T00:25:05.000Z", otsProof: true, otsStampedAt: "2026-12-02T00:25:30.000Z" }],
});
const s0 = T("2026-12-02T00:25:30Z");
h = evaluateLedgerHealth(stamped, s0 + 9 * 86_400_000);
assert.ok(!codes(h).includes("ots-bitcoin-late"));
h = evaluateLedgerHealth(stamped, s0 + 11 * 86_400_000);
assert.deepEqual(codes(h), ["ots-bitcoin-late"]);
assert.equal(h.alerts[0].severity, "warn");
assert.equal(h.status, "ok", "a warning alone is not an alert status");

// backupFreshness
const bn = T("2026-12-05T12:00:00Z");
const ago = (hrs) => new Date(bn - hrs * 3_600_000).toISOString();
assert.equal(BACKUP_STALE_HOURS, 30);
assert.deepEqual(backupFreshness(null, bn, 0), { lastBackupAt: null, ageHours: null, stale: false });
assert.equal(backupFreshness(null, bn, 3).stale, true);
assert.equal(backupFreshness(ago(29.9), bn, 3).stale, false);
assert.equal(backupFreshness(ago(30.1), bn, 3).stale, true);
assert.equal(backupFreshness(ago(30.1), bn, 0).stale, false, "nothing irreplaceable yet");
assert.equal(backupFreshness(ago(29.9), bn, 3).ageHours, 29.9);

// buildHealth against an in-memory Firestore
const nowIso = "2026-12-02T12:00:00.000Z";
function seededDb({ ledger = true, runs = true } = {}) {
  const db = fakeFirestore();
  if (runs) {
    db._seed("scanRuns", "r1", {
      startedAt: "2026-12-02T11:40:00.000Z",
      finishedAt: "2026-12-02T11:45:00.000Z",
      status: "ok",
      classifierModel: "m",
      itemsConsidered: 10,
      itemsUnclassified: 0,
    });
  }
  if (ledger) {
    db._seed("ledger", "rec0", { seq: 0, contentHash: "h0", recordedAt: "2026-12-01T10:00:00.000Z" });
    db._seed("ledgerHead", "main", { seq: 0, headHash: "h0", recordedAt: "2026-12-01T10:00:00.000Z" });
    db._seed("ledgerCheckpoints", "2026-12-01", {
      id: "2026-12-01", seq: 0, computedAt: "2026-12-02T00:25:05.000Z", otsProof: "AAAA", otsStampedAt: "2026-12-02T00:25:30.000Z",
    });
    db._seed("backups", "last", { finishedAt: "2026-12-02T02:40:00.000Z" });
  }
  return db;
}

// Off: the pipeline answer is unchanged and the ledger is off.
let db = seededDb({ ledger: false });
let b = await buildHealth(nowIso, { db, ledgerEnabled: false });
assert.equal(b.status, "running");
assert.equal(b.ledger.status, "off");
assert.deepEqual(b.alerts, []);
assert.equal(healthHttpStatus(b), 200);
const pipelineOff = { status: b.status, note: b.note };

// Healthy ledger: pipeline status identical to the off case.
db = seededDb();
b = await buildHealth(nowIso, { db, ledgerEnabled: true });
assert.equal(b.ledger.status, "ok");
assert.equal(b.backup.stale, false);
assert.deepEqual(b.alerts, []);
assert.equal(b.status, pipelineOff.status);
assert.equal(b.note, pipelineOff.note);
assert.equal(healthHttpStatus(b), 200);

// One error alert (head mismatch) on a healthy pipeline: 503, named.
db = seededDb();
db._seed("ledgerHead", "main", { seq: 5, headHash: "zz" });
b = await buildHealth(nowIso, { db, ledgerEnabled: true });
assert.equal(b.status, "running", "the pipeline status is not touched");
assert.deepEqual(b.alerts, ["ledger:head-mismatch"]);
assert.equal(healthHttpStatus(b), 503);

// Warn alerts only: 200, and not listed in alerts[].
db = seededDb();
db._seed("ledgerCheckpoints", "2026-12-01", {
  id: "2026-12-01", seq: 0, computedAt: "2026-11-01T00:25:05.000Z", otsProof: "AAAA", otsStampedAt: "2026-11-01T00:25:30.000Z",
});
b = await buildHealth(nowIso, { db, ledgerEnabled: true });
assert.deepEqual(b.ledger.alerts.map((a) => a.code), ["ots-bitcoin-late"]);
assert.deepEqual(b.alerts, []);
assert.equal(healthHttpStatus(b), 200);

// Stale backup with records: error alert.
db = seededDb();
db._seed("backups", "last", { finishedAt: "2026-11-30T02:40:00.000Z" });
b = await buildHealth(nowIso, { db, ledgerEnabled: true });
assert.deepEqual(b.alerts, ["backup:stale"]);
assert.equal(healthHttpStatus(b), 503);

// An unreadable ledger is an error alert; a failing pipeline stays 503 as before.
db = seededDb();
const real = db.collection;
db.collection = (n) => {
  if (n === "ledgerHead") throw new Error("permission denied");
  return real(n);
};
b = await buildHealth(nowIso, { db, ledgerEnabled: true });
assert.deepEqual(b.alerts, ["ledger:ledger-unreadable"]);
assert.equal(healthHttpStatus(b), 503);
assert.equal(healthHttpStatus({ status: "scans-stalled", alerts: [] }), 503);
assert.equal(healthHttpStatus({ status: "opening", alerts: [] }), 200);

console.log("ledgerHealth.test: ALL PASS");
