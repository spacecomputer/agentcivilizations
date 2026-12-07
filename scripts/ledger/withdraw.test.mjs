// withdraw.mjs's refusals, run as real processes. No network, no emulator, no Firestore:
// every case must be refused BEFORE a database is opened. (Its working paths, full, emergency
// and replay, are proved end to end by dry-run.mjs on the emulator.)
// Usage: node scripts/ledger/withdraw.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const W = join(dirname(fileURLToPath(import.meta.url)), "withdraw.mjs");
const run = (...a) => spawnSync(process.execPath, [W, ...a], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
const refused = (label, args, code, re) => {
  const r = run(...args);
  assert.equal(r.status, code, `${label}: exit ${r.status}\n${r.stdout}${r.stderr}`);
  if (re) assert.match(r.stdout + r.stderr, re, label);
};

const base = ["--record", "hk_01JZZZZZZZZZZZZZZZZZZZZZ01", "--fields", "/victimC", "--basis", "privacy"];
refused("--help works and exits 0", ["--help"], 0, /usage: withdraw/);
refused("--write with no target", [...base, "--write"], 64, /explicit target/);
refused("production write without the owner flag", [...base, "--write", "--project", "agent-civilizations"], 64, /production/);
refused("the owner flag with a staging project", [...base, "--write", "--project", "x-staging", "--i-am-the-owner-minting-to-production"], 64, /only for project/);
refused("a remote 'emulator'", [...base, "--write", "--emulator", "example.com:8080"], 64, /localhost/);
refused("an emulator and a project together", [...base, "--emulator", "localhost:1", "--project", "x"], 64, /one target/);
refused("--emergency with --replay", ["--emergency", "--replay"], 64, /different modes/);
refused("--restore-from without --replay", [...base, "--restore-from", "private/x"], 64, /belongs to --replay/);
refused("a fake clock on a real project", [...base, "--write", "--project", "x-staging", "--now", "2026-12-01T10:00:00.000Z"], 64, /dry runs and the emulator/);
refused("an unknown flag", ["--nope"], 64, /unknown flag/);
refused("a stray word", ["hk_x"], 64, /unexpected argument/);
console.log("withdraw.test: ALL PASS");
