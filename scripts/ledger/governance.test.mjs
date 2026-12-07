// governance.mjs on temporary copies of the real LICENSE-LEDGER, plus checks on the committed tip.
// No network, no git writes. Usage: node scripts/ledger/governance.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PLACEHOLDER, byteProblem, stamp, tagCommand, validDate } from "./governance.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const CLI = join(HERE, "governance.mjs");
const committed = readFileSync(join(REPO, "LICENSE-LEDGER"));
// Before the governance commit the file holds the placeholder; after it, a stamped date.
// Either way the tests below run against the unstamped form.
const STAMPED = /Version 1\. Effective: \d{4}-\d{2}-\d{2}/;
const isStamped = STAMPED.test(committed.toString("utf8"));
const real = isStamped ? Buffer.from(committed.toString("utf8").replace(STAMPED, PLACEHOLDER)) : committed;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const cli = (root, ...a) => spawnSync(process.execPath, [CLI, "--root", root, ...a], { encoding: "utf8" });
const fresh = () => {
  const root = mkdtempSync(join(tmpdir(), "gov-"));
  mkdirSync(join(root, "scripts/ledger"), { recursive: true });
  writeFileSync(join(root, "LICENSE-LEDGER"), real);
  return root;
};

// The unstamped form holds the placeholder exactly once, and is byte-clean.
assert.equal(real.toString("utf8").split(PLACEHOLDER).length - 1, 1, "LICENSE-LEDGER must hold the placeholder once (before stamping)");
assert.equal(byteProblem(real.toString("utf8")), null);
const PIN = join(REPO, "scripts/ledger/license-ledger.sha256");
if (isStamped) {
  assert.ok(existsSync(PIN), "a stamped LICENSE-LEDGER needs its pin file");
  assert.equal(readFileSync(PIN, "utf8").trim(), `${sha(committed)}  LICENSE-LEDGER`, "the pin is the hash of the committed bytes");
} else {
  assert.equal(existsSync(PIN), false, "no pin file before the governance commit");
}

// Dates.
for (const ok of ["2026-12-10", "2028-02-29"]) assert.ok(validDate(ok));
for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "20261210", "", null, "2026-12-10T00:00"]) assert.ok(!validDate(bad), String(bad));

// Pure stamp: deterministic, changes only the one line, hash is of the exact bytes.
const a = stamp(real.toString("utf8"), "2026-12-10");
const b = stamp(real.toString("utf8"), "2026-12-10");
assert.equal(a.text, b.text);
assert.equal(a.hash, b.hash);
assert.equal(a.hash, sha(Buffer.from(a.text)));
assert.equal(a.text.replace("Version 1. Effective: 2026-12-10", PLACEHOLDER), real.toString("utf8"));
assert.notEqual(stamp(real.toString("utf8"), "2026-12-11").hash, a.hash);
assert.equal(stamp(a.text, "2026-12-10").text, a.text, "same date again is a no-op");
assert.throws(() => stamp(a.text, "2026-12-11"), /already stamped/);
assert.throws(() => stamp(real.toString("utf8"), "2026-02-30"), /calendar date/);
assert.throws(() => stamp(real.toString("utf8").replace(/\n$/, "\r\n"), "2026-12-10"), /byte-clean/);
assert.throws(() => stamp(real.toString("utf8") + "\n", "2026-12-10"), /byte-clean/);
assert.throws(() => stamp(`${PLACEHOLDER}\n${PLACEHOLDER}\n`, "2026-12-10"), /2 times/);
assert.throws(() => stamp("no date line\n", "2026-12-10"), /no placeholder/);

// CLI: writes the three files, prints the tag command, is repeatable, and agrees with preflight's own regex and hash rule.
{
  const root = fresh();
  assert.equal(cli(root).status, 1, "no --date is an error");
  const dry = cli(root, "--date", "2026-12-10", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(readFileSync(join(root, "LICENSE-LEDGER")), real, "dry run writes nothing");
  assert.equal(existsSync(join(root, "private")), false);

  const r = cli(root, "--date", "2026-12-10");
  assert.equal(r.status, 0, r.stderr);
  const stamped = readFileSync(join(root, "LICENSE-LEDGER"));
  const hash = sha(stamped);
  assert.match(r.stdout, new RegExp(`git tag -s license-ledger-v1 .*sha256 ${hash}`));
  assert.ok(r.stdout.includes(tagCommand("2026-12-10", hash)));
  assert.match(stamped.toString("utf8"), /^Version 1\. Effective: (\d{4}-\d{2}-\d{2})\s*$/m); // preflight's regex
  assert.equal(readFileSync(join(root, "scripts/ledger/license-ledger.sha256"), "utf8").trim().split(/\s+/)[0], hash);
  const ev = JSON.parse(readFileSync(join(root, "private/gate/license-ledger.json"), "utf8"));
  assert.deepEqual([ev.sha256, ev.effectiveDate, ev.version, ev.bytes], [hash, "2026-12-10", 1, stamped.length]);
  assert.equal(ev.tagCommand, tagCommand("2026-12-10", hash));

  const evBytes = readFileSync(join(root, "private/gate/license-ledger.json"));
  assert.equal(cli(root, "--date", "2026-12-10").status, 0, "re-run is fine");
  assert.deepEqual(readFileSync(join(root, "LICENSE-LEDGER")), stamped);
  assert.deepEqual(readFileSync(join(root, "private/gate/license-ledger.json")), evBytes, "evidence is byte-identical on re-run");
  assert.equal(cli(root, "--date", "2026-12-11").status, 1, "a second, different date is refused");
  assert.deepEqual(readFileSync(join(root, "LICENSE-LEDGER")), stamped);

  assert.equal(cli(root, "--check").status, 0);
  writeFileSync(join(root, "scripts/ledger/license-ledger.sha256"), `${"0".repeat(64)}  LICENSE-LEDGER\n`);
  assert.equal(cli(root, "--check").status, 1, "a wrong pin fails --check");
}
// Two independent roots, same date: identical bytes and hash.
{
  const x = fresh(), y = fresh();
  cli(x, "--date", "2027-01-02");
  cli(y, "--date", "2027-01-02");
  assert.deepEqual(readFileSync(join(x, "LICENSE-LEDGER")), readFileSync(join(y, "LICENSE-LEDGER")));
}
// --check on the placeholder fails.
assert.equal(cli(fresh(), "--check").status, 1);

// The charter field names agree across the schema, the verifier's table, and the preflight check.
const read = (p) => readFileSync(join(REPO, p), "utf8");
for (const f of ["packages/schema/src/ledger.ts", "packages/schema/src/ledgerFields.ts", "packages/verify/src/ledgerTable.ts", "scripts/ledger/preflight.mjs"]) {
  assert.ok(read(f).includes("licenseLedgerSha256"), `${f} names licenseLedgerSha256`);
  assert.ok(read(f).includes("licenseLedgerVersion"), `${f} names licenseLedgerVersion`);
}
assert.match(read("packages/schema/src/ledger.ts"), /licenseLedgerVersion: z\.literal\(1\)/);
assert.ok(!/licenseDataSha256/.test(read("packages/schema/src/ledgerFields.ts")), "old name must not appear in the schema field table");
console.log("governance.test: ok");
