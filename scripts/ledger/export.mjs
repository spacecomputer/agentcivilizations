#!/usr/bin/env node
// Read-only: copy the ledger out of a Firestore target into two local files, so
// the verifier and the dry runs can work from files.
//
//   node scripts/ledger/export.mjs --out private/export --emulator localhost:8080
//   node scripts/ledger/export.mjs --out private/export --project <id>
//   node scripts/ledger/export.mjs --out "$RUNNER_TEMP/x" --project <id> --reveals-only
//
// writes <out>/ledger.json   {records, checkpoints, head}   public data
//        <out>/reveals.json  [ ledgerReveals documents ]     CLEARTEXT: keep it private
// --reveals-only writes just reveals.json (what scripts/check-out.mjs needs to leak-check a build
// when the pages are public) and reads nothing else; ledger.json is not written.
// This tool never writes to Firestore. Exit codes: 0 done, 1 failed, 64 usage.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError, assertPrivatePath, openDb, parseArgs, resolveTarget, run } from "./lib.mjs";

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) {
    console.log("usage: export.mjs --out <dir> (--emulator host:port | --project <id>) [--reveals-only]");
    return 0;
  }
  const args = parseArgs(argv, { values: ["out", "emulator", "project"], booleans: ["reveals-only"] });
  if (!args.out) throw new UsageError("--out is required");
  assertPrivatePath(args.out, "--out"); // reveals.json is cleartext
  const target = resolveTarget(args);
  if (target.mode === "none") throw new UsageError("name a target: --emulator host:port or --project <id>");
  const db = await openDb(target);
  const all = async (c) => (await db.collection(c).get()).docs.map((d) => d.data());
  if (args["reveals-only"]) {
    const only = await all("ledgerReveals");
    mkdirSync(args.out, { recursive: true, mode: 0o700 });
    writeFileSync(join(args.out, "reveals.json"), JSON.stringify(only, null, 2), { mode: 0o600 });
    console.log(`exported ${only.length} reveals (only) to ${args.out}`);
    return 0;
  }
  const records = (await all("ledger")).sort((a, b) => a.seq - b.seq);
  const checkpoints = (await all("ledgerCheckpoints")).sort((a, b) => (a.id < b.id ? -1 : 1));
  const head = (await db.collection("ledgerHead").doc("main").get()).data() ?? null;
  const reveals = await all("ledgerReveals");
  mkdirSync(args.out, { recursive: true, mode: 0o700 });
  writeFileSync(join(args.out, "ledger.json"), JSON.stringify({ records, checkpoints, head }, null, 2));
  writeFileSync(join(args.out, "reveals.json"), JSON.stringify(reveals, null, 2), { mode: 0o600 });
  console.log(`exported ${records.length} records, ${checkpoints.length} checkpoints, ${reveals.length} reveals to ${args.out}`);
  return 0;
}
run(main);
