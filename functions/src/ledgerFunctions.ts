// Deployed entry points for the ledger. index.ts calls buildLedgerFunctions()
// only when LEDGER_ENABLED is true, so with the switch off none of these
// exist as functions and a deploy creates nothing.
//
// Invocation policy (see the note in index.ts): the one route that is public
// is read-only. Anything that writes is invoker: "private".

import { onSchedule } from "firebase-functions/v2/scheduler";
import { onRequest } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import {
  LEDGER_ENABLED,
  JSON_MAX_AGE,
  handleLedgerRead,
  sealLedgerDay,
  sealLedgerPending,
  anchorLedgerCheckpoint,
  stampMissingLedger,
  upgradeLedgerProofs,
} from "./ledger.js";

export interface SealRunDeps {
  db?: FirebaseFirestore.Firestore;
  now?: () => Date;
  seal?: () => Promise<string[]>;
  anchor?: (day: string) => Promise<void>;
  stampMissing?: () => Promise<unknown>;
}

/**
 * The body of nightlyLedgerSeal. Records its outcome in ledgerRuns/last (not
 * a ledger write) so the health route can say a seal failed, then rethrows so
 * the scheduler also sees the failure. Stamp failures are not seal failures:
 * they are retried tomorrow and surface as ots-missing if they persist.
 */
export async function runNightlyLedgerSeal(deps: SealRunDeps = {}): Promise<void> {
  const db = deps.db ?? getFirestore();
  const run: { at: string; sealed: string[]; otsFailed: string[]; error?: string } = {
    at: (deps.now ? deps.now() : new Date()).toISOString(),
    sealed: [],
    otsFailed: [],
  };
  try {
    run.sealed = await (deps.seal ?? sealLedgerPending)();
    console.log("ledger sealed", run.sealed);
    for (const day of run.sealed) {
      try {
        await (deps.anchor ?? anchorLedgerCheckpoint)(day);
      } catch (err) {
        run.otsFailed.push(day);
        console.warn("ledger ots anchor failed", day, err);
      }
    }
    try {
      console.log("ledger ots retry", await (deps.stampMissing ?? stampMissingLedger)());
    } catch (err) {
      console.warn("ledger ots retry failed", err);
    }
  } catch (err) {
    run.error = String((err as Error)?.message ?? err).slice(0, 300);
    console.error("LEDGER SEAL FAILED", run.error);
    await db.collection("ledgerRuns").doc("last").set(run);
    throw err;
  }
  await db.collection("ledgerRuns").doc("last").set(run);
}

export function buildLedgerFunctions() {
  // Public, read-only. Serves record, checkpoint and proof JSON, never a
  // reveal: the browser reads ledgerReveals/{hex} from Firestore directly.
  const ledgerApi = onRequest(
    { invoker: "public", timeoutSeconds: 60, memory: "256MiB" },
    async (req, res) => {
      if (!LEDGER_ENABLED) {
        res.status(404).json({ error: "not found" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.set("Allow", "GET, HEAD").status(405).json({ error: "read-only" });
        return;
      }
      const out = await handleLedgerRead(getFirestore(), req.path, req.query as Record<string, unknown>);
      if (out.status === 200) res.set("Cache-Control", JSON_MAX_AGE);
      res.set("X-Content-Type-Options", "nosniff");
      res.status(out.status);
      if (out.bytes) {
        res.set("Content-Type", out.contentType ?? "application/octet-stream").send(Buffer.from(out.bytes));
      } else {
        res.json(out.json);
      }
    },
  );

  // 00:25 UTC: after nightlyRoot (00:15), and after the 23:55-00:20 window in
  // which mintRecord refuses records. Seals every finished day not yet sealed,
  // oldest first, stamps the new checkpoints, and retries any unstamped one.
  const nightlyLedgerSeal = onSchedule(
    { schedule: "25 0 * * *", timeZone: "UTC", timeoutSeconds: 300 },
    async () => {
      await runNightlyLedgerSeal();
    },
  );

  // Weekly, Wednesday 06:30 UTC (after upgradeOtsProofs at 06:00).
  const upgradeLedgerOts = onSchedule(
    { schedule: "30 6 * * 3", timeZone: "UTC", timeoutSeconds: 540, memory: "512MiB" },
    async () => {
      console.log("ledger ots upgrade", await upgradeLedgerProofs());
    },
  );

  // Manual seal. Writes, so private. Requires an explicit completed day.
  const sealLedgerDayManual = onRequest({ invoker: "private", timeoutSeconds: 120 }, async (req, res) => {
    if (!LEDGER_ENABLED) {
      res.status(404).json({ error: "not found" });
      return;
    }
    const day = String(req.query.day ?? "");
    try {
      const sealed = await sealLedgerDay(day);
      res.json({ ok: true, day, sealed, ...(!sealed && { note: "no records that day; an empty day has no checkpoint" }) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  return { ledgerApi, nightlyLedgerSeal, upgradeLedgerOts, sealLedgerDayManual };
}
