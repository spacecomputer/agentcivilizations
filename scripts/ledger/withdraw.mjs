#!/usr/bin/env node
// Take cleartext out of the ledger: delete reveal documents, then mint a
// `withdrawal` record that says so. Run by the owner, on a laptop.
//
//   FULL (default)   delete the reveals, then mint the withdrawal record
//     withdraw.mjs --record hk_<id> --fields /victimC,/titleC --basis legal [target]
//   EMERGENCY        delete the reveals ONLY; mint the record later, from a laptop
//     withdraw.mjs --emergency (--record hk_<id> --fields /victimC | --c c1:<hex>[,c1:<hex>]) [target]
//   REPLAY           after a restore: delete every reveal that a withdrawal record names
//     withdraw.mjs --replay [--restore-from private/ledger-reveals] [target]
//
// Why REPLAY exists. Backups are kept a year but exclude `ledgerReveals` (see
// functions/src/backup.ts), so a restore brings the chain back WITHOUT cleartext.
// If the cleartext is then re-imported from a copy (--restore-from), anything that
// was withdrawn in the meantime must not come back. The withdrawal records are in
// the chain, so they are the list: replay deletes every matching reveal document
// (and, with --restore-from, refuses to re-import one). Run it after EVERY restore,
// and after anything that puts reveals back.
//
// Until the withdrawal record exists a deleted reveal shows as `unrevealed` (a
// warning) in `verify --reveals`; once it exists the status is `withdrawn`.
//
// DRY RUN by default (reads the target if one is named, writes nothing). A real run
// needs --write AND --emulator host:port or --project <id>; production needs
// --i-am-the-owner-minting-to-production as well. --basis is legal|privacy|copyright|editorial.
//
// Exit codes: 0 done, 1 refused or failed, 64 usage.

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { collectStrings } from "../leak-scan.mjs";
import {
  C_RE, DEFAULT_PRIVATE_DIR, assertPrivatePath, filesHolding, PROD_FLAG, UsageError, hexOf, loadBackend, openDb, parseArgs,
  readJsonFile, resolveNow, resolveTarget, run, snapshotToFake,
} from "./lib.mjs";

const BASES = ["legal", "privacy", "copyright", "editorial"];
const HELP = `usage: withdraw.mjs (--record <id> --fields <p,p> --basis <b> | --emergency (--record <id> --fields <p,p> | --c <c,c>) | --replay [--restore-from <dir>])
                 [--write (--emulator host:port | --project <id> [--${PROD_FLAG}])] [--ledger-file <bundle.json>]
                 [--policy <file>] [--now <ISO>] [--private-dir <dir>]
`;

const list = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const args = parseArgs(argv, {
    values: ["record", "fields", "c", "basis", "restore-from", "emulator", "project", "ledger-file", "policy", "now", "private-dir"],
    booleans: ["write", "emergency", "replay", PROD_FLAG],
  });
  const target = resolveTarget(args);
  const now = resolveNow(args, target);
  if (args.emergency && args.replay) throw new UsageError("--emergency and --replay are different modes");
  if (args["restore-from"] && !args.replay) throw new UsageError("--restore-from belongs to --replay");
  if (args.policy && target.write && target.mode !== "emulator") throw new UsageError("--policy is for dry runs and the emulator only");
  if (args["ledger-file"] && (target.write || args.replay)) throw new UsageError("--ledger-file is for a dry run of a withdrawal only");
  if (args["private-dir"]) assertPrivatePath(args["private-dir"], "--private-dir");
  const privRoot = args["private-dir"] ?? DEFAULT_PRIVATE_DIR;
  const privDir = join(privRoot, "ledger-reveals");

  const { backend, verify } = await loadBackend();
  const realDb = target.mode !== "none" ? await openDb(target) : null;
  const bundle = args["ledger-file"] ? readJsonFile(args["ledger-file"], "ledger bundle") : null;
  // The state the mint reads: the real db when writing, else an in-memory copy.
  const chainDb = target.write ? realDb : await snapshotToFake(realDb, bundle);
  const verb = target.write ? "" : "WOULD ";

  // The cleartext of what is about to be withdrawn, from the live reveal and the local copy, so that
  // afterwards we can say which other files under private/ (drafts, exports, dry-run scratch) still hold it.
  const cleartextOf = async (cs) => {
    const vals = new Set();
    for (const c of cs) {
      if (realDb) {
        const d = (await realDb.collection("ledgerReveals").doc(hexOf(c)).get()).data();
        if (d) collectStrings(d.value, undefined, vals);
      }
      const local = join(privDir, `${hexOf(c)}.json`);
      if (existsSync(local)) {
        try {
          collectStrings(JSON.parse(readFileSync(local, "utf8")).value, undefined, vals);
        } catch {
          // an unreadable copy is removed below regardless
        }
      }
    }
    return vals;
  };
  /** Files under private/ that still hold any of `vals`, apart from the local reveal copies this run removes. */
  const residue = (vals, cs) => filesHolding(privRoot, vals, cs.map((c) => join("ledger-reveals", `${hexOf(c)}.json`)));
  const reportResidue = (vals, cs) => {
    const left = residue(vals, cs);
    if (left.length === 0) {
      console.log(`CHECKED  no other file under ${privRoot} holds the withdrawn text`);
      return;
    }
    console.log(`WARNING  ${left.length} file(s) under ${privRoot} ${target.write ? "still hold" : "would still hold"} the withdrawn text. Delete or re-export them, and any Time Machine or cloud copy:`);
    for (const f of left) console.log(`    ${join(privRoot, f)}`);
  };
  const revealExists = async (c) => (realDb ? (await realDb.collection("ledgerReveals").doc(hexOf(c)).get()).exists : null);

  // ------------------------------------------------------------ replay
  if (args.replay) {
    if (!realDb) throw new UsageError("--replay needs a target to read: --emulator host:port or --project <id>");
    const wds = (await realDb.collection("ledger").where("kind", "==", "withdrawal").get()).docs.map((d) => d.data());
    const withdrawn = new Map(); // c -> withdrawal record id
    for (const w of wds) for (const x of w.withdraws ?? []) withdrawn.set(x.c, w.id);
    console.log(`${wds.length} withdrawal record(s) name ${withdrawn.size} commitment(s)`);

    let restored = 0, skipped = 0;
    if (args["restore-from"]) {
      if (!existsSync(args["restore-from"])) throw new UsageError(`--restore-from ${args["restore-from"]} does not exist`);
      for (const f of readdirSync(args["restore-from"]).filter((n) => n.endsWith(".json")).sort()) {
        const doc = JSON.parse(readFileSync(join(args["restore-from"], f), "utf8"));
        if (!C_RE.test(doc.c) || f !== `${hexOf(doc.c)}.json`) { console.log(`  skip ${f}: not a reveal copy`); skipped++; continue; }
        if (withdrawn.has(doc.c)) { console.log(`  skip ${f}: withdrawn by ${withdrawn.get(doc.c)}; not restored`); skipped++; continue; }
        if (!(await verify.verifyReveal(doc))) { console.log(`  skip ${f}: does not verify against its commitment`); skipped++; continue; }
        const rec = (await realDb.collection("ledger").doc(doc.recordId).get()).data();
        if (!rec || verify.getAtPointer(rec, doc.fieldPath) !== doc.c) { console.log(`  skip ${f}: no ledger record holds this commitment`); skipped++; continue; }
        if (await revealExists(doc.c)) continue;
        console.log(`  ${verb}RESTORE ledgerReveals/${hexOf(doc.c)} (${doc.fieldPath} of ${doc.recordId})`);
        if (target.write) await realDb.collection("ledgerReveals").doc(hexOf(doc.c)).create(doc);
        restored++;
      }
    }
    let deleted = 0;
    const replayed = [];
    const replayVals = new Set();
    for (const [c, wid] of withdrawn) {
      if (!(await revealExists(c))) continue;
      console.log(`  ${verb}DELETE ledgerReveals/${hexOf(c)} (withdrawn by ${wid})`);
      replayed.push(c);
      for (const v of await cleartextOf([c])) replayVals.add(v);
      if (target.write) await realDb.collection("ledgerReveals").doc(hexOf(c)).delete();
      deleted++;
      const local = join(privDir, `${hexOf(c)}.json`);
      if (target.write && existsSync(local)) rmSync(local);
    }
    console.log(`${target.write ? "DONE" : "DRY RUN"}  restored ${restored}, skipped ${skipped}, ${target.write ? "deleted" : "would delete"} ${deleted} withdrawn reveal(s)`);
    if (replayed.length) reportResidue(replayVals, replayed);
    if (!target.write) console.log("NOTHING WRITTEN. Add --write to apply.");
    return 0;
  }

  // ------------------------------------------------------------ full / emergency
  if (args.basis && !BASES.includes(args.basis)) throw new UsageError(`--basis must be one of ${BASES.join(", ")}`);
  if (!args.emergency && !args.basis) throw new UsageError("--basis is required (legal|privacy|copyright|editorial)");
  if (args.emergency && args.basis) throw new UsageError("--emergency mints no record, so it takes no --basis");

  // Resolve what to withdraw to {recordId, fieldPath, c}. The ledger record is the
  // authority, so this works after the reveal doc is already gone.
  let items = [];
  if (args.record || args.fields) {
    if (!args.record || !args.fields) throw new UsageError("--record and --fields go together");
    if (args.c) throw new UsageError("use --record/--fields or --c, not both");
    const rec = (await chainDb.collection("ledger").doc(args.record).get()).data();
    if (!rec) throw new UsageError(`no ledger record ${args.record}${target.mode === "none" && !bundle ? " (name a target or --ledger-file so it can be read)" : ""}`);
    for (const fp of list(args.fields)) {
      const c = verify.getAtPointer(rec, fp);
      if (typeof c !== "string" || !C_RE.test(c)) throw new UsageError(`${args.record}${fp} holds no commitment`);
      items.push({ recordId: rec.id, fieldPath: fp, c });
    }
  } else if (args.c) {
    if (!args.emergency) throw new UsageError("--c is for --emergency; a withdrawal record needs --record and --fields");
    for (const c of list(args.c)) {
      if (!C_RE.test(c)) throw new UsageError(`not a commitment: ${c}`);
      items.push({ recordId: null, fieldPath: null, c });
    }
  } else {
    throw new UsageError("name what to withdraw: --record <id> --fields <paths>" + (args.emergency ? " or --c <commitments>" : ""));
  }
  if (new Set(items.map((i) => i.c)).size !== items.length) throw new UsageError("the same commitment is listed twice");

  // Prove the withdrawal record is mintable BEFORE deleting anything (a dry mint on a copy).
  if (!args.emergency) {
    const copy = await snapshotToFake(realDb, bundle);
    const policy = args.policy ? readJsonFile(args.policy, "policy") : undefined;
    const rec = await backend.mintRecord("withdrawal", { withdraws: items, basis: args.basis }, [], { db: copy, now, policy });
    console.log(`checked  the withdrawal record is mintable (dry mint: seq ${rec.record.seq}, ${rec.record.id})`);
  }

  for (const i of items) {
    const ex = await revealExists(i.c);
    console.log(`  ${verb}DELETE ledgerReveals/${hexOf(i.c)}${i.fieldPath ? `  ${i.recordId}${i.fieldPath}` : ""}  (${ex === null ? "existence unknown, no target" : ex ? "exists" : "already gone"})`);
  }
  const cs = items.map((i) => i.c);
  const vals = await cleartextOf(cs);
  if (!target.write) {
    if (!args.emergency) console.log(`  WOULD MINT  withdrawal of ${items.length} field(s), basis ${args.basis}`);
    reportResidue(vals, cs);
    console.log("NOTHING WRITTEN. Add --write and an explicit target to apply.");
    return 0;
  }

  const n = await backend.deleteReveals(items.map((i) => i.c), { db: realDb });
  for (const i of items) {
    const local = join(privDir, `${hexOf(i.c)}.json`);
    if (existsSync(local)) rmSync(local);
  }
  console.log(`DELETED  ${n} reveal document(s) (${items.length - n} were already gone); local copies removed`);
  reportResidue(vals, cs);
  if (args.emergency) {
    console.log("EMERGENCY PATH: no record minted. `verify --reveals` shows these as 'unrevealed' (a warning) until you run the full withdraw from a laptop.");
    return 0;
  }
  const out = await backend.mintRecord("withdrawal", { withdraws: items, basis: args.basis }, [], { db: realDb, now });
  console.log(`MINTED   withdrawal ${out.record.id}  seq ${out.record.seq}  contentHash ${out.record.contentHash}`);
  return 0;
}

run(main);
