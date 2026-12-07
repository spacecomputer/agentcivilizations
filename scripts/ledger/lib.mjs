// Shared helpers for scripts/ledger/*.mjs. Run by the OWNER on a laptop.
//
// Safety model, in one place:
//   * Nothing is written unless the caller passes --write AND names a target:
//       --emulator host:port   a Firestore emulator on this machine (loopback only)
//       --project <id>         a real Firestore project, through the Admin SDK
//   * The production project id is refused unless the caller also passes
//     --i-am-the-owner-minting-to-production.
//   * Without --write a script does a DRY RUN: it prints what would be written and
//     writes nothing, to the target or anywhere else. A dry run may read a target
//     (to learn the chain head) but never writes it.
//   * --now (a fake clock) is accepted only for a dry run or an emulator.
//   * A REAL production write (mint.mjs) also needs two local artifacts, checked by
//     requireProductionMintGate(): a clean `preflight.mjs --phase mint` stamp for this exact
//     commit, under 24 hours old, and an approval file bound to the SHA-256 of the exact draft
//     bytes (approve.mjs). These guard against mistakes, not against the owner: the Admin SDK
//     bypasses the rules and the owner holds the credentials. withdraw.mjs is NEVER gated:
//     a takedown must not wait on a checklist.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanForValues } from "../leak-scan.mjs";

export const PROD_PROJECT = "agent-civilizations";
export const PROD_FLAG = "i-am-the-owner-minting-to-production";
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_PRIVATE_DIR = join(REPO, "private");

export class UsageError extends Error {}
/** A gate said no (exit 1): the arguments were fine, the preconditions were not. */
export class GateError extends Error {}

export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** realpath of the nearest existing ancestor, with the not-yet-created tail put back (so symlinks cannot hide a path). */
function realish(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    tail.unshift(basename(cur));
    cur = dirname(cur);
  }
  return join(realpathSync(cur), ...tail);
}
const within = (root, p) => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Files under `root` (relative paths) that still hold any of `values` in any of the spellings the leak
 * scan knows, except those in `ignore` (relative paths about to be removed). For the post-withdrawal reminder.
 */
export function filesHolding(root, values, ignore = []) {
  if (values.size === 0 || !existsSync(root)) return [];
  const skip = new Set(ignore);
  return [...new Set(scanForValues(root, values).map((h) => h.file))].filter((f) => !skip.has(f)).sort();
}

/**
 * Cleartext (reveals, exports) may be written only outside the repository, or
 * under its git-ignored private/ folder. Anything else inside the repo is one
 * `git add` away from being committed. Returns the resolved path.
 */
export function assertPrivatePath(p, flag, repo = REPO) {
  const abs = realish(p);
  const repoReal = realish(repo);
  if (within(repoReal, abs) && !within(join(repoReal, "private"), abs)) {
    throw new UsageError(`${flag} ${p} is inside the repository but not under private/ (git-ignored). Cleartext must go under private/ or outside the repo.`);
  }
  return resolve(p);
}

/**
 * Like assertPrivatePath, but stricter: the path must be INSIDE the repository's git-ignored private/ folder
 * (the emulator-only tools write nowhere else, not even outside the repo). Returns the resolved path.
 */
export function assertUnderPrivate(p, flag, repo = REPO) {
  const abs = realish(p);
  if (!within(join(realish(repo), "private"), abs)) throw new UsageError(`${flag} ${p} is not under ${join(repo, "private")}: this tool writes only there`);
  return resolve(p);
}

/**
 * Minimal parser. `--x y` and `--x=y` (split at the first '='). `booleans` are
 * flags that take no value. Unknown flags, stray words and missing values throw.
 */
export function parseArgs(argv, { values = [], booleans = [] }) {
  const out = {};
  const isValue = new Set(values);
  const isBool = new Set(booleans);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    const name = a.slice(2, eq === -1 ? undefined : eq);
    if (isBool.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      out[name] = true;
    } else if (isValue.has(name)) {
      let v;
      if (eq !== -1) v = a.slice(eq + 1);
      else {
        v = argv[++i];
        if (v === undefined || v.startsWith("--")) throw new UsageError(`--${name} needs a value`);
      }
      if (v === "") throw new UsageError(`--${name} needs a value`);
      out[name] = v;
    } else throw new UsageError(`unknown flag: --${name}`);
  }
  return out;
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/;

/**
 * Decide where, if anywhere, this run may talk to. Throws UsageError on any
 * ambiguity. Returns {mode: "none"|"emulator"|"project", project, host, write}.
 */
export function resolveTarget(args, env = process.env) {
  const write = Boolean(args.write);
  if (args.emulator !== undefined && args.project !== undefined) {
    throw new UsageError("name one target: --emulator or --project, not both");
  }
  if (args.emulator !== undefined) {
    if (!LOOPBACK.test(args.emulator)) throw new UsageError("--emulator must be localhost:PORT, 127.0.0.1:PORT or [::1]:PORT");
    if (args[PROD_FLAG]) throw new UsageError(`--${PROD_FLAG} has no meaning with --emulator`);
    return { mode: "emulator", host: args.emulator, project: env.GCLOUD_PROJECT || "demo-ledger", write };
  }
  // A leftover emulator variable would silently redirect the Admin SDK. With a
  // project target that is exactly the confusion to refuse, in both directions.
  if (args.project !== undefined) {
    if (args.project === PROD_PROJECT && write && !args[PROD_FLAG]) {
      throw new UsageError(`refusing to write to the production project '${PROD_PROJECT}'. This tool is for dry runs and the emulator; only the owner mints to production, with --${PROD_FLAG}`);
    }
    if (env.FIRESTORE_EMULATOR_HOST) {
      throw new UsageError("FIRESTORE_EMULATOR_HOST is set; unset it, or use --emulator instead of --project");
    }
    if (args[PROD_FLAG] && args.project !== PROD_PROJECT) {
      throw new UsageError(`--${PROD_FLAG} is only for project '${PROD_PROJECT}'`);
    }
    return { mode: "project", project: args.project, host: null, write };
  }
  if (args[PROD_FLAG]) throw new UsageError(`--${PROD_FLAG} needs --project ${PROD_PROJECT}`);
  if (write) throw new UsageError("--write needs an explicit target: --emulator host:port or --project <id>");
  if (env.FIRESTORE_EMULATOR_HOST || env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT) {
    // Not an error: they are simply ignored. A target is only ever what the flags name.
  }
  return { mode: "none", project: null, host: null, write: false };
}

/** The fake clock, if given. Refused when it could back-date a production write. */
export function resolveNow(args, target) {
  if (args.now === undefined) return undefined;
  const t = Date.parse(args.now);
  if (Number.isNaN(t) || new Date(t).toISOString() !== args.now) throw new UsageError("--now must be an ISO instant like 2026-12-01T10:00:00.000Z");
  if (target.write && target.mode !== "emulator") throw new UsageError("--now is for dry runs and the emulator only");
  return () => new Date(t);
}

/** Open the Admin SDK on the named target. Only call when target.mode !== "none". */
export async function openDb(target) {
  if (target.mode === "emulator") process.env.FIRESTORE_EMULATOR_HOST = target.host;
  const { initializeApp, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (getApps().length === 0) initializeApp({ projectId: target.project });
  return getFirestore();
}

/** The functions build (functions/lib-modules) holds the one real mint. */
export async function loadBackend() {
  const p = join(REPO, "functions", "lib-modules", "ledger.js");
  if (!existsSync(p)) throw new Error("functions/lib-modules/ledger.js is missing; run: npm run build -w @agent-civilizations/schema -w @agent-civilizations/verify && npm run build -w functions");
  const backend = await import(pathToFileURL(p).href);
  const verify = await import("@agent-civilizations/verify");
  return { backend, verify };
}

export const COLLECTIONS = ["ledger", "ledgerHead", "ledgerCheckpoints"];

/** Copy the chain state of a target (read only) into an in-memory Firestore. */
export async function snapshotToFake(db, bundle) {
  const { fakeFirestore } = await import(pathToFileURL(join(REPO, "functions/src/__fixtures__/fakeFirestore.mjs")).href);
  const fake = fakeFirestore();
  if (db) {
    for (const c of COLLECTIONS) {
      for (const d of (await db.collection(c).get()).docs) fake._seed(c, d.id, d.data());
    }
  } else if (bundle) {
    for (const r of bundle.records ?? []) fake._seed("ledger", r.id, r);
    for (const c of bundle.checkpoints ?? []) fake._seed("ledgerCheckpoints", c.id, c);
    if (bundle.head) fake._seed("ledgerHead", "main", bundle.head);
  }
  return fake;
}

export function readJsonFile(p, what) {
  let text;
  try {
    text = readFileSync(p, "utf8");
  } catch (err) {
    throw new UsageError(`cannot read ${what} ${p}: ${err.code ?? err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${what} ${p} is not valid JSON`);
  }
}

/**
 * A production MINT needs a clean `preflight.mjs --phase mint` on this exact commit within
 * 24 hours. (A WITHDRAWAL never does.) `repo` and `now` are parameters for the tests.
 */
export function requirePreflightStamp(phase, { repo = REPO, now = Date.now(), maxAgeHours = 24 } = {}) {
  let s;
  try {
    s = JSON.parse(readFileSync(join(repo, "private", "gate", `preflight-${phase}.json`), "utf8"));
  } catch {
    throw new GateError(`not-approved: no passing preflight on file. Run: node scripts/ledger/preflight.mjs --phase ${phase}`);
  }
  let head;
  try {
    head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new GateError("not-approved: cannot read git HEAD, so the preflight stamp cannot be matched to a commit");
  }
  if (s?.phase !== phase) throw new GateError(`not-approved: the stamp on file is for phase '${s?.phase}', not '${phase}': run preflight --phase ${phase}`);
  if (s.head !== head) throw new GateError(`not-approved: the ${phase} preflight was for commit ${String(s.head).slice(0, 8)}, HEAD is ${head.slice(0, 8)}: run it again`);
  const at = Date.parse(s.at);
  if (!(now - at < maxAgeHours * 36e5) || !(at <= now + 6e4)) throw new GateError(`not-approved: the ${phase} preflight is older than ${maxAgeHours} h (or dated in the future): run it again`);
  return s;
}

/** The 13 checklist numbers an approval must answer (approve.mjs). */
export const CHECKLIST_ITEMS = 13;

/**
 * The approval for exactly these draft bytes: private/approvals/<sha256>.json, written by
 * approve.mjs after preview.mjs. Any edit to the draft changes the hash and voids it.
 */
export function requireApproval(draftBytes, { repo = REPO, privateDir = join(repo, "private") } = {}) {
  const sha = sha256Hex(draftBytes);
  const f = join(privateDir, "approvals", `${sha}.json`);
  let a;
  try {
    a = JSON.parse(readFileSync(f, "utf8"));
  } catch {
    throw new GateError(`not-approved: no approval for this draft (sha256 ${sha.slice(0, 12)}...). Any edit voids an approval. Run preview.mjs, then approve.mjs on the file`);
  }
  if (a?.draftSha256 !== sha) throw new GateError(`not-approved: ${f} names a different draft hash`);
  const answers = a.answers ?? {};
  for (let i = 1; i <= CHECKLIST_ITEMS; i++) {
    if (typeof answers[i] !== "string" || answers[i].trim() === "") throw new GateError(`not-approved: checklist item ${i} is unanswered in the approval`);
  }
  if (typeof a.approvedAt !== "string" || typeof a.previewedAt !== "string") throw new GateError("not-approved: the approval has no preview or approval time");
  return a;
}

/** Both gates, in order, for a real production write. Throws GateError. */
export function requireProductionMintGate(draftBytes, opts = {}) {
  requirePreflightStamp("mint", opts);
  return requireApproval(draftBytes, opts);
}

/** Is this target a real write to the production project? */
export const isProductionWrite = (target) => target.write && target.mode === "project" && target.project === PROD_PROJECT;

/** Append one line to the operator log (private/operator-log.jsonl): who confirmed what, when. */
export function logOperator(entry, { privateDir = DEFAULT_PRIVATE_DIR, now = () => new Date() } = {}) {
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  appendFileSync(join(privateDir, "operator-log.jsonl"), JSON.stringify({ at: now().toISOString(), ...entry }) + "\n", { mode: 0o600 });
}

/**
 * The guard shared by the emulator-only tools (preview, rehearse, dry-run): a loopback
 * emulator and a demo- project, from the environment. Returns {host, project}. Throws UsageError.
 */
export function requireDemoEmulator(env = process.env) {
  const host = env.FIRESTORE_EMULATOR_HOST;
  if (!host || !LOOPBACK.test(host)) throw new UsageError("FIRESTORE_EMULATOR_HOST must be a loopback emulator (use `firebase emulators:exec --only firestore --project demo-...`)");
  const project = env.GCLOUD_PROJECT || "";
  if (!project.startsWith("demo-")) throw new UsageError(`the project id must start with demo- (got '${project || "nothing"}'); set GCLOUD_PROJECT or use emulators:exec --project demo-...`);
  return { host, project };
}

/**
 * Re-run `script argv` inside its own Firestore emulator (firebase emulators:exec, a demo- project; needs Java 21+),
 * for the emulator-only tools run by hand. Returns the exit code.
 */
export function reexecInEmulator(script, argv, project, env = process.env) {
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const cmd = [process.execPath, script, ...argv].map(q).join(" ");
  const childEnv = { ...env, AC_EMULATOR_INNER: "1" };
  if (!childEnv.JAVA_HOME && existsSync("/opt/homebrew/opt/openjdk@21")) childEnv.JAVA_HOME = "/opt/homebrew/opt/openjdk@21";
  const r = spawnSync("npx", ["firebase", "emulators:exec", "--only", "firestore", "--project", project, cmd], { cwd: REPO, stdio: "inherit", env: childEnv });
  return r.status ?? 1;
}

export const hexOf = (c) => c.slice(3);
export const C_RE = /^c1:[0-9a-f]{64}$/;

/** Show enough of a value to recognise it without printing it in full. */
export function mask(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return `<${s.length} chars>`;
}

/** Run a CLI main(), mapping UsageError to exit 64, a refused gate or any other error to exit 1. */
export async function run(main) {
  try {
    process.exitCode = (await main()) ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      process.exitCode = 64;
    } else if (err instanceof GateError) {
      console.error(`refused: ${err.message}`);
      process.exitCode = 1;
    } else {
      console.error(`error: ${err?.code ? `[${err.code}] ` : ""}${err?.message ?? err}`);
      process.exitCode = 1;
    }
  }
}
