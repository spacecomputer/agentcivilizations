#!/usr/bin/env node
// Rehearse a real release on the emulator, across fake days, before it is permanent. There is no staging
// project (decision D6): this is the stand-in. It proves the draft FILES, not just the code.
//
//   JAVA_HOME=/opt/homebrew/opt/openjdk@21 node scripts/ledger/rehearse.mjs --drafts private/drafts [--days 3] [--stamp]
//        [--policy <file>] [--start 2026-12-01] [--out private/rehearse]
//
// With no FIRESTORE_EMULATOR_HOST it starts its own emulator (firebase emulators:exec, project
// demo-ledger-rehearse) and runs itself inside it. Inside an emulator it refuses any host that is not
// loopback and any project id that does not start with demo-. It never touches a real project.
//
// What it does: mints every draft, in file order, through the real mint.mjs (the same tool the owner will
// run), spread over --days fake UTC days (default 3, starting at --start, 09:00 and one minute apart);
// seals every finished day; then runs the verifier over all of it: --ledger, --checkpoint <day> for each day,
// --record <id> for each record, --ledger --reveals on an export; and smoke.mjs against the emulator
// (with the repo's firestore.rules: a reveals LIST must be refused).
// A draft that refers to a record not yet minted (a claim before its hack) fails with the mint's 'reference'
// refusal, which this prints with the draft's file name. Exit 0 only if every step passes.
//
// --stamp (only with --drafts private/drafts) writes private/gate/rehearsal.json: the hash of every draft this
// run covered. preflight.mjs --phase mint insists on it, and on those hashes still matching.
// Reads private/ only (and writes private/rehearse/, the emulator, and the stamp). Cleartext stays there.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPO, UsageError, assertUnderPrivate, loadBackend, openDb, parseArgs, reexecInEmulator, requireDemoEmulator, run, sha256Hex,
} from "./lib.mjs";
import { listDrafts } from "./release-gate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERIFY = join(REPO, "packages/verify/dist/cli.js");

function exec(file, args, env = {}) {
  return new Promise((done) => {
    const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, cwd: REPO });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => done({ code, out }));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: rehearse.mjs --drafts <dir> [--days 3] [--stamp] [--policy <file>] [--start YYYY-MM-DD] [--out <dir under private/>]");
    return 0;
  }
  const args = parseArgs(argv, { values: ["drafts", "days", "policy", "start", "out"], booleans: ["stamp"] });
  if (!args.drafts) throw new UsageError("--drafts is required");
  const outDir = assertUnderPrivate(args.out ?? join(REPO, "private", "rehearse"), "--out");
  const days = Number(args.days ?? 3);
  if (!Number.isInteger(days) || days < 1 || days > 14) throw new UsageError("--days is 1 to 14");
  const startDay = args.start ?? "2026-12-01";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDay) || new Date(`${startDay}T00:00:00.000Z`).toISOString().slice(0, 10) !== startDay) throw new UsageError("--start must be a day, YYYY-MM-DD");
  const draftsRoot = resolve(args.drafts);
  if (args.stamp && draftsRoot !== resolve(REPO, "private", "drafts")) throw new UsageError("--stamp is only for --drafts private/drafts (the stamp must cover the drafts preflight looks at)");
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    if (process.env.AC_EMULATOR_INNER) throw new UsageError("the inner run has no emulator");
    return reexecInEmulator(fileURLToPath(import.meta.url), argv, "demo-ledger-rehearse");
  }
  process.env.GCLOUD_PROJECT ||= "demo-ledger-rehearse";
  const { host, project } = requireDemoEmulator();
  const base = `http://${host}/v1/projects/${project}/databases/(default)/documents`;

  const files = listDrafts(draftsRoot);
  if (files.length === 0) throw new UsageError(`no drafts in ${args.drafts}`);
  const policyArgs = args.policy ? ["--policy", resolve(args.policy)] : [];
  const scratch = outDir;
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });

  let failures = 0;
  const check = (name, ok, extra = "") => {
    console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${!ok && extra ? `\n          ${String(extra).trim().split("\n").slice(0, 6).join("\n          ")}` : ""}`);
    if (!ok) failures++;
  };

  console.log(`rehearsing ${files.length} draft(s) from ${args.drafts} over ${days} fake day(s) from ${startDay}, on ${project}`);
  const dayOf = (i) => new Date(Date.parse(`${startDay}T00:00:00.000Z`) + Math.floor((i * days) / files.length) * 864e5).toISOString().slice(0, 10);
  const perDay = new Map();
  let aborted = false;
  for (const [i, f] of files.entries()) {
    const day = dayOf(i);
    const k = perDay.get(day) ?? 0;
    perDay.set(day, k + 1);
    const now = new Date(Date.parse(`${day}T09:00:00.000Z`) + k * 60_000).toISOString();
    const rel = relative(draftsRoot, f) || f;
    const r = await exec(join(HERE, "mint.mjs"), ["--draft", f, "--write", "--emulator", host, "--now", now, "--private-dir", join(scratch, "private"), ...policyArgs], { GCLOUD_PROJECT: project });
    const line = r.out.split("\n").find((l) => /^error:|^refused:/.test(l)) ?? r.out.trim().split("\n").pop();
    check(`mint ${rel} at ${now}`, r.code === 0, `${rel}: ${line}`);
    if (r.code !== 0) {
      aborted = true;
      break; // later drafts may depend on this one, and a chain with a gap proves nothing
    }
  }
  if (aborted) {
    console.log(`\nREHEARSAL FAILED (${failures} check(s)): the drafts do not mint in this order`);
    return 1;
  }

  const lastDay = [...perDay.keys()].sort().pop();
  const { backend } = await loadBackend();
  const db = await openDb({ mode: "emulator", host, project, write: true });
  const sealNow = new Date(Date.parse(`${lastDay}T00:00:00.000Z`) + 864e5 + 10 * 36e5);
  const sealed = await backend.sealLedgerPending({ db, now: () => sealNow });
  check(`sealed ${sealed.length} finished day(s): ${sealed.join(", ")}`, sealed.length === perDay.size && sealed.every((d) => perDay.has(d)), JSON.stringify([...perDay.keys()]));

  const verify = (a) => exec(VERIFY, a, { FIRESTORE_BASE: base });
  let r = await verify(["--ledger"]);
  check("verify --ledger (over the emulator's REST, with the repo's rules) exits 0", r.code === 0, r.out);
  for (const d of sealed) {
    r = await verify(["--ledger", "--checkpoint", d]);
    check(`verify --ledger --checkpoint ${d} exits 0`, r.code === 0, r.out);
  }
  const records = (await db.collection("ledger").get()).docs.map((d) => d.data()).sort((a, b) => a.seq - b.seq);
  let bad = 0;
  for (const rec of records) {
    const v = await verify(["--ledger", "--record", rec.id]);
    if (v.code !== 0) {
      bad++;
      check(`verify --ledger --record ${rec.id} (${rec.kind}) exits 0`, false, v.out);
    }
  }
  check(`verify --ledger --record exits 0 for each of ${records.length} record(s)`, bad === 0);
  r = await exec(join(HERE, "export.mjs"), ["--out", join(scratch, "export"), "--emulator", host], { GCLOUD_PROJECT: project });
  check("export.mjs (read only) wrote ledger.json and reveals.json", r.code === 0, r.out);
  r = await exec(VERIFY, ["--ledger", join(scratch, "export/ledger.json"), "--reveals", join(scratch, "export/reveals.json")]);
  check("verify --ledger --reveals: every commitment recomputes, exit 0", r.code === 0, r.out);
  const reveals = JSON.parse(readFileSync(join(scratch, "export/reveals.json"), "utf8"));
  check(`${reveals.length} reveal document(s) exported`, reveals.length > 0 || records.every((x) => !Object.keys(x).some((k) => k.endsWith("C") && /^c1:/.test(String(x[k])))));
  r = await exec(join(HERE, "smoke.mjs"), ["--base", base, "--no-verify", "--nonempty"]);
  check("smoke.mjs against the emulator: public routes answer, a reveals LIST is refused", r.code === 0, r.out);

  if (failures === 0 && args.stamp) {
    const drafts = {};
    for (const f of files) drafts[relative(draftsRoot, f)] = sha256Hex(readFileSync(f));
    const gate = join(REPO, "private", "gate");
    mkdirSync(gate, { recursive: true });
    writeFileSync(join(gate, "rehearsal.json"), JSON.stringify({ at: new Date().toISOString(), ok: true, days, project, drafts }, null, 2));
    console.log(`\nwrote ${join(gate, "rehearsal.json")} (${files.length} draft hash(es))`);
  }
  console.log(`\n${failures === 0 ? "REHEARSAL PASSED" : `REHEARSAL FAILED (${failures} check(s))`}`);
  return failures === 0 ? 0 : 1;
}

run(main);
