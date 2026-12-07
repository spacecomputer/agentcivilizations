// The verify CLI's ledger flags, run as a real process against fictional
// files. No network: every --ledger here is a local file.
//
// Usage: node packages/verify/src/ledger-cli.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFixture, clone, reseal } from "./__fixtures__/ledgerFixture.mjs";

const cli = join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const dir = mkdtempSync(join(tmpdir(), "ledger-cli-"));
const fx = await buildFixture();

const write = (name, data) => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(data));
  return p;
};
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    // Never reach a real endpoint, even by mistake.
    env: { ...process.env, FIRESTORE_BASE: "http://127.0.0.1:9/unreachable" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const bundle = (over = {}) => ({ records: fx.records, checkpoints: fx.checkpoints, head: fx.head, ...over });

const good = write("good.json", bundle());
const reveals = write("reveals.json", fx.reveals);

// ---- --ledger, both argument styles ----
{
  const a = run("--ledger", good);
  assert.equal(a.code, 0, a.out + a.err);
  assert.match(a.out, /VERIFIED\s+9 ledger records/);
  assert.match(a.out, /3 checkpoints match/);
  const b = run(`--ledger=${good}`);
  assert.equal(b.code, 0);
  const j = run("--ledger", good, "--json");
  assert.equal(JSON.parse(j.out).ledger.ok, true);
}

// ---- tamper / delete / reorder / wrong prevHash exit 2 ----
{
  const tampered = clone(fx.records);
  tampered[3].sector = "finance";
  const t = run("--ledger", write("tamper.json", bundle({ records: tampered })));
  assert.equal(t.code, 2, t.out);
  assert.match(t.out, /BROKEN/);
  assert.match(t.out, new RegExp(`contentHash ${fx.ids.hk}`));

  const deleted = clone(fx.records).filter((r) => r.id !== fx.ids.hk);
  assert.equal(run("--ledger", write("deleted.json", bundle({ records: deleted }))).code, 2);

  const lastGone = clone(fx.records).slice(0, -1);
  assert.equal(run("--ledger", write("last.json", bundle({ records: lastGone }))).code, 2, "dropping the newest record");

  const swapped = clone(fx.records);
  [swapped[4].seq, swapped[5].seq] = [swapped[5].seq, swapped[4].seq];
  assert.equal(run("--ledger", write("swap.json", bundle({ records: swapped }))).code, 2);

  const relinked = clone(fx.records);
  relinked[5].prevHash = "0".repeat(64);
  await reseal(relinked[5]);
  assert.equal(run("--ledger", write("prev.json", bundle({ records: relinked }))).code, 2);

  // Tamper with a bare array of records, no checkpoints at all.
  assert.equal(run("--ledger", write("bare.json", tampered)).code, 2);
}

// ---- --checkpoint ----
{
  const ok = run("--checkpoint", "2026-12-02", "--ledger", good);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /VERIFIED\s+checkpoint 2026-12-02/);
  assert.match(ok.out, new RegExp(fx.checkpoints[1].headHash));
  assert.equal(run("--checkpoint=2026-12-02", "--ledger", good).code, 0);

  const forged = clone(fx.checkpoints);
  forged[1].headHash = "f".repeat(64);
  const bad = run("--checkpoint", "2026-12-02", "--ledger", write("forged.json", bundle({ checkpoints: forged })));
  assert.equal(bad.code, 2);
  assert.match(bad.out, /MISMATCH\s+checkpoint 2026-12-02/);

  // Damage after the checkpoint does not fail an earlier checkpoint.
  const later = clone(fx.records);
  later[7].basis = "legal";
  assert.equal(run("--checkpoint", "2026-12-02", "--ledger", write("later.json", bundle({ records: later }))).code, 0);
  // ...but damage before it does.
  const before = clone(fx.records);
  before[1].name = "Other Lab";
  assert.equal(run("--checkpoint", "2026-12-02", "--ledger", write("before.json", bundle({ records: before }))).code, 2);

  assert.equal(run("--checkpoint", "2030-01-01", "--ledger", good).code, 1, "no such checkpoint");
}

// ---- --record and its aliases ----
{
  const ok = run("--record", fx.ids.hk, "--ledger", good);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /inside the 2026-12-02 checkpoint/);
  assert.match(ok.out, /no OpenTimestamps proof attached yet/);
  assert.equal(run("--claim", fx.ids.cl, "--ledger", good).code, 0, "--claim cl_x with a space parses as the record");
  assert.equal(run("--hack", fx.ids.hk2, "--ledger", good).code, 0);
  assert.equal(run("--record", fx.ids.hk, "--claim", fx.ids.cl, "--ledger", good).code, 64, "two different ids");

  const unsealed = run("--record", fx.ids.wd, "--ledger", write("noday3.json", bundle({ checkpoints: fx.checkpoints.slice(0, 2) })));
  assert.equal(unsealed.code, 1);
  assert.match(unsealed.out, /UNSEALED/);

  const tampered = clone(fx.records);
  tampered[4].hedges = [];
  const t = run("--record", fx.ids.hk, "--ledger", write("rec-tamper.json", bundle({ records: tampered })));
  assert.equal(t.code, 2, t.out);
  assert.equal(run("--record", "cl_01JYNOSUCHRECORD", "--ledger", good).code, 1);
}

// ---- --reveals ----
{
  const ok = run("--ledger", good, "--reveals", reveals);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /11 revealed-ok · 1 withdrawn · 0 unrevealed · 0 MISMATCH/);
  assert.match(ok.out, new RegExp(`withdrawn ${fx.ids.hk2}/victimC`), "the withdrawal is reported as withdrawn");

  const partial = write("partial.json", fx.reveals.filter((r) => r.fieldPath !== "/verbatimC"));
  const warn = run("--ledger", good, "--reveals", partial);
  assert.equal(warn.code, 0, "unrevealed is a warning");
  assert.match(warn.out, /WARNING\s+unrevealed cl_/);
  assert.match(warn.out, /1 unrevealed/);

  const wrong = clone(fx.reveals);
  wrong.find((r) => r.fieldPath === "/verbatimC").value = "we assess with low confidence";
  const bad = run("--ledger", good, "--reveals", write("wrong.json", wrong));
  assert.equal(bad.code, 2);
  assert.match(bad.out, /MISMATCH\s+cl_/);

  // Reveals alone default to the ledger file given; combined with a broken ledger they fail too.
  const tampered = clone(fx.records);
  tampered[3].sector = "finance";
  assert.equal(run("--ledger", write("rv-tamper.json", bundle({ records: tampered })), "--reveals", reveals).code, 2);

  // An object keyed by the commitment's hex is accepted too.
  const keyed = Object.fromEntries(fx.reveals.map((r) => [r.c.slice(3), { ...r, c: undefined }]));
  assert.equal(run("--ledger", good, "--reveals", write("keyed.json", keyed)).code, 0);
}

// ---- parser ----
{
  assert.equal(run().code, 64, "no arguments");
  assert.equal(run("--nonsense").code, 64, "unknown flags fail safe");
  assert.equal(run("--ledger", good, "--bogus", "x").code, 64);
  assert.equal(run("stray").code, 64);
  assert.equal(run("--record").code, 64, "a missing value");
  assert.equal(run("--checkpoint", "--ledger", good).code, 64, "a flag is not a value");
  assert.equal(run("--root=").code, 64, "an empty value");
  assert.equal(run("--help").code, 0);
  assert.match(run("--help").out, /--ledger/);
}

// ---- a retraction (the schema's array form) verifies, and the limits are stated ----
{
  const r = run("--ledger", good, "--record", fx.ids.rt);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, new RegExp(`VERIFIED\\s+${fx.ids.rt}`));
  assert.match(r.out, /OpenTimestamps proofs .* not validated/);
  const asString = clone(fx.records);
  asString[asString.length - 1].retracts = fx.ids.dp;
  await reseal(asString[asString.length - 1]);
  const bad = run("--ledger", write("retract-string.json", bundle({ records: asString, head: { ...fx.head, headHash: asString[asString.length - 1].contentHash } })));
  assert.equal(bad.code, 2, "the string form of `retracts` fails");
  assert.match(bad.out, /retracts/);
  // The full check says what it does not cover.
  const unsealedTail = run("--ledger", write("tail.json", bundle({ checkpoints: fx.checkpoints.slice(0, 2) })));
  assert.equal(unsealedTail.code, 0, unsealedTail.out);
  assert.match(unsealedTail.out, /NOTE\s+.*not sealed by any checkpoint/);
  assert.match(unsealedTail.out, /NOTE\s+OpenTimestamps proofs .* not validated/);
  const empty = run("--ledger", write("empty.json", { records: [], checkpoints: [] }));
  assert.equal(empty.code, 0, "an empty ledger (nothing minted yet) is not broken");
  assert.match(empty.out, /ledger empty/);
  assert.equal(JSON.parse(run("--ledger", write("empty2.json", []), "--json").out).ledger.empty, true);
  const headNoRecords = run("--ledger", write("headonly.json", { records: [], checkpoints: [], head: { seq: 0, headHash: "a".repeat(64) } }));
  assert.equal(headNoRecords.code, 2, "a head with no records behind it is broken");
  assert.equal(run("--ledger", write("empty3.json", { records: [] }), "--record", fx.ids.hk).code, 1, "a question about a record of an empty ledger has no answer");
  // The verify summary says what the retractions did.
  const withSummary = run("--ledger", good);
  assert.match(withSummary.out, /effective retractions: 1 direct, 0 by cascade, 0 ignored/);
}

console.log("ledger-cli: all checks passed");
