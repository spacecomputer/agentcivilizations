// The backup never sends an empty collection list and never includes the
// removable-text store. Usage: node functions/src/backup.test.mjs
import assert from "node:assert/strict";
import { pickCollections, backupPrefix, BACKUP_EXCLUDED } from "../lib-modules/backup.js";

assert.deepEqual(pickCollections(["roots", "events", "ledgerReveals", "ledger"]), ["events", "ledger", "roots"]);
assert.ok(BACKUP_EXCLUDED.includes("ledgerReveals"));
assert.throws(() => pickCollections([]), /empty list/);
assert.throws(() => pickCollections(["ledgerReveals"]), /empty list/, "only-excluded is empty too");
// Pattern and allow-list: a differently named cleartext store stays out too.
assert.deepEqual(
  pickCollections(["events", "roots", "ledger", "ledgerHead", "ledgerCheckpoints", "ledgerReveals", "ledgerRevealsStaging", "ledgerDrafts", "LedgerReveals2", "hackDrafts", "pendingReveal", "pending", "civilizations", "ledgerRuns"]),
  ["civilizations", "events", "ledger", "ledgerCheckpoints", "ledgerHead", "ledgerRuns", "pending", "roots"],
);
assert.throws(() => pickCollections(["ledgerRevealsStaging", "ledgerDrafts"]), /empty list/);
assert.equal(backupPrefix("2026-12-06"), "gs://agent-civilizations-firestore-backups/2026-12-06");
assert.throws(() => backupPrefix("../x"), /bad day/);
console.log("backup.test: ALL PASS");
