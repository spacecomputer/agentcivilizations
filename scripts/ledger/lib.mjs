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

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanForValues } from "../leak-scan.mjs";

export const PROD_PROJECT = "agent-civilizations";
export const PROD_FLAG = "i-am-the-owner-minting-to-production";
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_PRIVATE_DIR = join(REPO, "private");

export class UsageError extends Error {}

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

export const hexOf = (c) => c.slice(3);
export const C_RE = /^c1:[0-9a-f]{64}$/;

/** Show enough of a value to recognise it without printing it in full. */
export function mask(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return `<${s.length} chars>`;
}

/** Run a CLI main(), mapping UsageError to exit 64 and other errors to exit 1. */
export async function run(main) {
  try {
    process.exitCode = (await main()) ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      process.exitCode = 64;
    } else {
      console.error(`error: ${err?.code ? `[${err.code}] ` : ""}${err?.message ?? err}`);
      process.exitCode = 1;
    }
  }
}
