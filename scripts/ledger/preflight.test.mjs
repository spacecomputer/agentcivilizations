// preflight.mjs, as a real process, on a temporary git repository that holds every file-based gate.
// Each gate file is removed in turn and the matching check must fail (and only that one). No network,
// no emulator, no build. Usage: node scripts/ledger/preflight.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const PREFLIGHT = join(HERE, "preflight.mjs");
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
const pf = (repo, ...a) => spawnSync(process.execPath, [PREFLIGHT, "--repo", repo, ...a], { encoding: "utf8", timeout: 60_000, env });

const FROZEN = [
  "packages/schema/src/ledger.ts", "packages/schema/src/ledgerFields.ts", "packages/schema/src/ledgerPrimitives.ts",
  "packages/schema/src/agents.ts", "packages/schema/src/inclusion.ts", "packages/schema/src/wording.ts",
  "packages/verify/src/ledgerTable.ts", "packages/verify/src/ledger.ts", "packages/verify/src/commit.ts", "functions/src/ledger.ts",
];
const KEYS = ["license-file", "counsel", "drafts-reviewed", "rehearsal", "format-freeze", "wording", "ots-live", "pages-signoff", "listing", "takedown-drill"];
const ONLY = KEYS.join(",");
const REAL_STAMP = join(REPO, "private/gate/preflight-mint.json");
const stampBefore = existsSync(REAL_STAMP) ? statSync(REAL_STAMP).mtimeMs : null;
const sha = (b) => createHash("sha256").update(b).digest("hex");

function build() {
  const repo = mkdtempSync(join(tmpdir(), "preflight-"));
  const put = (rel, text) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  const g = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  const licence = "Fictional data licence\nVersion 1. Effective: 2026-12-01\nBe nice.\n";
  put("LICENSE-LEDGER", licence);
  put("scripts/ledger/license-ledger.sha256", `${sha(licence)}  LICENSE-LEDGER\n`);
  for (const f of FROZEN) put(f, `// ${f}\n`);
  put("functions/src/opentimestamps.ts", "// ots\n");
  put("functions/src/feeds.ts", "// feeds\n");
  put("apps/web/public/llms.txt", "# llms\n");
  for (const f of ["apps/web/app/about/page.tsx", "apps/web/app/not-found.tsx", "docs/RETRACTIONS.md"]) put(f, "text may be withdrawn from display\n");
  put("apps/web/app/hacks/page.hacks.tsx", "// page\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  const head = g("rev-parse", "HEAD");
  put("private/drafts/release-0/10-subject-a.json", JSON.stringify({ kind: "subject", body: { name: "Fictional Lab" } }));
  put("private/drafts/release-0/20-hack-a.json", JSON.stringify({ kind: "hack", body: {} }));
  put("private/gate/counsel-answers.md", `Received: 2026-12-02\nFrom: Fictional LLP\n\n${Array.from({ length: 10 }, (_, i) => `## Q${i + 1}\nA real answer to question ${i + 1}, long enough to count as one.\n`).join("\n")}`);
  put("private/gate/ots-live.json", JSON.stringify({ at: new Date().toISOString(), head, ok: true }));
  put("private/gate/pages-signoff.json", JSON.stringify({ approvedAt: "2026-12-03", commit: head }));
  put("private/gate/takedown-drill.json", JSON.stringify({ at: new Date().toISOString(), steps: [1, 2, 3], passed: true }));
  assert.equal(pf(repo, "--mark-reviewed").status, 0);
  assert.equal(pf(repo, "--mark-frozen").status, 0);
  const drafts = {};
  for (const f of ["release-0/10-subject-a.json", "release-0/20-hack-a.json"]) drafts[f] = sha(readFileSync(join(repo, "private/drafts", f)));
  put("private/gate/rehearsal.json", JSON.stringify({ at: new Date().toISOString(), ok: true, drafts }));
  return { repo, g, put, head };
}

const outcome = (r) => {
  const text = r.stdout + r.stderr;
  const failed = [...text.matchAll(/^\s*FAIL\s+\[([a-z-]+)\]/gm)].map((m) => m[1]);
  const passed = [...text.matchAll(/^\s*PASS\s+\[([a-z-]+)\]/gm)].map((m) => m[1]);
  return { failed, passed, text };
};

// ---- the all-good tree passes every file-based gate
{
  const { repo } = build();
  const r = pf(repo, "--phase", "mint", "--only", ONLY);
  const o = outcome(r);
  assert.equal(r.status, 0, o.text);
  assert.deepEqual(o.passed.sort(), [...KEYS].sort());
  assert.match(o.text, /PREFLIGHT PASSED/);
  assert.equal(existsSync(join(repo, "private/gate/preflight-mint.json")), false, "a partial or test-hook run never writes a stamp");
}

// ---- remove each gate file in turn: exactly the matching check fails
const CASES = [
  ["LICENSE-LEDGER", "license-file"],
  ["scripts/ledger/license-ledger.sha256", "license-file"],
  ["private/gate/counsel-answers.md", "counsel"],
  ["private/drafts/REVIEWED.json", "drafts-reviewed"],
  ["private/gate/rehearsal.json", "rehearsal"],
  ["private/gate/format-freeze.json", "format-freeze"],
  ["private/gate/ots-live.json", "ots-live"],
  ["private/gate/pages-signoff.json", "pages-signoff"],
  ["private/gate/takedown-drill.json", "takedown-drill"],
  ["apps/web/app/about/page.tsx", "wording"],
  ["apps/web/app/not-found.tsx", "wording"],
  ["docs/RETRACTIONS.md", "wording"],
  ["functions/src/feeds.ts", "listing"],
  ["apps/web/public/llms.txt", "listing"],
  ["packages/verify/src/ledger.ts", "format-freeze"],
  ["functions/src/ledger.ts", "format-freeze"],
];
for (const [file, key] of CASES) {
  const { repo } = build();
  rmSync(join(repo, file));
  const r = pf(repo, "--phase", "mint", "--only", ONLY);
  const o = outcome(r);
  assert.equal(r.status, 1, `${file}: ${o.text}`);
  assert.ok(o.failed.includes(key), `removing ${file} must fail [${key}]; failed: ${o.failed.join(",")}\n${o.text}`);
  // only checks that read that file fail (a removed frozen file also fails nothing else here)
  assert.ok(o.failed.every((k) => k === key), `removing ${file} failed more than [${key}]: ${o.failed.join(",")}`);
  assert.match(o.text, /PREFLIGHT FAILED/);
}

// ---- edits, not just absences
{
  const { repo, put } = build();
  put("private/drafts/release-0/20-hack-a.json", JSON.stringify({ kind: "hack", body: { edited: true } }));
  let o = outcome(pf(repo, "--phase", "mint", "--only", ONLY));
  assert.deepEqual([...o.failed].sort(), ["drafts-reviewed", "rehearsal"], "an edited draft un-reviews it and voids the rehearsal");
  put("private/drafts/release-0/30-claim-new.json", JSON.stringify({ kind: "claim", body: {} }));
  o = outcome(pf(repo, "--phase", "mint", "--only", ONLY));
  assert.ok(o.failed.includes("rehearsal") && o.failed.includes("drafts-reviewed"), "a new draft is unreviewed and unrehearsed");
}
{
  const { repo, put } = build();
  put("packages/schema/src/wording.ts", "// edited after the freeze was approved\n");
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed, ["format-freeze"]);
}
{
  const { repo, put } = build();
  const text = readFileSync(join(repo, "private/gate/counsel-answers.md"), "utf8");
  put("private/gate/counsel-answers.md", text.replace("A real answer to question 4, long enough to count as one.", "TODO"));
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed, ["counsel"]);
}
{
  const { repo, put } = build();
  put("LICENSE-LEDGER", "Fictional data licence\nVersion 1. Effective: 2099-01-01\n");
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed, ["license-file"], "a future effective date, and a hash that no longer matches the pin");
}
{
  const { repo, put, g } = build();
  put("apps/web/app/hacks/page.hacks.tsx", "// changed after sign-off\n");
  g("add", "-A");
  g("commit", "-qm", "page change");
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed, ["pages-signoff"]);
  put("private/gate/ots-live.json", JSON.stringify({ at: "2020-01-01T00:00:00.000Z", head: g("rev-parse", "HEAD"), ok: true }));
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed.sort(), ["ots-live", "pages-signoff"], "a stale OTS marker fails");
  put("private/gate/takedown-drill.json", JSON.stringify({ at: new Date().toISOString(), steps: [1, 2], passed: true }));
  assert.ok(outcome(pf(repo, "--phase", "mint", "--only", ONLY)).failed.includes("takedown-drill"), "a drill that skipped step 3 fails");
}

// ---- the owner waiver: stands in for counsel in the mint phase only, and only when complete and fresh
{
  const { repo, put } = build();
  rmSync(join(repo, "private/gate/counsel-answers.md"));
  const today = new Date().toISOString().slice(0, 10);
  const statement = "I am going ahead without counsel's written answers and accept the risk of that decision.";
  assert.ok(outcome(pf(repo, "--phase", "mint", "--only", "counsel")).failed.includes("counsel"), "no answers and no waiver fails");
  put("private/gate/waiver.md", `Waived: counsel\nBy: Fictional Owner\nDate: ${today}\n\n${statement}\n`);
  assert.deepEqual(outcome(pf(repo, "--phase", "mint", "--only", "counsel")).failed, [], "a complete waiver passes in the mint phase");
  assert.match(pf(repo, "--phase", "mint", "--only", "counsel").stdout, /WAIVED by the owner/);
  assert.ok(outcome(pf(repo, "--phase", "public", "--only", "counsel")).failed.includes("counsel"), "the public phase never accepts the waiver");
  put("private/gate/waiver.md", `Waived: mailboxes\nBy: Fictional Owner\nDate: ${today}\n\n${statement}\n`);
  assert.ok(outcome(pf(repo, "--phase", "mint", "--only", "counsel")).failed.includes("counsel"), "a waiver for something else does not cover counsel");
  put("private/gate/waiver.md", `Waived: counsel\nBy: Fictional Owner\nDate: ${today}\n\nok\n`);
  assert.ok(outcome(pf(repo, "--phase", "mint", "--only", "counsel")).failed.includes("counsel"), "a one-word statement is not a waiver");
  put("private/gate/waiver.md", `Waived: counsel\nBy: Fictional Owner\nDate: 2020-01-01\n\n${statement}\n`);
  assert.ok(outcome(pf(repo, "--phase", "mint", "--only", "counsel")).failed.includes("counsel"), "a stale waiver fails");
}

// ---- usage
{
  const { repo } = build();
  assert.equal(pf(repo, "--phase", "mint", "--only", "no-such-check").status, 64);
  assert.equal(pf(repo, "--phase", "nope").status, 64);
  assert.equal(pf(repo, "--phase", "mint", "--offline").status, 64, "--offline is for the landing phase only");
  assert.equal(pf(repo).status, 64, "a phase is required");
}

// ---- the real repository is untouched: no stamp was written by any run above
assert.equal(existsSync(REAL_STAMP) ? statSync(REAL_STAMP).mtimeMs : null, stampBefore);
console.log("preflight.test: ALL PASS");
