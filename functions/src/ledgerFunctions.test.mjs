// The nightly seal records its outcome in ledgerRuns/last. Fictional data.
// Usage: node functions/src/ledgerFunctions.test.mjs
import assert from "node:assert/strict";
import { runNightlyLedgerSeal } from "../lib-modules/ledgerFunctions.js";
import { fakeFirestore } from "./__fixtures__/fakeFirestore.mjs";

const lines = { error: [], warn: [] };
const orig = { error: console.error, warn: console.warn, log: console.log };
console.error = (...a) => lines.error.push(String(a[0]));
console.warn = (...a) => lines.warn.push(String(a[0]));
console.log = () => {};
try {
  const now = () => new Date("2026-12-03T00:25:00.000Z");

  // Success: the run is recorded, no error.
  let db = fakeFirestore();
  const anchored = [];
  await runNightlyLedgerSeal({
    db, now,
    seal: async () => ["2026-12-02"],
    anchor: async (d) => void anchored.push(d),
    stampMissing: async () => ({ attempted: 0, stamped: 0 }),
  });
  let last = db._dump("ledgerRuns")[0];
  assert.equal(last.id, "last");
  assert.deepEqual(last.sealed, ["2026-12-02"]);
  assert.equal(last.error, undefined);
  assert.deepEqual(anchored, ["2026-12-02"]);
  assert.deepEqual(lines.error, []);

  // An anchor failure is not a seal failure: no error, day listed in otsFailed.
  db = fakeFirestore();
  await runNightlyLedgerSeal({
    db, now,
    seal: async () => ["2026-12-02"],
    anchor: async () => { throw new Error("calendar down"); },
    stampMissing: async () => { throw new Error("calendar down"); },
  });
  last = db._dump("ledgerRuns")[0];
  assert.equal(last.error, undefined);
  assert.deepEqual(last.otsFailed, ["2026-12-02"]);
  assert.deepEqual(lines.error, []);

  // sealLedgerPending throws: error recorded, LEDGER SEAL FAILED logged, rethrown.
  db = fakeFirestore();
  await assert.rejects(
    runNightlyLedgerSeal({ db, now, seal: async () => { throw new Error("corrupt: head disagrees"); } }),
    /corrupt: head disagrees/,
  );
  last = db._dump("ledgerRuns")[0];
  assert.equal(last.error, "corrupt: head disagrees");
  assert.deepEqual(last.sealed, []);
  assert.equal(lines.error.length, 1);
  assert.match(lines.error[0], /^LEDGER SEAL FAILED/);
  // Only ledgerRuns was written: the run record is not a ledger write.
  assert.deepEqual(db._touched(), ["ledgerRuns"]);
} finally {
  Object.assign(console, orig);
}
console.log("ledgerFunctions.test: ALL PASS");
