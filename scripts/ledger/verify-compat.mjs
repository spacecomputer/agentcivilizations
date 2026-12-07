#!/usr/bin/env node
// Is it safe to publish @agent-civilizations/verify@0.2.0 over 0.1.0?
// 0.1.0 is what every outside reader has run since 2026-09-07 (`npx` takes the latest).
// A 0.2.0 that changes an answer for the events register, or a 0.1.0 that reports a false
// MISMATCH once the ledger exists, would be read as a broken or tampered register.
//
//   node scripts/ledger/verify-compat.mjs --old npm               (downloads 0.1.0 with `npm pack`)
//   node scripts/ledger/verify-compat.mjs --old-dir <dir>         (a built copy of 0.1.0: dir/dist/cli.js)
//        [--days 3 | --offsets 2,3,4] [--civs aardvark,adk-go]
//
// By default it compares the two CLIs against the live public register (public Firestore REST, read only).
// Set FIRESTORE_BASE to an emulator to run it on seeded data instead, and name days that have a root with
// --offsets (days ago, e.g. 1,2,11) and civilizations that exist with --civs.
// Exit 0 compatible, 1 not, 64 usage.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, UsageError, parseArgs, run } from "./lib.mjs";

let bad = 0;
const check = (ok, msg, extra = "") => {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}${!ok && extra ? `\n         ${extra}` : ""}`);
  if (!ok) bad++;
};
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ["old", "old-dir", "days", "offsets", "civs"], booleans: [] });
  const NEW = join(REPO, "packages/verify");
  let OLD;
  if (args["old-dir"]) OLD = args["old-dir"];
  else if (args.old === "npm") {
    const tmp = mkdtempSync(join(tmpdir(), "verify-010-"));
    const pk = sh("npm", ["pack", "@agent-civilizations/verify@0.1.0", "--silent", "--pack-destination", tmp]);
    if (pk.status !== 0) throw new Error(`npm pack failed: ${pk.stderr}`);
    sh("tar", ["-xzf", join(tmp, pk.stdout.trim().split("\n").pop()), "-C", tmp]);
    OLD = join(tmp, "package");
  } else throw new UsageError("name the old version: --old npm | --old-dir <dir>");
  const oldCli = join(OLD, "dist/cli.js");
  const newCli = join(NEW, "dist/cli.js");
  for (const p of [oldCli, newCli]) if (!existsSync(p)) throw new UsageError(`${p} is missing; build first`);
  const oldVer = JSON.parse(readFileSync(join(OLD, "package.json"), "utf8")).version;
  const newVer = JSON.parse(readFileSync(join(NEW, "package.json"), "utf8")).version;
  console.log(`old ${oldVer}  new ${newVer}\n`);
  check(oldVer === "0.1.0", "the baseline is the published 0.1.0");
  check(newVer === "0.2.0", "the candidate is 0.2.0");

  console.log("\n1. the programmatic API only grows");
  const oldApi = Object.keys(await import(join(OLD, "dist/index.js")));
  const newApi = Object.keys(await import(join(NEW, "dist/index.js")));
  const gone = oldApi.filter((k) => !newApi.includes(k));
  check(gone.length === 0, `every 0.1.0 export is still exported (${oldApi.length} -> ${newApi.length})`, `removed: ${gone.join(", ")}`);

  console.log("\n2. the events register answers byte-for-byte the same, live");
  if (args.days !== undefined && args.offsets !== undefined) throw new UsageError("--days and --offsets are alternatives");
  const offsets = args.offsets ? args.offsets.split(",").map(Number) : Array.from({ length: Number(args.days ?? 3) }, (_, i) => i + 2);
  if (offsets.length === 0 || offsets.some((o) => !Number.isInteger(o) || o < 0)) throw new UsageError("--days is a count; --offsets is a list of whole days ago");
  const days = offsets.map((o) => new Date(Date.now() - o * 864e5).toISOString().slice(0, 10));
  const civs = (args.civs ?? "aardvark,adk-go").split(",");
  const cases = [...days.map((d) => [`--root=${d}`, "--json"]), ...civs.map((c) => [`--civilization=${c}`, "--json"])];
  for (const c of cases) {
    const a = sh(process.execPath, [oldCli, ...c]);
    const b = sh(process.execPath, [newCli, ...c]);
    check(a.status === b.status && a.stdout === b.stdout && a.status === 0, `${c[0]}: old exit ${a.status}, new exit ${b.status}, output identical`, a.stderr || b.stderr);
  }

  console.log("\n3. the OLD verifier fails safe on what it does not understand");
  for (const flag of ["--ledger", "--checkpoint=2026-12-01", "--record=hk_x"]) {
    const a = sh(process.execPath, [oldCli, flag]);
    check(a.status === 64, `0.1.0 ${flag} exits 64 (usage), not 0 or 2`, `exit ${a.status}`);
  }

  console.log("\n4. the tarball is what we mean to publish");
  const pk = sh("npm", ["pack", "--dry-run", "--json"], { cwd: NEW });
  const j = JSON.parse(pk.stdout)[0];
  const paths = j.files.map((f) => f.path);
  const ok = paths.every((p) => p === "package.json" || p === "README.md" || /^dist\/[A-Za-z0-9.]+\.(js|d\.ts|js\.map|d\.ts\.map)$/.test(p));
  check(ok, `only package.json, README.md and dist/ are in it (${paths.length} files, ${j.size} bytes)`, paths.filter((p) => !/^dist\/|^package\.json$|^README\.md$/.test(p)).join(", "));
  check(paths.includes("dist/cli.js") && paths.includes("dist/ledgerTable.js"), "cli.js and the ledger table are in it");
  check((statSync(join(NEW, "dist/cli.js")).mode & 0o111) !== 0 && readFileSync(join(NEW, "dist/cli.js"), "utf8").startsWith("#!/usr/bin/env node"), "cli.js is executable and has its shebang");
  const pj = JSON.parse(readFileSync(join(NEW, "package.json"), "utf8"));
  check(!pj.dependencies || Object.keys(pj.dependencies).length === 0, "no runtime dependencies (the verifier trusts nothing it did not ship)");
  check(pj.engines?.node === ">=20", `engines.node is ">=20" (${pj.engines?.node})`);

  console.log("\n5. installed from the tarball into a clean directory, it runs");
  const t = mkdtempSync(join(tmpdir(), "verify-020-"));
  const pack = sh("npm", ["pack", "--silent", "--pack-destination", t], { cwd: NEW });
  const tgz = join(t, pack.stdout.trim().split("\n").pop());
  const proj = join(t, "proj");
  mkdirSync(proj);
  sh("npm", ["init", "-y"], { cwd: proj });
  const inst = sh("npm", ["install", "--no-audit", "--no-fund", tgz], { cwd: proj });
  check(inst.status === 0, "npm install of the tarball succeeds", inst.stderr);
  const bin = join(proj, "node_modules/.bin/agent-civilizations-verify");
  const help = sh(bin, ["--help"]);
  check(help.status === 0 || help.status === 64, "the installed bin starts", help.stderr);
  const imp = sh(process.execPath, ["--input-type=module", "-e", "import('@agent-civilizations/verify').then(m=>process.exit(typeof m.verifyLedger==='function'&&typeof m.verifyChain==='function'?0:1))"], { cwd: proj });
  check(imp.status === 0, "the package imports as an ES module and exposes verifyChain and verifyLedger");
  console.log(bad ? `\nNOT COMPATIBLE (${bad})` : "\nCOMPATIBLE");
  return bad ? 1 : 0;
}
run(main);
