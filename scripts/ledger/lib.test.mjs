// Guards of scripts/ledger: what may be written, and where. No network, no emulator.
// Usage: node scripts/ledger/lib.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GateError, REPO, UsageError, assertPrivatePath, filesHolding, isProductionWrite, logOperator, parseArgs, requireApproval, requireDemoEmulator,
  requirePreflightStamp, requireProductionMintGate, resolveNow, resolveTarget, sha256Hex,
} from "./lib.mjs";

const P = { values: ["emulator", "project", "now"], booleans: ["write", "i-am-the-owner-minting-to-production"] };
const t = (argv, env = {}) => resolveTarget(parseArgs(argv, P), env);
const refuses = (argv, re, env = {}) => assert.throws(() => t(argv, env), (e) => e instanceof UsageError && re.test(e.message), argv.join(" "));

// no target, no write
assert.deepEqual(t([]), { mode: "none", project: null, host: null, write: false });
assert.equal(t([], { FIRESTORE_EMULATOR_HOST: "localhost:8080", GCLOUD_PROJECT: "agent-civilizations" }).mode, "none", "ambient env is never a target");
refuses(["--write"], /explicit target/);
refuses(["--write"], /explicit target/, { FIRESTORE_EMULATOR_HOST: "localhost:8080" });

// emulator: loopback only
assert.equal(t(["--emulator", "localhost:8080", "--write"]).write, true);
assert.equal(t(["--emulator=127.0.0.1:9000"]).host, "127.0.0.1:9000");
refuses(["--emulator", "example.com:8080", "--write"], /localhost/);
refuses(["--emulator", "localhost", "--write"], /localhost/);
refuses(["--emulator", "localhost:8080", "--project", "x"], /one target/);
refuses(["--emulator", "localhost:8080", "--i-am-the-owner-minting-to-production"], /no meaning/);

// production
refuses(["--project", "agent-civilizations", "--write"], /refusing to write to the production/);
refuses(["--project", "agent-civilizations", "--write"], /refusing to write to the production/, { FIRESTORE_EMULATOR_HOST: "localhost:8080" });
assert.equal(t(["--project", "agent-civilizations"]).write, false, "a production DRY RUN (read only) is allowed");
assert.equal(t(["--project", "agent-civilizations", "--write", "--i-am-the-owner-minting-to-production"]).write, true, "only the owner passes the flag");
refuses(["--project", "my-staging", "--write", "--i-am-the-owner-minting-to-production"], /only for project/);
refuses(["--i-am-the-owner-minting-to-production"], /needs --project/);
refuses(["--project", "my-staging", "--write"], /FIRESTORE_EMULATOR_HOST/, { FIRESTORE_EMULATOR_HOST: "localhost:8080" });
assert.equal(t(["--project", "my-staging", "--write"]).mode, "project");

// fake clock never reaches a real project
const now = (argv, env) => resolveNow(parseArgs(argv, P), resolveTarget(parseArgs(argv, P), env ?? {}));
assert.equal(now([]), undefined);
assert.equal(now(["--now", "2026-12-01T10:00:00.000Z"])().toISOString(), "2026-12-01T10:00:00.000Z");
assert.equal(now(["--now", "2026-12-01T10:00:00.000Z", "--emulator", "localhost:1", "--write"])().getUTCDate(), 1);
assert.throws(() => now(["--now", "2026-12-01T10:00:00.000Z", "--project", "my-staging", "--write"]), UsageError);
assert.throws(() => now(["--now", "yesterday"]), UsageError);

// parser
assert.throws(() => parseArgs(["--nope"], P), UsageError);
assert.throws(() => parseArgs(["stray"], P), UsageError);
assert.throws(() => parseArgs(["--project"], P), UsageError);
assert.throws(() => parseArgs(["--project", "--write"], P), UsageError);
assert.throws(() => parseArgs(["--write=1"], P), UsageError);
assert.equal(parseArgs(["--now=a=b"], P).now, "a=b", "split at the first '=' only");

// cleartext may be written only under private/ or outside the repo
const bad = (p) => assert.throws(() => assertPrivatePath(p, "--out"), (e) => e instanceof UsageError && /private\//.test(e.message), p);
bad(REPO);
bad(join(REPO, "export"));
bad(join(REPO, "docs"));
bad(join(REPO, "private-not"));
bad(join(REPO, "private", "..", "docs"));
bad("scripts/ledger"); // relative paths resolve against the cwd, which is inside the repo
assert.doesNotThrow(() => assertPrivatePath(join(REPO, "private", "export"), "--out"));
assert.doesNotThrow(() => assertPrivatePath(join(REPO, "private", "a", "b", "not-yet"), "--out"));
const outside = mkdtempSync(join(tmpdir(), "priv-"));
assert.doesNotThrow(() => assertPrivatePath(join(outside, "x"), "--out"));
symlinkSync(join(REPO, "docs"), join(outside, "sneaky"));
bad(join(outside, "sneaky", "export")); // a symlink out of /tmp into the repo is still the repo
assert.doesNotThrow(() => assertPrivatePath(outside, "--out"));

// the post-withdrawal reminder finds the value in every spelling, but not in files being removed
const priv = mkdtempSync(join(tmpdir(), "resid-"));
mkdirSync(join(priv, "drafts"));
mkdirSync(join(priv, "ledger-reveals"));
writeFileSync(join(priv, "drafts", "seed.json"), JSON.stringify({ victim: "Fictional & Sons Ltd" }));
writeFileSync(join(priv, "ledger-reveals", "ab.json"), JSON.stringify({ value: "Fictional & Sons Ltd" }));
writeFileSync(join(priv, "clean.json"), "{}");
assert.deepEqual(filesHolding(priv, new Set(["Fictional & Sons Ltd"]), [join("ledger-reveals", "ab.json")]), [join("drafts", "seed.json")]);
assert.deepEqual(filesHolding(priv, new Set(), []), []);

// ---- the production mint gate: a stamp for THIS commit and phase, from the last 24 hours, plus an approval of THESE bytes
{
  const repo = mkdtempSync(join(tmpdir(), "gate-"));
  const g = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(repo, "f"), "1");
  g("add", "f");
  g("commit", "-qm", "one");
  const head = () => g("rev-parse", "HEAD");
  const stamp = (o = {}) => {
    mkdirSync(join(repo, "private", "gate"), { recursive: true });
    writeFileSync(join(repo, "private", "gate", "preflight-mint.json"), JSON.stringify({ phase: "mint", at: new Date().toISOString(), head: head(), ...o }));
  };
  const draft = Buffer.from(JSON.stringify({ kind: "subject", body: { name: "Fictional Lab" } }));
  const approve = (bytes = draft, o = {}) => {
    mkdirSync(join(repo, "private", "approvals"), { recursive: true });
    const answers = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [i + 1, "n/a"]));
    const sha = sha256Hex(bytes);
    writeFileSync(join(repo, "private", "approvals", `${sha}.json`), JSON.stringify({ draftSha256: sha, previewedAt: "2026-12-01T00:00:00.000Z", approvedAt: "2026-12-01T00:01:00.000Z", answers, ...o }));
  };
  const gate = (bytes = draft, opts = {}) => requireProductionMintGate(bytes, { repo, ...opts });
  const refuses = (label, re, bytes, opts) => assert.throws(() => gate(bytes, opts), (e) => e instanceof GateError && !(e instanceof UsageError) && re.test(e.message), label);

  refuses("no stamp", /no passing preflight/);
  stamp();
  refuses("a stamp but no approval", /not-approved: no approval/);
  approve();
  assert.doesNotThrow(() => gate(), "stamp + approval of these exact bytes: allowed");
  refuses("a 25-hour-old stamp", /older than 24 h/, draft, { now: Date.now() + 25 * 36e5 });
  stamp({ at: new Date(Date.now() + 36e5).toISOString() });
  refuses("a stamp dated in the future", /older than 24 h/);
  stamp({ head: "0".repeat(40) });
  refuses("the wrong HEAD", /HEAD is/);
  stamp({ phase: "backend" });
  refuses("the wrong phase", /phase 'backend'/);
  stamp();
  writeFileSync(join(repo, "f"), "2");
  g("commit", "-qam", "two");
  refuses("a stamp from the previous commit", /HEAD is/);
  stamp();
  assert.doesNotThrow(() => gate());
  const edited = Buffer.concat([draft, Buffer.from(" ")]);
  refuses("a one-byte edit of the draft (no approval for the new hash)", /not-approved: no approval/, edited);
  approve(draft, { draftSha256: "f".repeat(64) });
  refuses("an approval file that names a different draft hash", /different draft hash/);
  approve(draft, { answers: { 1: "yes" } });
  refuses("an approval with unanswered checklist items", /item 2 is unanswered/);
  approve(draft, { approvedAt: undefined });
  refuses("an approval without an approval time", /no preview or approval time/);
  approve();
  assert.doesNotThrow(() => gate());
  assert.throws(() => requirePreflightStamp("mint", { repo: join(repo, "nope") }), GateError);
  // the operator log appends one JSON line per confirmation
  const pdir = join(repo, "private");
  logOperator({ event: "confirmation", confirmSubject: "x" }, { privateDir: pdir, now: () => new Date("2026-12-01T00:00:00.000Z") });
  logOperator({ event: "confirmation", confirmSubject: "y" }, { privateDir: pdir });
  const lines = readFileSync(join(pdir, "operator-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].at, "2026-12-01T00:00:00.000Z");
  console.log("production mint gate: ALL PASS");
}
assert.equal(isProductionWrite({ write: true, mode: "project", project: "agent-civilizations" }), true);
assert.equal(isProductionWrite({ write: false, mode: "project", project: "agent-civilizations" }), false);
assert.equal(isProductionWrite({ write: true, mode: "emulator", project: "agent-civilizations" }), false);
assert.equal(isProductionWrite({ write: true, mode: "project", project: "my-staging" }), false);

// ---- mint.mjs as a real process: a production --write is refused BEFORE a database is opened
{
  const dir = mkdtempSync(join(tmpdir(), "mint-gate-"));
  const f = join(dir, "d.json");
  writeFileSync(f, JSON.stringify({ kind: "subject", body: { name: "Fictional Lab", isNaturalPerson: false, subjectKind: "vendor" }, confirmSubject: "fictional lab" }));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const mint = (...a) => spawnSync(process.execPath, [join(REPO, "scripts/ledger/mint.mjs"), ...a], { encoding: "utf8", timeout: 30_000, env });
  const r = mint("--draft", f, "--write", "--project", "agent-civilizations", "--i-am-the-owner-minting-to-production");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /not-approved/);
  assert.doesNotMatch(r.stdout + r.stderr, /MINTED/);
  const old = mint("--draft", f, "--write", "--project", "agent-civilizations", "--i-am-the-owner-minting-to-production", "--now", "2026-12-01T10:00:00.000Z");
  assert.equal(old.status, 1, "the gate answers before the fake-clock check");
  assert.equal(mint("--draft", f, "--write", "--project", "agent-civilizations").status, 64, "without the owner flag it is still a usage error");
  const nv = join(dir, "nv.json");
  writeFileSync(nv, JSON.stringify({ kind: "subject", body: { name: "Fictional Lab", isNaturalPerson: false, subjectKind: "vendor" }, confirmNotVictim: true }));
  const r2 = mint("--draft", nv);
  assert.equal(r2.status, 64);
  assert.match(r2.stderr, /confirmNotVictim is gone/);
  console.log("mint.mjs production gate (process): ALL PASS");
}

// ---- the demo-emulator guard shared by preview, rehearse and dry-run
assert.deepEqual(requireDemoEmulator({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", GCLOUD_PROJECT: "demo-x" }), { host: "127.0.0.1:8080", project: "demo-x" });
for (const env of [
  {},
  { FIRESTORE_EMULATOR_HOST: "example.com:8080", GCLOUD_PROJECT: "demo-x" },
  { FIRESTORE_EMULATOR_HOST: "localhost:8080" },
  { FIRESTORE_EMULATOR_HOST: "localhost:8080", GCLOUD_PROJECT: "agent-civilizations" },
  { FIRESTORE_EMULATOR_HOST: "localhost:8080", GCLOUD_PROJECT: "xdemo-x" },
]) assert.throws(() => requireDemoEmulator(env), UsageError, JSON.stringify(env));
assert.equal(existsSync(join(REPO, "scripts/ledger/lib.mjs")), true);
console.log("ledger scripts lib.test: ALL PASS");
