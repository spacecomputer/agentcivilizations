// Ledger hashing, chain verification, checkpoints, inclusion proofs and reveals.
// Every record is fictional.
//
// Usage: node packages/verify/src/ledger.test.mjs

import assert from "node:assert/strict";
import {
  checkReveals,
  computeLedgerHash,
  effectiveRetractions,
  effectiveRetractionsSummary,
  computeMerkleRoot,
  hashPreimage,
  ledgerCommitments,
  ledgerContentHash,
  ledgerHashPreimage,
  ledgerInclusionProof,
  normalizeLedgerBundle,
  verifyChain,
  verifyLedger,
  verifyLedgerInclusion,
} from "../dist/index.js";
import { buildFixture, clone, reseal, ulid } from "./__fixtures__/ledgerFixture.mjs";

const fx = await buildFixture();
const run = (records, extra = {}) =>
  verifyLedger(records, { checkpoints: fx.checkpoints, head: fx.head, now: fx.now, ...extra });
const codes = (r) => r.failures.map((f) => f.code);

// ---- the fixture itself is a valid ledger ----
{
  const r = await run(fx.records);
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, true);
  assert.equal(r.total, 9);
  assert.equal(r.verified, 9);
  assert.equal(r.checkpointsChecked, 3);
  assert.equal(fx.records[0].seq, 0, "the genesis charter is seq 0 and later records count from 1");
  assert.equal(fx.records[0].prevHash, null);
  assert.equal(fx.records[1].seq, 1);
  // The generic verifyChain accepts the ledger hash.
  assert.deepEqual(await verifyChain(fx.records, computeLedgerHash), { ok: true, verified: 9 });
}

// ---- preimage: everything except contentHash ----
{
  const rec = fx.records[3];
  const pre = ledgerHashPreimage(rec);
  assert.equal("contentHash" in pre, false);
  assert.deepEqual(Object.keys(pre).sort(), Object.keys(rec).filter((k) => k !== "contentHash").sort());
  assert.equal(await ledgerContentHash(rec), rec.contentHash);
  // A field the events chain treats as mutable is covered by the ledger.
  const withConfidence = { ...rec, confidence: "candidate" };
  assert.notEqual(await computeLedgerHash(withConfidence), rec.contentHash, "ledger records have no mutable fields");
  assert.equal("confidence" in hashPreimage({ confidence: "x", a: 1 }), false, "the events preimage is untouched");
  await assert.rejects(computeLedgerHash({ ...rec, schema: "ledger-v2" }), /ledger-v1/);
  await assert.rejects(computeLedgerHash({ ...rec, schema: undefined }), /ledger-v1/);
  await assert.rejects(computeLedgerHash({ ...rec, inclusionBasis: [{ value: 1.5 }] }), /non-integer/);
}

// ---- tamper a field ----
{
  const recs = clone(fx.records);
  recs[3].sector = "finance";
  const r = await run(recs);
  assert.equal(r.ok, false);
  const f = r.failures.find((x) => x.code === "contentHash");
  assert.equal(f.recordId, fx.ids.hk);
  assert.equal(f.seq, 3);
  assert.equal(r.verified, 8);
}

// ---- tamper and re-seal the record: the next record's prevHash gives it away ----
{
  const recs = clone(fx.records);
  recs[3].sector = "finance";
  await reseal(recs[3]);
  const r = await run(recs);
  assert.equal(r.ok, false);
  const next = r.failures.find((x) => x.code === "prevHash");
  assert.equal(next.recordId, fx.ids.cl, "the record after the edit no longer links");
  // Re-sealing a day's head record is caught by the checkpoint as well.
  const head = clone(fx.records);
  head[4].hedges = [];
  await reseal(head[4]);
  assert.ok(codes(await run(head)).includes("checkpoint-head"), "the day's checkpoint no longer matches");
}

// ---- delete a middle record ----
{
  const recs = clone(fx.records).filter((r) => r.id !== fx.ids.hk);
  const r = await run(recs);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes("seq"), "a gap in seq");
  assert.ok(codes(r).includes("prevHash"), "a broken link");
  assert.equal(r.failures.find((x) => x.code === "seq").recordId, fx.ids.cl);
}

// ---- delete the last record: the head and the checkpoint notice ----
{
  const recs = clone(fx.records).slice(0, -1);
  const r = await run(recs);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes("head"));
  assert.ok(codes(r).includes("checkpoint-head"), "the last checkpoint points at a record that is gone");
  // Even with neither checkpoints nor head, a ledger cut at the end is a valid prefix: the seals are what catch it.
  assert.equal((await verifyLedger(recs)).ok, true);
}

// ---- reorder: swap two records' places ----
{
  const recs = clone(fx.records);
  [recs[4].seq, recs[5].seq] = [recs[5].seq, recs[4].seq];
  const r = await run(recs);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes("contentHash"));
  assert.ok(codes(r).includes("prevHash"));
  // Re-sealing each swapped record is still caught by the links.
  await reseal(recs[4]);
  await reseal(recs[5]);
  const again = await run(recs);
  assert.equal(again.ok, false);
  assert.ok(codes(again).includes("prevHash"));
}

// ---- wrong prevHash ----
{
  const recs = clone(fx.records);
  recs[5].prevHash = "0".repeat(64);
  await reseal(recs[5]);
  const r = await run(recs);
  assert.equal(r.ok, false);
  assert.equal(r.failures.find((x) => x.code === "prevHash").recordId, recs[5].id);
}

// ---- bad seq ----
{
  const recs = clone(fx.records);
  recs[5].seq = 9;
  await reseal(recs[5]);
  const r = await run(recs);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes("seq"));
  const dup = clone(fx.records);
  dup[5].seq = 4;
  await reseal(dup[5]);
  assert.ok(codes(await run(dup)).includes("seq"), "a duplicate seq");
}

// ---- genesis ----
{
  const recs = clone(fx.records).slice(1);
  assert.ok(codes(await verifyLedger(recs)).includes("seq"), "the chain must start at seq 0");
  const two = clone(fx.records);
  two[2] = { ...two[2], kind: "charter", id: `ch_${two[2].id.slice(3)}` };
  await reseal(two[2]);
  assert.ok(codes(await verifyLedger(two)).includes("genesis"), "a second charter is refused");
}

// ---- forged checkpoints ----
{
  const forge = async (edit, expectCode) => {
    const cps = clone(fx.checkpoints);
    edit(cps);
    const r = await run(fx.records, { checkpoints: cps });
    assert.equal(r.ok, false, `forged ${expectCode} must fail`);
    assert.ok(codes(r).includes(expectCode), `expected ${expectCode}, got ${codes(r)}`);
  };
  await forge((c) => (c[1].headHash = "f".repeat(64)), "checkpoint-head");
  await forge((c) => (c[1].recordCount = 9), "checkpoint-count");
  await forge((c) => (c[1].firstSeq = 2), "checkpoint-range");
  await forge((c) => (c[2].prevCheckpointHash = "1".repeat(64)), "checkpoint-link");
  await forge((c) => (c[1].seq = c[1].seq + 1), "checkpoint-head");
  await forge((c) => (c[0].computedAt = "2026-12-01T12:00:00.000Z"), "checkpoint-time");
  await forge((c) => (c[1].id = "2026-12-2"), "checkpoint-id");
  // A seal for a day that has not finished.
  const r = await run(fx.records, { now: new Date("2026-12-03T12:00:00.000Z") });
  assert.ok(codes(r).includes("checkpoint-day"), "today cannot be sealed");
  // A checkpoint skipped: day 2 missing leaves a gap in the sealed seqs.
  const skipped = clone(fx.checkpoints).filter((c) => c.id !== "2026-12-02");
  const s = await run(fx.records, { checkpoints: skipped });
  assert.equal(s.ok, false);
  assert.ok(codes(s).includes("checkpoint-range"));
  // A record slipped into a sealed day after the seal.
  const late = clone(fx.records);
  const extra = { ...clone(late[2]), id: `sj_${"0".repeat(21)}9`, seq: 9, prevHash: late[8].contentHash, recordedAt: "2026-12-03T23:00:00.000Z" };
  await reseal(extra);
  late.push(extra);
  const lateResult = await run(late, { head: null });
  assert.ok(codes(lateResult).includes("checkpoint-range"), "a record on a sealed day outside the sealed range");
}

// ---- checkpoint with a Merkle root: the events register's tree code ----
{
  const cps = clone(fx.checkpoints);
  for (const cp of cps) {
    const day = fx.records.filter((r) => r.recordedAt.startsWith(cp.id)).map((r) => r.contentHash);
    cp.merkleRoot = await computeMerkleRoot(day);
  }
  assert.equal((await run(fx.records, { checkpoints: cps })).ok, true);
  cps[1].merkleRoot = "e".repeat(64);
  assert.ok(codes(await run(fx.records, { checkpoints: cps })).includes("checkpoint-merkle"));
}

// ---- no free text, no floats, typed ids ----
{
  const bad = async (edit, code) => {
    const recs = clone(fx.records);
    edit(recs);
    await reseal(recs[3]).catch(() => {}); // a float cannot be hashed; the stale hash stands
    const r = await run(recs, { checkpoints: [], head: null });
    assert.ok(codes(r).includes(code), `expected ${code}, got ${codes(r)}`);
  };
  await bad((r) => (r[3].title = "Example Corp network intrusion"), "free-text");
  await bad((r) => (r[3].victim = { name: "Example Corp" }), "free-text");
  await bad((r) => (r[3].sources = [{ url: "https://example.com" }]), "free-text");
  await bad((r) => (r[3].sector = "x".repeat(300)), "free-text");
  await bad((r) => (r[3].titleC = "Example Corp network intrusion"), "commitment");
  await bad((r) => (r[3].summaryC = "c1:xyz"), "commitment");
  await bad((r) => (r[3].inclusionBasis = [{ axis: "F", value: 1.5 }]), "float");
  await bad((r) => delete r[3].victimC, "kind-constraint");
  await bad((r) => (r[3].hackType = "prank"), "kind-constraint");
  await bad((r) => (r[3].partOf = `hk_${"1".repeat(26)}`), "reference");
  const wrongPrefix = clone(fx.records);
  wrongPrefix[3].id = `cl_${wrongPrefix[3].id.slice(3)}`;
  await reseal(wrongPrefix[3]);
  assert.ok(codes(await verifyLedger(wrongPrefix)).includes("id"), "an id prefix must match its kind");
  // subject names are the one clear-text exception, and only with the literal false.
  const subj = clone(fx.records);
  subj[1].isNaturalPerson = true;
  await reseal(subj[1]);
  assert.ok(codes(await verifyLedger(subj)).includes("kind-constraint"));
  const longName = clone(fx.records);
  longName[1].name = "n".repeat(61);
  await reseal(longName[1]);
  assert.ok(codes(await verifyLedger(longName)).includes("kind-constraint"));
}

// ---- withdrawal must name a real commitment ----
{
  const recs = clone(fx.records);
  recs[7].withdraws[0].c = `c1:${"a".repeat(64)}`;
  await reseal(recs[7]);
  assert.ok(codes(await run(recs, { checkpoints: [], head: null })).includes("reference"));
}

// ---- inclusion proofs ----
{
  const proof = ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.hk);
  assert.equal(proof.checkpoint.id, "2026-12-02");
  assert.deepEqual(proof.segment.map((r) => r.seq), [3, 4], "from the record to the day's head");
  const ok = await verifyLedgerInclusion(proof);
  assert.equal(ok.ok, true);
  assert.equal(ok.headHash, fx.checkpoints[1].headHash);

  const tampered = clone(proof);
  tampered.segment[1].verbatimC = `c1:${"b".repeat(64)}`;
  assert.equal((await verifyLedgerInclusion(tampered)).ok, false, "a changed record");

  const cut = clone(proof);
  cut.segment.pop();
  assert.equal((await verifyLedgerInclusion(cut)).ok, false, "a segment that stops short of the head");

  const forged = clone(proof);
  forged.checkpoint.headHash = "9".repeat(64);
  assert.equal((await verifyLedgerInclusion(forged)).ok, false, "a forged checkpoint");

  // The earliest record is covered by the first checkpoint; nothing covers a later one.
  assert.equal(ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.ch).checkpoint.id, "2026-12-01");
  assert.equal(ledgerInclusionProof(fx.records, fx.checkpoints.slice(0, 2), fx.ids.wd), null, "unsealed");
  assert.equal(ledgerInclusionProof(fx.records, fx.checkpoints, "cl_unknown"), null);
}

// ---- reveals ----
{
  const commitments = ledgerCommitments(fx.records);
  assert.equal(commitments.length, 8 + 2 + 2, "hack, claim and dispute commitments; the withdrawal's own are not counted");
  assert.ok(!commitments.some((c) => c.recordId === fx.ids.wd), "a withdrawal defines no commitment");

  const ok = await checkReveals(fx.records, fx.reveals);
  assert.equal(ok.ok, true);
  const status = (items, c) => items.find((i) => i.c === c).status;
  assert.equal(status(ok.items, fx.withdrawnC), "withdrawn", "a withdrawal names it and its reveal is gone");
  assert.equal(ok.items.filter((i) => i.status === "revealed-ok").length, 11);
  assert.equal(ok.items.filter((i) => i.status === "withdrawn").length, 1);
  assert.deepEqual(ok.warnings, []);

  // Missing reveal with no withdrawal: unrevealed, a warning, not a failure.
  const missing = fx.reveals.filter((r) => r.recordId !== fx.ids.cl || r.fieldPath !== "/verbatimC");
  const un = await checkReveals(fx.records, missing);
  assert.equal(un.ok, true);
  assert.equal(un.items.filter((i) => i.status === "unrevealed").length, 1);
  assert.equal(un.warnings.length, 1);

  // A reveal whose value does not reproduce the commitment: MISMATCH.
  const wrong = clone(fx.reveals);
  wrong.find((r) => r.fieldPath === "/verbatimC").value = "we assess with low confidence";
  const mm = await checkReveals(fx.records, wrong);
  assert.equal(mm.ok, false);
  assert.equal(mm.items.filter((i) => i.status === "MISMATCH").length, 1);

  // A reveal parked on the wrong record or path: MISMATCH.
  const moved = clone(fx.reveals);
  moved.find((r) => r.fieldPath === "/titleC").recordId = fx.ids.hk2;
  assert.equal((await checkReveals(fx.records, moved)).ok, false);

  // A withdrawn commitment whose reveal document was left behind: still withdrawn, but loudly.
  const leftover = await checkReveals(fx.records, [
    ...fx.reveals,
    {
      c: fx.withdrawnC,
      recordId: fx.ids.hk2,
      fieldPath: "/victimC",
      salt: "00".repeat(32),
      value: { name: "Example Corp", orgDomain: "example.com" },
    },
  ]);
  assert.equal(leftover.ok, false, "a leftover reveal that does not even verify is a MISMATCH");

  const kept = await checkReveals(fx.records, [...fx.reveals, fx.withdrawnReveal]);
  assert.equal(kept.ok, true, "a valid leftover reveal is a warning, not a failure");
  assert.equal(kept.items.find((i) => i.c === fx.withdrawnC).status, "withdrawn");
  assert.equal(kept.warnings.length, 1);

  // A reveal for nothing in the ledger is a warning.
  const orphan = await checkReveals(fx.records, [...fx.reveals, { c: `c1:${"c".repeat(64)}`, recordId: "hk_x", fieldPath: "/titleC", salt: "00".repeat(32), value: "x" }]);
  assert.equal(orphan.ok, true);
  assert.equal(orphan.orphans.length, 1);
}

// ---- input shapes ----
{
  assert.equal(normalizeLedgerBundle(fx.records).records.length, 9);
  const b = normalizeLedgerBundle({ records: fx.records, checkpoints: fx.checkpoints, head: fx.head, reveals: fx.reveals });
  assert.equal(b.checkpoints.length, 3);
  assert.equal(b.head.seq, 8);
  assert.equal(b.reveals.length, 11);
  assert.throws(() => normalizeLedgerBundle("nope"));
}

// ---- retraction: the schema's array of 1 to 10 distinct earlier ids, none the charter ----
{
  const rt = fx.records.find((r) => r.id === fx.ids.rt);
  assert.deepEqual(rt.retracts, [fx.ids.dp], "the fixture retraction uses the array form");
  assert.equal((await run(fx.records)).ok, true);
  const tryRetracts = async (retracts) => {
    const recs = clone(fx.records);
    const last = recs[recs.length - 1];
    last.retracts = retracts;
    await reseal(last);
    return verifyLedger(recs, { checkpoints: fx.checkpoints.slice(0, 2), now: fx.now });
  };
  assert.equal((await tryRetracts([fx.ids.dp, fx.ids.cl])).ok, true, "two distinct earlier ids");
  assert.ok(!(await tryRetracts(fx.ids.dp)).ok, "the string form is rejected");
  assert.ok(!(await tryRetracts([])).ok, "an empty list is rejected");
  assert.ok(!(await tryRetracts([fx.ids.dp, fx.ids.dp])).ok, "a repeated id is rejected");
  assert.ok(!(await tryRetracts([fx.ids.ch])).ok, "the charter cannot be retracted");
  assert.ok(!(await tryRetracts([`dp_${"1".repeat(26)}`])).ok, "an id that is not an earlier record");
  const many = [fx.ids.sjLab, fx.ids.sjModel, fx.ids.hk, fx.ids.cl, fx.ids.hk2, fx.ids.dp, fx.ids.wd];
  assert.ok(!(await tryRetracts([...many, ...many.map((_, i) => `sj_${String(i).padStart(26, "1")}`)])).ok, "more than 10 ids");
}

// ---- closed world: only the table's paths, in the table's shapes ----
{
  const withKey = async (edit) => {
    const recs = clone(fx.records);
    edit(recs[3]);
    await reseal(recs[3]);
    for (let i = 4; i < recs.length; i++) {
      recs[i].prevHash = recs[i - 1].contentHash;
      await reseal(recs[i]);
    }
    return verifyLedger(recs, { now: fx.now });
  };
  assert.equal((await withKey(() => {})).ok, true, "the relinked baseline verifies");
  assert.ok(codes(await withKey((r) => (r.campaignAnchors = { "*": "CVE-2026-0001" }))).includes("free-text"), 'a literal "*" key');
  assert.ok(!(await withKey((r) => (r["inclusionBasis/*"] = { axis: "F" }))).ok, "a slash in a key cannot alias a table path");
  assert.ok(!(await withKey((r) => (r.campaignAnchors = { cve: { 0: "CVE-2026-0001" } }))).ok, "an object where the table has an array");
  assert.ok(!(await withKey((r) => (r.campaignAnchors = { CVE: ["CVE-2026-0001"] }))).ok, "a case variant of a key");
  assert.ok(!(await withKey((r) => (r.provenance = [{ field: "/titleC", sourceId: "example-press", use: "quote", licence: "CC0-1.0", note: "x" }]))).ok, "an extra provenance key");
  assert.equal((await withKey((r) => (r.campaignAnchors = { cve: ["CVE-2026-0001", "CVE-2026-0002"], attackCampaign: "C0001" }))).ok, true, "typed anchors pass");
}

// ---- timestamps: real instants, and not in the future ----
{
  const at = async (edit, opts = {}) => {
    const recs = clone(fx.records);
    edit(recs);
    return verifyLedger(recs.slice(0, 8), { now: fx.now, ...opts });
  };
  const tail = async (recordedAt, opts = {}) => {
    const recs = clone(fx.records).slice(0, 8);
    const last = recs[7];
    last.recordedAt = recordedAt;
    await reseal(last);
    return verifyLedger(recs, { now: fx.now, checkpoints: [], ...opts });
  };
  void at;
  assert.equal((await tail("2026-12-03T10:00:00.000Z")).ok, true, "the baseline verifies");
  assert.ok(codes(await tail("2026-02-30T10:00:00.000Z")).includes("recordedAt"), "an impossible calendar day");
  assert.ok(codes(await tail("2026-12-03T24:00:00.000Z")).includes("recordedAt"), "hour 24");
  const near = await tail("2026-12-05T12:03:00.000Z");
  assert.ok(near.warnings.some((w) => /after now/.test(w)), "a few minutes ahead is a warning");
  assert.ok(codes(await tail("2026-12-05T13:00:00.000Z")).includes("recordedAt"), "an hour ahead fails");
  const cps = clone(fx.checkpoints);
  cps[0].computedAt = "2026-12-02T00:00:00";
  assert.ok(codes(await verifyLedger(fx.records, { checkpoints: cps, now: fx.now })).includes("checkpoint-time"), "computedAt without Z and ms");
  cps[0].computedAt = "2026-02-30T00:00:00.000Z";
  assert.ok(codes(await verifyLedger(fx.records, { checkpoints: cps, now: fx.now })).includes("checkpoint-time"), "impossible computedAt");
}

// ---- what a pass does not establish, stated in the result ----
{
  const r = await run(fx.records);
  assert.ok(r.limits.some((l) => /OpenTimestamps proofs .* not validated/.test(l)));
  assert.ok(!r.limits.some((l) => /not sealed by any checkpoint/.test(l)), "no tail: nothing unsealed");
  const tailed = await verifyLedger(fx.records, { checkpoints: fx.checkpoints.slice(0, 2), now: fx.now });
  assert.ok(tailed.limits.some((l) => /not sealed by any checkpoint/.test(l)), "an unsealed tail is stated");
  const none = await verifyLedger(fx.records, { now: fx.now });
  assert.ok(none.limits.some((l) => /9 records after seq -1/.test(l)), "with no checkpoints every record is unsealed");
  const empty = await verifyLedger([], {});
  assert.ok(!empty.ok && codes(empty).includes("empty"));
  assert.ok(!(await verifyLedger([], { head: { seq: 0, headHash: "a".repeat(64) } })).ok);
}

// ---- depth: a failure, not a crash ----
{
  let o = {};
  const root = o;
  for (let i = 0; i < 100000; i++) o = o.a = {};
  const recs = clone(fx.records);
  recs[3].campaignAnchors = root;
  const r = await verifyLedger(recs, { now: fx.now });
  assert.ok(codes(r).includes("depth"));
  await assert.rejects(computeLedgerHash({ schema: "ledger-v1", x: root }), /nests deeper/);
  const bundleRes = await checkReveals(recs, []);
  assert.ok(Array.isArray(bundleRes.items), "reveal checking survives a deep record too");
}

// ---- instants: exactly three fractional digits, so string order is time order ----
{
  const tail = async (recordedAt) => {
    const recs = clone(fx.records).slice(0, 8);
    recs[7].recordedAt = recordedAt;
    await reseal(recs[7]);
    return verifyLedger(recs, { now: fx.now });
  };
  assert.equal((await tail("2026-12-03T10:00:00.000Z")).ok, true);
  for (const bad of ["2026-12-03T10:00:00Z", "2026-12-03T10:00:00.5Z", "2026-12-03T10:00:00.50Z"]) {
    assert.ok(codes(await tail(bad)).includes("recordedAt"), bad);
  }
  // The same rule at the field table: a non-canonical instant is not a valid instant anywhere.
  const withHack = async (edit) => {
    const recs = clone(fx.records);
    edit(recs[0]);
    return verifyLedger(recs.slice(0, 1), { now: fx.now });
  };
  assert.ok((await withHack((r) => (r.recordedAt = "2026-12-01T10:00:00Z"))).failures.length > 0);
}

// ---- subject names: no URL, handle or mixed-script token ----
{
  const withName = async (name) => {
    const recs = clone(fx.records);
    recs[1].name = name;
    await reseal(recs[1]);
    for (let i = 2; i < recs.length; i++) {
      recs[i].prevHash = recs[i - 1].contentHash;
      await reseal(recs[i]);
    }
    return verifyLedger(recs, { now: fx.now });
  };
  assert.equal((await withName("Example Lab")).ok, true);
  for (const good of ["Node.js", "C++", "GPT-4o", "Claude 3.5 Sonnet"]) assert.equal((await withName(good)).ok, true, good);
  for (const bad of ["https://t.me/x", "a/b", "x: y", "trail ", "dou  ble", "Cl\u0430ude"]) {
    assert.ok(!(await withName(bad)).ok, JSON.stringify(bad));
  }
}

// ---- retractions: supersededBy ----
const BASE = fx.records.length; // 9
const T0 = Date.parse("2026-12-03T11:00:00.000Z");
// Append bodies to the fixture chain (fictional, unsealed tail).
async function extend(bodies, base = fx.records) {
  const recs = clone(base);
  for (const b of bodies) {
    const prev = recs[recs.length - 1];
    const rec = {
      schema: "ledger-v1",
      provenance: [],
      refs: [],
      ...b,
      recordedAt: new Date(T0 + recs.length * 1000).toISOString(),
      seq: prev.seq + 1,
      prevHash: prev.contentHash,
    };
    await reseal(rec);
    recs.push(rec);
  }
  return recs;
}
const verifyTail = (recs) => verifyLedger(recs, { now: fx.now });
const rtId = (n) => `rt_${ulid(50 + n)}`;
const clId = (n) => `cl_${ulid(60 + n)}`;
const hkId = (n) => `hk_${ulid(70 + n)}`;
// A second claim on the same hack, so a claim can be superseded by an earlier claim.
const claim2 = (n, extra = {}) => {
  const c = clone(fx.records.find((r) => r.id === fx.ids.cl));
  for (const k of ["schema", "provenance", "refs", "recordedAt", "seq", "prevHash", "contentHash"]) delete c[k];
  return { ...c, id: clId(n), ...extra };
};
{
  const recs = await extend([claim2(1)]);
  const ok = async (rt) => (await verifyTail(await extend([rt], recs)));
  const good = await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate", supersededBy: clId(1) });
  assert.equal(good.ok, true, JSON.stringify(good.failures));
  assert.equal((await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "takedown" })).ok, true, "takedown needs no replacement");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate" })).ok, "duplicate without supersededBy");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "provenance-error" })).ok, "provenance-error without supersededBy");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl, fx.ids.dp], reason: "duplicate", supersededBy: clId(1) })).ok, "two targets");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate", supersededBy: fx.ids.cl })).ok, "supersededBy equal to the target");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate", supersededBy: clId(9) })).ok, "not an earlier record");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate", supersededBy: fx.ids.hk })).ok, "a different kind from the target");
  assert.ok(!(await ok({ id: rtId(1), kind: "retraction", retracts: [fx.ids.cl], reason: "duplicate", supersededBy: 5 })).ok, "not an id");
}

// ---- retractions: the effective set ----
{
  const E = (recs) => effectiveRetractions(recs);
  // The fixture: one direct retraction (of the dispute), nothing else.
  const base = E(fx.records);
  assert.deepEqual([...base.byId.keys()], [fx.ids.dp]);
  assert.equal(base.byId.get(fx.ids.dp).via, "direct");
  assert.equal(base.byId.get(fx.ids.dp).retractionId, fx.ids.rt);
  assert.equal(base.byId.get(fx.ids.dp).reason, "misclassified");
  assert.deepEqual(base.ignored, []);
  assert.equal(effectiveRetractionsSummary(base), "effective retractions: 1 direct, 0 by cascade, 0 ignored");
  assert.equal((await verifyTail(fx.records)).summary[0], "effective retractions: 1 direct, 0 by cascade, 0 ignored");

  // Double retraction: the first wins, the second is ignored with a warning, not a failure.
  const dbl = await extend([{ id: rtId(1), kind: "retraction", retracts: [fx.ids.dp], reason: "hoax" }]);
  const dres = E(dbl);
  assert.equal(dres.byId.get(fx.ids.dp).reason, "misclassified", "first retraction wins");
  assert.equal(dres.byId.get(fx.ids.dp).retractionId, fx.ids.rt);
  assert.deepEqual(dres.ignored, [{ retractionId: rtId(1), id: fx.ids.dp, why: "already-retracted" }]);
  const dv = await verifyTail(dbl);
  assert.equal(dv.ok, true, "a double retraction does not fail the chain");
  assert.ok(dv.warnings.some((w) => w.includes(rtId(1)) && /already retracted/.test(w)));
  assert.equal(dv.summary[0], "effective retractions: 1 direct, 0 by cascade, 1 ignored");

  // A retraction of a retraction, and of a withdrawal: ignored with a warning.
  const meta = await extend([
    { id: rtId(2), kind: "retraction", retracts: [fx.ids.rt], reason: "hoax" },
    { id: rtId(3), kind: "retraction", retracts: [fx.ids.wd], reason: "hoax" },
  ]);
  const mres = E(meta);
  assert.deepEqual(mres.ignored.map((i) => [i.id, i.why]), [[fx.ids.rt, "target-is-retraction"], [fx.ids.wd, "target-is-withdrawal"]]);
  assert.equal(mres.byId.has(fx.ids.rt), false);
  assert.equal(mres.byId.has(fx.ids.wd), false);
  const mv = await verifyTail(meta);
  assert.equal(mv.ok, true);
  assert.equal(mv.warnings.filter((w) => /ignored/.test(w)).length, 2);

  // The charter is a hard failure, and is never in the effective set.
  const ch = await extend([{ id: rtId(4), kind: "retraction", retracts: [fx.ids.ch], reason: "hoax" }]);
  assert.ok(!(await verifyTail(ch)).ok, "retracting the charter fails verification");
  assert.equal(E(ch).byId.has(fx.ids.ch), false);
  assert.equal(E(ch).ignored[0].why, "target-is-charter");
  // An unknown or later id is a failure and ignored.
  const unk = await extend([{ id: rtId(5), kind: "retraction", retracts: [clId(8)], reason: "hoax" }]);
  assert.ok(!(await verifyTail(unk)).ok);
  assert.equal(E(unk).ignored[0].why, "unknown-target");

  // Cascade through the hack: the claim and nothing else.
  const viaHack = await extend([{ id: rtId(6), kind: "retraction", retracts: [fx.ids.hk], reason: "hoax" }]);
  const hres = E(viaHack);
  assert.deepEqual([...hres.byId.keys()].sort(), [fx.ids.cl, fx.ids.dp, fx.ids.hk].sort());
  assert.equal(hres.byId.get(fx.ids.cl).via, "hack");
  assert.equal(hres.byId.get(fx.ids.cl).rootId, fx.ids.hk);
  assert.equal(hres.byId.get(fx.ids.cl).retractionId, rtId(6));
  assert.equal(hres.byId.has(fx.ids.hk2), false, "a child hack (partOf) is not retracted");
  assert.equal(hres.byId.has(fx.ids.sjLab), false);
  assert.equal(effectiveRetractionsSummary(hres), "effective retractions: 2 direct, 1 by cascade, 0 ignored");
  assert.equal((await verifyTail(viaHack)).ok, true);

  // Cascade through a subject named by the claim (subject, claimant, deployer, evaluator).
  for (const [label, subject] of [["subjectIds", fx.ids.sjModel], ["claimantId", fx.ids.sjLab]]) {
    const r = E(await extend([{ id: rtId(7), kind: "retraction", retracts: [subject], reason: "takedown" }]));
    assert.equal(r.byId.get(fx.ids.cl)?.via, "subject", label);
    assert.equal(r.byId.get(fx.ids.cl).rootId, subject, label);
  }
  const agentSubject = (key) => async () => {
    const recs = await extend([
      { id: `sj_${ulid(80)}`, kind: "subject", name: "Example Deployer", isNaturalPerson: false, subjectKind: "vendor" },
      claim2(2, { agentAction: { context: "test-escape", outcome: "completed", [key]: `sj_${ulid(80)}` } }),
      { id: rtId(8), kind: "retraction", retracts: [`sj_${ulid(80)}`], reason: "takedown" },
    ]);
    const r = E(recs);
    assert.equal(r.byId.get(clId(2))?.via, "subject", key);
    assert.equal(r.byId.get(clId(2)).rootId, `sj_${ulid(80)}`);
    assert.equal(r.byId.has(fx.ids.cl), false, "the other claim names other subjects");
  };
  await agentSubject("deployerId")();
  await agentSubject("evaluatorId")();

  // Cascade is by reference, not by time: a claim minted after its hack was retracted is still retracted.
  const later = await extend([
    { id: rtId(9), kind: "retraction", retracts: [fx.ids.hk], reason: "hoax" },
    claim2(3),
  ]);
  assert.equal(E(later).byId.get(clId(3))?.via, "hack");

  // A dispute on a retracted record is inert history: it is not in the effective set.
  const disp = await extend([
    { id: rtId(10), kind: "retraction", retracts: [fx.ids.cl], reason: "hoax" },
    { id: `dp_${ulid(90)}`, kind: "dispute", targetId: fx.ids.cl, partyId: fx.ids.sjLab,
      statementC: fx.records.find((r) => r.id === fx.ids.dp).statementC, sourcesC: fx.records.find((r) => r.id === fx.ids.dp).sourcesC },
  ]);
  assert.equal(E(disp).byId.has(`dp_${ulid(90)}`), false);
  assert.equal((await verifyTail(disp)).ok, true, "a dispute of a retracted claim is allowed");

  // The function is pure and order-independent, and survives hostile input.
  assert.deepEqual([...E([...viaHack].reverse()).byId.keys()].sort(), [...hres.byId.keys()].sort());
  for (const junk of [[], [null], [{}], [{ id: "x", seq: 0, kind: "retraction", retracts: "nope" }], [{ id: "x", seq: 0, kind: "claim", subjectIds: 5, agentAction: 3 }]]) {
    assert.doesNotThrow(() => E(junk));
  }
}

// ---- a retraction with a two-id `retracts` verifies ----
{
  const recs = await extend([{ id: rtId(11), kind: "retraction", retracts: [fx.ids.dp, fx.ids.cl], reason: "hoax" }]);
  assert.equal((await verifyTail(recs)).ok, true);
  assert.equal(effectiveRetractions(recs).ignored.length, 1, "the dispute was already retracted; the claim is retracted");
  assert.ok(effectiveRetractions(recs).byId.has(fx.ids.cl));
}

console.log("ledger: all checks passed");
