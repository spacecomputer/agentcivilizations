// Guards of scripts/ledger: what may be written, and where. No network, no emulator.
// Usage: node scripts/ledger/lib.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, UsageError, assertPrivatePath, filesHolding, parseArgs, resolveNow, resolveTarget } from "./lib.mjs";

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
console.log("ledger scripts lib.test: ALL PASS");
