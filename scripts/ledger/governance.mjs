// Governance commit helper: stamps the LICENSE-LEDGER effective date, pins its hash, prints the tag command.
// Run by the OWNER. Deterministic: the same --date on the same committed text gives the same bytes, hash and
// evidence on every machine (no clock, no randomness). Touches only the local files named below. It does not
// commit, tag, push or contact anything.
//
//   node scripts/ledger/governance.mjs --date 2026-12-10            stamp, pin, write evidence, print the tag command
//   node scripts/ledger/governance.mjs --date 2026-12-10 --dry-run  print what would change; write nothing
//   node scripts/ledger/governance.mjs --check                      verify a stamped file and its pin; write nothing
//
// Writes: LICENSE-LEDGER (the date line), scripts/ledger/license-ledger.sha256 ("<hash>  LICENSE-LEDGER", read
// by preflight's license-file check) and private/gate/license-ledger.json (gitignored evidence).
// The committed branch tip keeps the placeholder; stamp only at the governance commit, after counsel.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PLACEHOLDER = "Version 1. Effective: [YYYY-MM-DD, set at the governance commit]";
export const STAMPED = /^Version 1\. Effective: (\d{4}-\d{2}-\d{2})$/m;
export const TAG = "license-ledger-v1";

export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export function validDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Same rule as preflight's license-file check: LF only, no BOM, no trailing spaces, one final newline.
export function byteProblem(text) {
  if (text.includes("\r") || text.charCodeAt(0) === 0xfeff) return "CR or BOM present";
  if (/[ \t]+$/m.test(text)) return "trailing whitespace";
  if (!text.endsWith("\n") || text.endsWith("\n\n")) return "must end with exactly one newline";
  return null;
}

// Pure: text in, { text, hash } out, or throws. Idempotent for the same date; refuses a different one.
export function stamp(text, date) {
  if (!validDate(date)) throw new Error(`--date must be a real calendar date as YYYY-MM-DD, got ${JSON.stringify(date)}`);
  const bad = byteProblem(text);
  if (bad) throw new Error(`LICENSE-LEDGER is not byte-clean: ${bad}`);
  const placeholders = text.split(PLACEHOLDER).length - 1;
  let out;
  if (placeholders === 1) out = text.replace(PLACEHOLDER, `Version 1. Effective: ${date}`);
  else if (placeholders === 0) {
    const m = STAMPED.exec(text);
    if (!m) throw new Error("no placeholder and no `Version 1. Effective: YYYY-MM-DD` line found");
    if (m[1] !== date) throw new Error(`already stamped ${m[1]}; refusing to re-date to ${date} (git checkout LICENSE-LEDGER to reset)`);
    out = text;
  } else throw new Error(`placeholder appears ${placeholders} times; expected exactly one`);
  if ((out.match(/^Version 1\. Effective: /gm) ?? []).length !== 1) throw new Error("expected exactly one Effective line after stamping");
  return { text: out, hash: sha256(Buffer.from(out, "utf8")) };
}

export const tagCommand = (date, hash) => `git tag -s ${TAG} -m "LICENSE-LEDGER version 1, effective ${date}, sha256 ${hash}"`;

export function evidence(date, hash, bytes) {
  return { file: "LICENSE-LEDGER", version: 1, effectiveDate: date, sha256: hash, bytes, tag: TAG, tagCommand: tagCommand(date, hash) };
}

export function run(argv, { cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), log = console.log } = {}) {
  const args = { date: null, root: cwd, dry: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--date") args.date = argv[++i];
    else if (a === "--root") args.root = resolve(argv[++i]);
    else if (a === "--dry-run") args.dry = true;
    else if (a === "--check") args.check = true;
    else throw new Error(`unknown argument ${a}`);
  }
  const lic = join(args.root, "LICENSE-LEDGER");
  const pin = join(args.root, "scripts/ledger/license-ledger.sha256");
  const ev = join(args.root, "private/gate/license-ledger.json");
  const raw = readFileSync(lic);
  const text = raw.toString("utf8");

  if (args.check) {
    const m = STAMPED.exec(text);
    if (!m) throw new Error("not stamped: no `Version 1. Effective: YYYY-MM-DD` line");
    const bad = byteProblem(text);
    if (bad) throw new Error(`not byte-clean: ${bad}`);
    const hash = sha256(raw);
    const pinned = existsSync(pin) ? readFileSync(pin, "utf8").trim().split(/\s+/)[0] : null;
    if (pinned !== hash) throw new Error(`pin file says ${pinned ?? "(missing)"}, the file hashes to ${hash}`);
    log(`ok: effective ${m[1]}, sha256 ${hash}`);
    log(tagCommand(m[1], hash));
    return { date: m[1], hash };
  }

  if (!args.date) throw new Error("--date YYYY-MM-DD is required (or --check)");
  const { text: out, hash } = stamp(text, args.date);
  const bytes = Buffer.byteLength(out, "utf8");
  if (args.dry) log("dry run: nothing written");
  else {
    writeFileSync(lic, out);
    if (sha256(readFileSync(lic)) !== hash) throw new Error("hash of the bytes on disk differs from the computed hash");
    writeFileSync(pin, `${hash}  LICENSE-LEDGER\n`);
    mkdirSync(dirname(ev), { recursive: true });
    writeFileSync(ev, `${JSON.stringify(evidence(args.date, hash, bytes), null, 2)}\n`);
  }
  log(`effective ${args.date}, sha256 ${hash}, ${bytes} bytes`);
  log("charter fields: licenseLedgerSha256 = the hash above, licenseLedgerVersion = 1");
  log("next (you): git add LICENSE-LEDGER scripts/ledger/license-ledger.sha256 && git commit, then sign and push the tag:");
  log(tagCommand(args.date, hash));
  return { date: args.date, hash, bytes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run(process.argv.slice(2));
  } catch (e) {
    console.error(`governance: ${e.message}`);
    process.exit(1);
  }
}
