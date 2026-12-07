#!/usr/bin/env node
// Every gate before a switch is flipped, asserted by a program. Exits non-zero on ANY miss.
//
//   node scripts/ledger/preflight.mjs --phase landing   before pushing the ledger code to main (both flags off)
//   node scripts/ledger/preflight.mjs --phase backend   on the flip commit, before anything is deployed (LEDGER_ENABLED true)
//   node scripts/ledger/preflight.mjs --phase live      after rules, indexes, functions and hosting are deployed (empty ledger)
//   node scripts/ledger/preflight.mjs --phase mint      before a production mint (the legal gate)
//   node scripts/ledger/preflight.mjs --phase public    before hacksPublic goes true
//   node scripts/ledger/preflight.mjs --mark-reviewed   owner: record that the drafts in private/drafts were read
//   node scripts/ledger/preflight.mjs --mark-frozen     owner: record approval of the frozen ledger-v1 files as they are now
//   options: --offline (landing only: network checks are SKIPPED, loudly), --quick (skip builds, tests, dry run;
//            the run is then never stamped), --json
//   test hooks: --repo <dir> reads the file-based gates from another tree; --only <key,key> runs just those
//            checks (keys are the [bracketed] names in the output). Neither ever writes a stamp.
//
// Phases are cumulative (backend includes landing; live includes backend; mint includes live; public includes mint)
// and each phase states the flag values the tree must have WHEN IT IS RUN, i.e. on the candidate commit.
// A check that cannot be made (no credentials, no network, a missing file) is a FAIL, not a pass: a gate that
// quietly skips is worse than none. A clean full run writes private/gate/preflight-<phase>.json, which mint.mjs
// insists on before a production write (a stamp for the 'mint' phase, this exact commit, under 24 hours old).
//
// There is no staging project (decision D6). In its place: the emulator dry run and rehearsal of the owner's real
// drafts across fake days (rehearse.mjs), the empty-ledger production deploy plus read-only smoke.mjs, and one
// real-network OpenTimestamps test on fictional data (dry-run.mjs --live-ots).
//
// Read-only: it runs builds and tests and the emulator, and reads Google APIs with your own
// `gcloud auth print-access-token`. It writes nothing but its stamp (and the two --mark files).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolveMx } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectStrings, scanForValues } from "../leak-scan.mjs";
import { REPO, UsageError, parseArgs, run } from "./lib.mjs";

const PROJECT = "agent-civilizations";
const SITE = "https://agentcivilizations.org";
const GH = "spacecomputer/agentcivilizations";
const BUCKET = "agent-civilizations-firestore-backups";
const LICENSE_DATA_BLOB = "e6d6f37197c22a9d5f26126728032d9122a7a835"; // LICENSE-DATA at 624e50e; "narrows nothing" is this equality
const POLICY_FLOOR = "2026-12-06"; // rows read before the policy was frozen (the memo's 2026-12-04 read) must be re-read
const POLICY_MAX_AGE_DAYS = 60;
const FROZEN_FILES = [
  "packages/schema/src/ledger.ts", "packages/schema/src/ledgerFields.ts", "packages/schema/src/ledgerPrimitives.ts",
  "packages/schema/src/agents.ts", "packages/schema/src/inclusion.ts", "packages/schema/src/wording.ts",
  "packages/verify/src/ledgerTable.ts", "packages/verify/src/ledger.ts", "packages/verify/src/commit.ts", "functions/src/ledger.ts",
];
const PAGE_FILES = ["apps/web/app/hacks", "apps/web/components/hacks", "apps/web/lib/hack-view.ts", "apps/web/lib/ledger-client.ts", "apps/web/lib/ledger-model.ts", "packages/schema/src/wording.ts"];
const ORDER = ["landing", "backend", "live", "mint", "public"];
// [LEDGER_ENABLED, hacksPublic] the tree must have in each phase. null = either (later releases are minted with the pages on).
const FLAGS = { landing: [false, false], backend: [true, false], live: [true, false], mint: [true, null], public: [true, true] };
const MAX_AGE_DAYS = { ots: 30, drill: 30, mailbox: 30 };

let ROOT = REPO;
let GATE = join(ROOT, "private", "gate");
let DRAFTS = join(ROOT, "private", "drafts");

const sh = (cmd, a, o = {}) => spawnSync(cmd, a, { encoding: "utf8", cwd: ROOT, maxBuffer: 1 << 28, ...o });
const git = (...a) => sh("git", a);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const today = () => new Date().toISOString().slice(0, 10);
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;
/** Every *.json under a directory (recursive), as paths relative to it, REVIEWED.json excluded. */
function draftFiles(dir = DRAFTS, rel = "") {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.isDirectory()) out.push(...draftFiles(join(dir, e.name), join(rel, e.name)));
    else if (e.name.endsWith(".json") && e.name !== "REVIEWED.json") out.push(join(rel, e.name));
  }
  return out;
}
const draftHashes = () => Object.fromEntries(draftFiles().map((f) => [f, sha256(readFileSync(join(DRAFTS, f)))]));

let args;
let token;
const bearer = () => {
  if (token) return token;
  const r = sh("gcloud", ["auth", "print-access-token"]);
  if (r.status !== 0) throw new Error("no Google credentials: run `gcloud auth login` (this check needs your own read access to agent-civilizations)");
  return (token = r.stdout.trim());
};
const api = async (url, init = {}) => {
  const res = await fetch(url, { ...init, headers: { authorization: `Bearer ${bearer()}`, "x-goog-user-project": PROJECT, ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
};
const anon = async (path, method = "GET") => (await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${path}`, { method })).status;
const SKIP = Symbol("skip");

// ---- the checks. Each returns true, or throws / returns a string saying what is wrong. ----------------------
const C = []; // {phase, key, title, fn, slow, net}
const add = (phase, key, title, fn, { slow = false, net = false } = {}) => C.push({ phase, key, title, fn, slow, net });

const flag = {
  ledger: () => /export const LEDGER_ENABLED = (true|false) as boolean;/.exec(readFileSync(join(ROOT, "functions/src/ledger.ts"), "utf8"))?.[1] === "true",
  hacks: () => createRequire(import.meta.url)(join(ROOT, "apps/web/config/launch.js")).resolveHacksPublic({}),
};
const failLines = (r) => (r.stdout + r.stderr).split("\n").filter((l) => /FAIL/.test(l)).join("\n") || (r.stdout + r.stderr).slice(-500);

// ----- landing: the code may be on main, inert
add("landing", "git-clean", "git: the tree is clean", () => (git("status", "--porcelain", "--untracked-files=no").stdout.trim() === "" ? true : "uncommitted changes to tracked files"));
add("landing", "git-ignored", "git: cleartext places are ignored and untracked", () => {
  const paths = ["private/x", "docs/HACK-REGISTRY-BRAINSTORM.md", "docs/HACK-REGISTRY-DECISIONS.md", "apps/web/tsconfig.tsbuildinfo"];
  for (const p of paths) if (git("check-ignore", "-q", p).status !== 0) return `${p} is not git-ignored`;
  const tracked = git("ls-files", "private", "docs/HACK-REGISTRY-BRAINSTORM.md", "docs/HACK-REGISTRY-DECISIONS.md", "*.tsbuildinfo").stdout.trim();
  return tracked === "" ? true : `tracked, and must not be: ${tracked.split("\n").join(", ")}`;
});
add("landing", "env", "env: no stray switch in the shell", () => {
  const set = ["AC_HACKS_PUBLIC", "AC_HACKS_LISTED", "AC_HACKS_FIXTURE", "FIRESTORE_BASE", "FIRESTORE_EMULATOR_HOST"].filter((k) => process.env[k]);
  if (args.phase !== "public" && process.env.AC_REVEALS_FILE) set.push("AC_REVEALS_FILE");
  return set.length ? `set in this shell: ${set.join(", ")}` : true;
});
add("landing", "flags", "flags: LEDGER_ENABLED and hacksPublic are what this phase expects", () => {
  const want = FLAGS[args.phase];
  const got = [flag.ledger(), flag.hacks()];
  const ok = got[0] === want[0] && (want[1] === null || got[1] === want[1]);
  return ok ? true : `LEDGER_ENABLED=${got[0]} hacksPublic=${got[1]}; ${args.phase} needs ${want[0]} / ${want[1] === null ? "either" : want[1]}`;
});
add("landing", "tree-leaks", "tree: no revealed value, draft or victim name is in any tracked file", () => {
  const values = new Set();
  const dirs = [DRAFTS, join(ROOT, "private", "ledger-reveals")];
  for (const dir of dirs) {
    for (const f of draftFiles(dir)) {
      const d = readJson(join(dir, f));
      for (const r of d.reveals ?? []) collectStrings(r.value, undefined, values);
      if (d.value !== undefined) collectStrings(d.value, undefined, values);
      // A subject's name is a public vendor or agency name that the tracked docs
      // and source policy legitimately use. What must not leak before a mint is
      // the written text: titles, summaries, quotations, victim descriptors.
    }
  }
  // Source ids, URLs and short labels are structural and public by design;
  // only prose (three or more words) is a leak signal.
  for (const v of [...values]) if (/^https?:\/\//.test(v) || v.trim().split(/\s+/).length < 3) values.delete(v);
  const tmp = mkdtempSync(join(tmpdir(), "tree-"));
  const a = sh("git", ["archive", "--format=tar", "-o", join(tmp, "t.tar"), "HEAD"]);
  if (a.status !== 0) return `git archive failed: ${a.stderr}`;
  const x = sh("tar", ["-xf", join(tmp, "t.tar"), "-C", tmp]);
  if (x.status !== 0) return `tar failed: ${x.stderr}`;
  const hits = scanForValues(tmp, values);
  return hits.length === 0 ? true : `${hits.length} hit(s), first in ${hits[0].file}`;
});
add("landing", "side-effects", 'packages: sideEffects:false on verify and schema (else every page ships the ledger code)', () => {
  for (const p of ["packages/verify", "packages/schema"]) if (readJson(join(ROOT, p, "package.json")).sideEffects !== false) return `${p}/package.json lacks "sideEffects": false`;
  return true;
});
add("landing", "lockfile", "lockfile: package-lock agrees with packages/verify's version", () => {
  const lock = readJson(join(ROOT, "package-lock.json")).packages?.["packages/verify"]?.version;
  const v = readJson(join(ROOT, "packages/verify/package.json")).version;
  return lock === v ? true : `package-lock says ${lock}, package.json says ${v}: run npm install`;
});
add("landing", "license-data", "licence: LICENSE-DATA is byte-identical to its 2026-12-06 blob", () => (git("rev-parse", "HEAD:LICENSE-DATA").stdout.trim() === LICENSE_DATA_BLOB ? true : "LICENSE-DATA has changed"));
add("landing", "build-tests", "build and tests: schema, verify, functions build; every workspace's tests pass", () => {
  for (const c of [["run", "build", "-w", "@agent-civilizations/schema", "-w", "@agent-civilizations/verify"], ["run", "build", "-w", "functions"], ["test", "--workspaces", "--if-present"]]) {
    const r = sh("npm", c);
    if (r.status !== 0) return `npm ${c.join(" ")} failed:\n${(r.stdout + r.stderr).split("\n").slice(-15).join("\n")}`;
  }
  const lt = sh(process.execPath, ["scripts/ledger/lib.test.mjs"]);
  if (lt.status !== 0) return `scripts/ledger/lib.test.mjs failed:\n${(lt.stdout + lt.stderr).slice(-600)}`;
  const wt = sh(process.execPath, ["scripts/ledger/withdraw.test.mjs"]);
  return wt.status === 0 ? true : `scripts/ledger/withdraw.test.mjs failed:\n${(wt.stdout + wt.stderr).slice(-600)}`;
}, { slow: true });
add("landing", "wiring", "wiring: flags, firebase.json rewrites and the built functions agree", () => {
  const r = sh(process.execPath, ["scripts/ledger/check-wiring.mjs"]);
  return r.status === 0 ? true : failLines(r);
}, { slow: true });
add("landing", "build-output", "build output: no trace of the hack pages while hacksPublic is false", () => {
  if (flag.hacks()) return true;
  if (!existsSync(join(ROOT, "apps/web/out"))) return "apps/web/out is missing: run `npm run build -w web` first";
  const r = sh(process.execPath, ["scripts/check-out.mjs"], { env: { ...process.env, AC_SKIP_LIVE: "1" } });
  return r.status === 0 ? true : r.stdout + r.stderr;
}, { slow: true });
add("landing", "backup-selection", "backup: the new selection rule drops nothing the old one kept", async () => {
  const ids = (await api(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:listCollectionIds`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).collectionIds ?? [];
  const { pickCollections } = await import(pathToFileURL(join(ROOT, "functions/lib-modules/backup.js")).href);
  const want = ids.filter((i) => i !== "ledgerReveals").sort().join();
  const got = pickCollections(ids).join();
  return want === got ? true : `a live collection would fall out of the nightly backup.\n  live: ${ids.join(", ")}\n  new rule keeps: ${got}`;
}, { net: true });

// ----- backend: the empty ledger goes live
add("backend", "ci-green", "git: HEAD is on origin/main and CI is green on exactly this commit", async () => {
  const head = git("rev-parse", "HEAD").stdout.trim();
  const remote = git("ls-remote", "origin", "refs/heads/main").stdout.split("\t")[0];
  if (remote !== head) return `origin/main is ${remote.slice(0, 8) || "unreachable"}, HEAD is ${head.slice(0, 8)}: push first, then deploy from what is pushed`;
  const r = await (await fetch(`https://api.github.com/repos/${GH}/commits/${head}/check-runs`, { headers: { accept: "application/vnd.github+json" } })).json();
  const runs = r.check_runs ?? [];
  const bad = runs.filter((x) => x.conclusion !== "success" && x.conclusion !== "skipped");
  return runs.length > 0 && bad.length === 0 ? true : `CI on ${head.slice(0, 8)}: ${runs.length} run(s), not green: ${bad.map((x) => `${x.name}=${x.conclusion ?? x.status}`).join(", ")}`;
}, { net: true });
const javaMajor = () => {
  const java = sh("java", ["-version"]);
  return Number(/version "(\d+)/.exec(java.stderr + java.stdout)?.[1] ?? 0);
};
add("backend", "rules-file", "rules file: the emulator proves what an anonymous browser may do", () => {
  if (javaMajor() < 21) return "the emulator needs Java 21+: set JAVA_HOME";
  const r = sh("npx", ["firebase", "emulators:exec", "--only", "firestore", "--project", "demo-ledger-rules", "node scripts/ledger/rules-check.mjs"]);
  return r.status === 0 && /RULES AS INTENDED/.test(r.stdout) ? true : failLines(r);
}, { slow: true });
add("backend", "dry-run", "dry run: DRY RUN PASSED on this code", () => {
  const major = javaMajor();
  if (major < 21) return `the emulator needs Java 21+, found ${major || "none"}: set JAVA_HOME`;
  const r = sh("npx", ["firebase", "emulators:exec", "--only", "firestore", "--project", "demo-ledger-dryrun", "node scripts/ledger/dry-run.mjs"]);
  return r.status === 0 && /DRY RUN PASSED/.test(r.stdout) ? true : (r.stdout + r.stderr).slice(-600);
}, { slow: true });
add("backend", "ots-live", "OpenTimestamps: a real-network test on fictional data passed (private/gate/ots-live.json)", () => {
  const m = readJson(join(GATE, "ots-live.json")); // written by dry-run.mjs --live-ots: {at, head, ok, calendars}
  if (m.ok !== true) return "the marker does not say ok";
  if (days(m.at, today()) > MAX_AGE_DAYS.ots) return `marker is ${Math.round(days(m.at, today()))} days old`;
  const moved = git("diff", "--name-only", m.head, "HEAD", "--", "functions/src/opentimestamps.ts", "packages/verify/src/ledger.ts").stdout.trim();
  return moved === "" ? true : `changed since the live OTS test at ${String(m.head).slice(0, 8)}: ${moved.split("\n").join(", ")}`;
});
add("backend", "compat", "verify: 0.2.0 is compatible with the published 0.1.0 (scripts/ledger/verify-compat.mjs)", () => {
  const r = sh(process.execPath, ["scripts/ledger/verify-compat.mjs", "--old", "npm"]);
  return r.status === 0 ? true : failLines(r);
}, { slow: true, net: true });

// ----- live: the empty ledger is deployed
add("live", "rules-deployed", "rules: what is DEPLOYED equals firestore.rules, and ledgerReveals cannot be listed", async () => {
  const rel = await api(`https://firebaserules.googleapis.com/v1/projects/${PROJECT}/releases/cloud.firestore`);
  const rs = await api(`https://firebaserules.googleapis.com/v1/${rel.rulesetName}`);
  const norm = (s) => s.replace(/\r/g, "").replace(/[ \t]+$/gm, "").trim();
  if (norm(rs.source.files[0].content) !== norm(readFileSync(join(ROOT, "firestore.rules"), "utf8"))) return `deployed ruleset ${rel.rulesetName} differs from firestore.rules: run firebase deploy --only firestore`;
  const probes = { "ledgerReveals?pageSize=1": 403, "ledger?pageSize=1": 200, "ledgerCheckpoints?pageSize=1": 200, "backups?pageSize=1": 403, "events?pageSize=1": 200 };
  for (const [p, want] of Object.entries(probes)) {
    const got = await anon(p);
    if (got !== want) return `anonymous GET ${p} gave ${got}, want ${want}`;
  }
  return true;
}, { net: true });
add("live", "indexes", "indexes: both ledger indexes are READY", async () => {
  const { indexes = [] } = await api(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/collectionGroups/ledger/indexes`);
  const has = (a, b) => indexes.some((i) => i.state === "READY" && i.fields[0].fieldPath === "kind" && i.fields[1]?.fieldPath === a && i.fields[1]?.order === b);
  return has("seq", "ASCENDING") && has("recordedAt", "DESCENDING") ? true : `indexes not READY: ${indexes.map((i) => i.state).join(",") || "none created"}`;
}, { net: true });
add("live", "backups", "backups: a nightly export within 36 h, with no reveals in it, kept for a year", async () => {
  const o = await api(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o?delimiter=/&fields=prefixes`);
  const latest = (o.prefixes ?? []).map((p) => p.replace("/", "")).filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p)).sort().pop();
  if (!latest) return "no backup prefix in the bucket";
  const ageH = (Date.now() - Date.parse(`${latest}T02:30:00Z`)) / 36e5;
  if (ageH > 36) return `newest backup is ${latest}, ${Math.round(ageH)} h old`;
  const objs = (await api(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o?prefix=${latest}/&fields=items(name)`)).items?.map((i) => i.name) ?? [];
  if (objs.some((n) => /reveal/i.test(n))) return `${latest} contains a reveals object`;
  if (!objs.some((n) => /kind_events/.test(n)) || !objs.some((n) => /overall_export_metadata/.test(n))) return `${latest} is incomplete (no events, or no metadata)`;
  const lc = (await api(`https://storage.googleapis.com/storage/v1/b/${BUCKET}?fields=lifecycle`)).lifecycle?.rule ?? [];
  const keep = lc.find((r) => r.action?.type === "Delete")?.condition?.age;
  return keep >= 365 && keep <= 400 ? true : `bucket lifecycle deletes after ${keep} days; the memo says a year`;
}, { net: true });
add("live", "api-live", "the ledger API answers through hosting, empty or not, and the seal is scheduled", async () => {
  const res = await fetch(`${SITE}/api/ledger/records?limit=1`);
  const j = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(j?.records)) return `GET /api/ledger/records gave ${res.status}: the function or the rewrite is not live`;
  const job = await api(`https://cloudscheduler.googleapis.com/v1/projects/${PROJECT}/locations/us-central1/jobs/firebase-schedule-nightlyLedgerSeal-us-central1`);
  return job.state === "ENABLED" && job.schedule === "25 0 * * *" ? true : `scheduler job is ${job.state} ${job.schedule}`;
}, { net: true });
add("live", "smoke", "smoke: every public route and query the web client uses answers (scripts/ledger/smoke.mjs)", () => {
  const r = sh(process.execPath, ["scripts/ledger/smoke.mjs"]);
  return r.status === 0 ? true : failLines(r);
}, { slow: true, net: true });

// ----- mint: the legal gate. Nothing below can be satisfied by code; each is evidence on disk.
const readGate = (f) => readFileSync(join(GATE, f), "utf8");

// An OWNER WAIVER stands in for counsel's answers and the mailboxes for the mint phase only. It is the
// owner saying, in their own words and dated, that they are going ahead without them; it is not evidence
// that either exists. The public phase never accepts it (pages promise a reply address and a takedown
// route). Every use is printed as WAIVED and recorded in the stamp.
//   private/gate/waiver.md:   Waived: counsel, mailboxes      By: <name>      Date: YYYY-MM-DD
//   followed by at least 60 characters of your own statement of what you are accepting.
const WAIVABLE = new Set(["counsel", "mailboxes"]);
const WAIVED = [];
function waiverFor(key) {
  if (args.phase !== "mint" || !WAIVABLE.has(key)) return null;
  let t;
  try { t = readGate("waiver.md"); } catch { return null; }
  const list = /^Waived:\s*(.+)$/im.exec(t)?.[1]?.split(/[,\s]+/).filter(Boolean) ?? [];
  const by = /^By:\s*(\S.*)$/im.exec(t)?.[1];
  const date = /^Date:\s*(\d{4}-\d{2}-\d{2})/im.exec(t)?.[1];
  const body = t.split("\n").filter((l) => !/^(Waived|By|Date):/i.test(l)).join(" ").replace(/\s+/g, " ").trim();
  if (!list.includes(key) || !by || !date || days(date, today()) > 14 || body.length < 60) return null;
  WAIVED.push(`${key} (by ${by}, ${date})`);
  return true;
}
add("mint", "license-file", "LICENSE-LEDGER: dated, byte-clean, and its hash pinned", () => {
  const raw = readFileSync(join(ROOT, "LICENSE-LEDGER"));
  const text = raw.toString("utf8");
  const eff = /^Version 1\. Effective: (\d{4}-\d{2}-\d{2})\s*$/m.exec(text)?.[1];
  if (!eff) return "no `Version 1. Effective: YYYY-MM-DD` line (the placeholder is still there?)";
  if (eff > today()) return `effective ${eff} is in the future`;
  if (text.includes("\r") || text.charCodeAt(0) === 0xfeff || / +$/m.test(text) || !text.endsWith("\n") || text.endsWith("\n\n")) return "needs LF only, no BOM, no trailing spaces, exactly one final newline";
  const hash = sha256(raw);
  const pinned = readFileSync(join(ROOT, "scripts/ledger/license-ledger.sha256"), "utf8").trim().split(/\s+/)[0];
  return pinned === hash ? true : `scripts/ledger/license-ledger.sha256 says ${pinned.slice(0, 12)}, the file hashes to ${hash.slice(0, 12)} (shasum -a 256 LICENSE-LEDGER)`;
});
add("mint", "license-tag", "LICENSE-LEDGER: tag license-ledger-v1 is annotated, signed, on this text, and pushed", () => {
  if (git("cat-file", "-t", "refs/tags/license-ledger-v1").stdout.trim() !== "tag") return "license-ledger-v1 is missing or is a lightweight tag (use git tag -s)";
  // An SSH-signed tag needs git 2.34+ and a file naming the keys you trust (private/gate/allowed_signers:
  // "<email> ssh-ed25519 <key>"). A GPG-signed tag verifies against your keyring and needs neither.
  const signers = join(GATE, "allowed_signers");
  const modern = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
  const tv = sh(modern, [...(existsSync(signers) ? ["-c", `gpg.ssh.allowedSignersFile=${signers}`] : []), "tag", "-v", "license-ledger-v1"]);
  if (tv.status !== 0) return `the tag signature does not verify (${(tv.stderr || "").trim().split("\n").pop()})`;
  if (git("rev-parse", "license-ledger-v1^{}:LICENSE-LEDGER").stdout.trim() !== git("hash-object", "LICENSE-LEDGER").stdout.trim()) return "the tagged LICENSE-LEDGER is not the file in the tree";
  const remote = git("ls-remote", "origin", "refs/tags/license-ledger-v1").stdout.split("\t")[0];
  return remote === git("rev-parse", "refs/tags/license-ledger-v1").stdout.trim() ? true : "the tag is not on origin (or is a different tag there)";
});
add("mint", "charter-draft", "charter draft: pins that hash, version 1, and mints cleanly on an empty chain", () => {
  const hash = sha256(readFileSync(join(ROOT, "LICENSE-LEDGER")));
  const files = draftFiles().filter((f) => readJson(join(DRAFTS, f)).kind === "charter");
  if (files.length !== 1) return `need exactly one charter draft in private/drafts, found ${files.length}`;
  const d = readJson(join(DRAFTS, files[0]));
  if (d.body.licenseLedgerSha256 !== hash || d.body.licenseLedgerVersion !== 1) return "the charter pins a different licence hash, or version is not 1";
  const empty = join(mkdtempSync(join(tmpdir(), "empty-")), "bundle.json");
  writeFileSync(empty, JSON.stringify({ records: [], checkpoints: [], head: null }));
  const r = sh(process.execPath, ["scripts/ledger/mint.mjs", "--draft", join(DRAFTS, files[0]), "--ledger-file", empty]);
  return r.status === 0 ? true : `mint dry run refused: ${r.stdout}${r.stderr}`.slice(0, 500);
});
add("mint", "source-policy", "source policy: every usable row re-read after the freeze, none stale, attribution emitted where it is owed", async () => {
  const { SOURCE_POLICY } = await import(pathToFileURL(join(ROOT, "packages/schema/dist/index.js")).href);
  const bad = [];
  const used = new Map(); // sourceId -> uses, from the drafts
  for (const f of draftFiles()) for (const p of readJson(join(DRAFTS, f)).body?.provenance ?? []) used.set(p.sourceId, (used.get(p.sourceId) ?? new Set()).add(p.use));
  for (const r of SOURCE_POLICY) {
    if (r.excluded) continue;
    const full = r.allowed.some((u) => u !== "link" && u !== "own");
    if (full && (r.checkedAt === null || r.checkedAt < POLICY_FLOOR || r.checkedAt > today() || days(r.checkedAt, today()) > POLICY_MAX_AGE_DAYS)) bad.push(`${r.id}: checkedAt ${r.checkedAt}`);
    if (r.attributionDisplay === "per-value" && used.get(r.id)?.has("open-db-value") && r.attributionEmitted !== true) bad.push(`${r.id}: used, but attributionEmitted is not true`);
  }
  return bad.length ? bad.join("; ") : true;
});
add("mint", "counsel", "counsel: written answers Q1..Q10 are on file", () => {
  if (waiverFor("counsel")) return true;
  const t = readGate("counsel-answers.md");
  if (!/^Received: \d{4}-\d{2}-\d{2}/m.test(t) || !/^From: \S+/m.test(t)) return "needs `Received: YYYY-MM-DD` and `From: <firm>` lines";
  if (/\b(TODO|TBD|PENDING)\b/i.test(t)) return "contains TODO/TBD/PENDING";
  for (let q = 1; q <= 10; q++) {
    const body = new RegExp(`^#{1,4}\\s*Q${q}\\b[^\\n]*\\n([\\s\\S]*?)(?=^#{1,4}\\s*Q\\d+\\b|$(?![\\s\\S]))`, "m").exec(t)?.[1] ?? "";
    if (body.replace(/\s/g, "").length < 40) return `Q${q} is missing or has no real answer`;
  }
  return true;
});
add("mint", "drafts-reviewed", "drafts: every draft in private/drafts was read, and none changed since (REVIEWED.json)", () => {
  const files = draftFiles();
  if (files.length === 0) return "no drafts";
  const rv = readJson(join(DRAFTS, "REVIEWED.json"));
  const have = draftHashes();
  const bad = files.filter((f) => rv.files?.[f] !== have[f]);
  return bad.length ? `unreviewed or edited since review: ${bad.join(", ")}` : true;
});
add("mint", "rehearsal", "rehearsal: rehearse.mjs passed on exactly these drafts (private/gate/rehearsal.json)", () => {
  const m = readJson(join(GATE, "rehearsal.json")); // written by rehearse.mjs on a real drafts directory: {at, ok, drafts:{file:sha}}
  if (m.ok !== true) return "the marker does not say ok";
  const have = draftHashes();
  const names = new Set([...Object.keys(have), ...Object.keys(m.drafts ?? {})]);
  const bad = [...names].filter((f) => have[f] !== m.drafts?.[f]);
  return bad.length ? `drafts added, removed or edited since the rehearsal: ${bad.join(", ")}` : true;
});
add("mint", "format-freeze", "format freeze: the frozen ledger-v1 files are the ones the owner approved", () => {
  const h = createHash("sha256");
  for (const f of FROZEN_FILES) h.update(f).update(readFileSync(join(ROOT, f)));
  const m = readJson(join(GATE, "format-freeze.json")); // {approvedAt, sha256}; made by --mark-frozen
  return m.sha256 === h.digest("hex") ? true : "the frozen-format files changed after approval (re-approve with --mark-frozen, or revert)";
});
add("mint", "wording", "wording: the deletion claims carry the withdrawal carve-out", () => {
  const miss = ["apps/web/app/about/page.tsx", "apps/web/app/not-found.tsx", "docs/RETRACTIONS.md"].filter((f) => !/withdraw/i.test(readFileSync(join(ROOT, f), "utf8")));
  return miss.length ? `no mention of withdrawal in: ${miss.join(", ")}` : true;
});
add("mint", "mailboxes", "mailboxes: legal@ and privacy@ have MX records and a dated outside-account test", async () => {
  if (waiverFor("mailboxes")) return true;
  if (!(await resolveMx("agentcivilizations.org").catch(() => [])).length) return "no MX records for agentcivilizations.org";
  const m = readJson(join(GATE, "mailbox-test.json")); // {legal:{testedAt,from}, privacy:{testedAt,from}}
  for (const k of ["legal", "privacy"]) if (!m[k]?.from || !m[k]?.testedAt || days(m[k].testedAt, today()) > MAX_AGE_DAYS.mailbox) return `${k}@ has no test from an outside account in the last ${MAX_AGE_DAYS.mailbox} days`;
  return true;
}, { net: true });
add("mint", "pitr", "PITR: off, or its 7-day hold on reveals is an accepted, written decision", async () => {
  const db = await api(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)`);
  if (db.pointInTimeRecoveryEnablement !== "POINT_IN_TIME_RECOVERY_ENABLED") return true;
  return readJson(join(GATE, "decisions.json")).pitr === "accepted-7-day-hold-on-deleted-reveals" ? true : "PITR is on and keeps deleted reveals for 7 days; accept that in private/gate/decisions.json or turn it off";
}, { net: true });

// ----- public
add("public", "pages-signoff", "counsel: pages and wording signed off, and untouched since", () => {
  const s = readJson(join(GATE, "pages-signoff.json")); // {approvedAt, commit}
  if (!s.approvedAt || !s.commit) return "pages-signoff.json needs approvedAt and commit";
  const d = git("diff", "--name-only", s.commit, "HEAD", "--", ...PAGE_FILES);
  if (d.status !== 0) return `cannot diff against ${String(s.commit).slice(0, 8)}: ${d.stderr.trim()}`;
  return d.stdout.trim() === "" ? true : `changed since sign-off at ${String(s.commit).slice(0, 8)}: ${d.stdout.trim().split("\n").join(", ")}`;
});
add("public", "listing", "listing: no feed, sitemap or llms.txt mentions /hacks (the soak is unlisted)", () => {
  for (const f of ["functions/src/feeds.ts", "apps/web/public/llms.txt"]) if (/\/hacks/.test(readFileSync(join(ROOT, f), "utf8"))) return `${f} mentions /hacks`;
  return true; // the rewrite and noindex headers are asserted by check-wiring.mjs, which the landing phase already ran
});
add("public", "build-flag-on", "build: a build with hacksPublic true passes check-out against a FRESH reveals export", () => {
  const f = process.env.AC_REVEALS_FILE;
  if (!f || !existsSync(f) || Date.now() - statSync(f).mtimeMs > 30 * 60 * 1000) return "AC_REVEALS_FILE must be an export made in the last 30 minutes (export.mjs --out ... --project agent-civilizations --reveals-only)";
  if (!existsSync(join(ROOT, "apps/web/out/hacks/_.html"))) return "apps/web/out/hacks/_.html is missing: build with the flag on first";
  const r = sh(process.execPath, ["scripts/check-out.mjs"]);
  return r.status === 0 ? true : r.stdout + r.stderr;
}, { slow: true });
add("public", "outside-verify", "independent verification: the scheduled workflow verified production from a GitHub runner within 26 h", async () => {
  const r = await (await fetch(`https://api.github.com/repos/${GH}/actions/workflows/ledger-verify.yml/runs?per_page=1&status=success`)).json();
  const t = r.workflow_runs?.[0]?.created_at;
  return t && Date.now() - Date.parse(t) < 26 * 36e5 ? true : "no successful ledger-verify run in the last 26 h";
}, { net: true });
add("public", "takedown-drill", "takedown drill: steps 1 to 3 of the incident path were rehearsed from a phone (private/gate/takedown-drill.json)", () => {
  const m = readJson(join(GATE, "takedown-drill.json")); // {at, steps:[1,2,3], passed}
  if (m.passed !== true || ![1, 2, 3].every((s) => m.steps?.includes(s))) return "the marker must say passed and cover steps 1, 2 and 3";
  return days(m.at, today()) <= MAX_AGE_DAYS.drill ? true : `the drill is ${Math.round(days(m.at, today()))} days old`;
});

async function main() {
  args = parseArgs(process.argv.slice(2), { values: ["phase", "repo", "only"], booleans: ["offline", "quick", "json", "mark-reviewed", "mark-frozen"] });
  if (args.repo) {
    ROOT = resolve(args.repo);
    GATE = join(ROOT, "private", "gate");
    DRAFTS = join(ROOT, "private", "drafts");
  }
  if (args["mark-reviewed"]) {
    mkdirSync(DRAFTS, { recursive: true });
    const files = draftHashes();
    writeFileSync(join(DRAFTS, "REVIEWED.json"), JSON.stringify({ reviewedAt: new Date().toISOString(), files }, null, 2));
    console.log(`marked ${Object.keys(files).length} draft(s) as read. Any edit from now on un-marks that draft.`);
    return 0;
  }
  if (args["mark-frozen"]) {
    const h = createHash("sha256");
    for (const f of FROZEN_FILES) h.update(f).update(readFileSync(join(ROOT, f)));
    mkdirSync(GATE, { recursive: true });
    writeFileSync(join(GATE, "format-freeze.json"), JSON.stringify({ approvedAt: new Date().toISOString(), head: git("rev-parse", "HEAD").stdout.trim(), sha256: h.digest("hex") }, null, 2));
    console.log(`recorded approval of the ${FROZEN_FILES.length} frozen ledger-v1 files as they are now. Any edit un-approves them.`);
    return 0;
  }
  if (!ORDER.includes(args.phase)) throw new UsageError(`--phase is one of ${ORDER.join(", ")}`);
  if (args.offline && args.phase !== "landing") throw new UsageError("--offline is for the landing phase only: a later gate that cannot be checked has not passed");
  const only = args.only ? new Set(args.only.split(",").map((x) => x.trim()).filter(Boolean)) : null;
  if (only) for (const k of only) if (!C.some((c) => c.key === k)) throw new UsageError(`--only: no check called '${k}'`);
  const upto = ORDER.indexOf(args.phase);
  const results = [];
  for (const c of C.filter((x) => (only ? only.has(x.key) : ORDER.indexOf(x.phase) <= upto))) {
    if (args.quick && c.slow) {
      results.push({ key: c.key, id: c.title, status: "SKIP", detail: "--quick" });
      if (!args.json) console.log(`  SKIP  [${c.key}] ${c.title}`);
      continue;
    }
    let out;
    if (args.offline && c.net) out = SKIP;
    else {
      try {
        out = await c.fn();
      } catch (e) {
        out = e.code === "ENOENT" ? `a required file is missing: ${String(e.path ?? "").replace(ROOT + "/", "")}` : `${e.message}`;
      }
    }
    const status = out === true ? "PASS" : out === SKIP ? "SKIP" : "FAIL";
    results.push({ key: c.key, id: c.title, status, detail: status === "FAIL" ? String(out) : "" });
    if (!args.json) console.log(`  ${status}  [${c.key}] ${c.title}${status === "FAIL" ? `\n          ${String(out).split("\n").join("\n          ")}` : ""}`);
  }
  const fails = results.filter((r) => r.status === "FAIL");
  const skips = results.filter((r) => r.status === "SKIP");
  const ok = fails.length === 0 && (skips.length === 0 || (args.offline && !args.quick));
  if (args.json) console.log(JSON.stringify({ phase: args.phase, ok, results }, null, 2));
  else console.log(`\n${ok ? "PREFLIGHT PASSED" : "PREFLIGHT FAILED"} (${args.phase}): ${results.length - fails.length - skips.length} passed, ${fails.length} failed, ${skips.length} skipped`);
  if (WAIVED.length && !args.json) console.log(`WAIVED by the owner, not satisfied: ${WAIVED.join("; ")}`);
  const stampable = ok && !args.quick && !args.offline && !args.only && !args.repo;
  if (stampable) {
    mkdirSync(GATE, { recursive: true });
    writeFileSync(join(GATE, `preflight-${args.phase}.json`), JSON.stringify({ phase: args.phase, at: new Date().toISOString(), head: git("rev-parse", "HEAD").stdout.trim(), checks: results.length, waived: WAIVED }, null, 2));
  }
  return ok ? 0 : 1;
}
run(main);
