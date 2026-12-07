// Adversarial probes against the ledger verifier and the c1 commitment scheme.
// Every name is fictional. Run: node packages/verify/src/ledger.adversarial.test.mjs
//
// Each probe states the SECURE behaviour it wants. A probe that does not get
// it is a FINDING: it is printed with its repro and counted. Exit code 1 if
// any finding is open (set ADV_REPORT_ONLY=1 to always exit 0). This file is
// part of `npm test`: every probe now passes, so any regression is a failure.
import assert from "node:assert/strict";
import {
  canonicalize,
  checkReveals,
  computeCommitment,
  computeLedgerHash,
  ledgerInclusionProof,
  verifyLedger,
  verifyLedgerInclusion,
  verifyReveal,
  verifyCheckpoints,
} from "../dist/index.js";
import { decodeFirestore } from "../dist/firestore.js";
import { buildFixture, clone, reseal } from "./__fixtures__/ledgerFixture.mjs";

const fx = await buildFixture();
const run = (records, extra = {}) =>
  verifyLedger(records, { checkpoints: fx.checkpoints, head: fx.head, now: fx.now, ...extra });
const codes = (r) => r.failures.map((f) => f.code);

let blocked = 0;
const findings = [];
async function probe(name, fn) {
  try {
    await fn();
    blocked++;
  } catch (e) {
    findings.push({ name, why: e instanceof Error ? e.message.split("\n")[0] : String(e) });
  }
}

// Replace the last record (an unsealed tail would also do) and re-seal it so
// the chain, hash and head stay consistent: only the verifier's content rules
// can catch it.
async function withTail(edit, { fixHead = true } = {}) {
  const recs = clone(fx.records);
  const last = recs[recs.length - 1];
  edit(last);
  await reseal(last);
  const head = fixHead ? { ...fx.head, headHash: last.contentHash } : fx.head;
  // Drop the checkpoint that sealed the last record's day so the tail is unsealed.
  const cps = fx.checkpoints.slice(0, 2);
  return verifyLedger(recs, { checkpoints: cps, head, now: fx.now });
}
// Same, on a hack record appended after the fixture (an unsealed day 4).
async function withExtraHack(edit) {
  const recs = clone(fx.records);
  const base = recs.find((r) => r.id === fx.ids.hk);
  const prev = recs[recs.length - 1];
  const rec = clone(base);
  rec.id = "hk_01JY0000000000000000000099";
  rec.seq = prev.seq + 1;
  rec.prevHash = prev.contentHash;
  rec.recordedAt = "2026-12-04T08:00:00.000Z";
  rec.partOf = undefined;
  delete rec.partOf;
  edit(rec);
  await reseal(rec);
  recs.push(rec);
  return verifyLedger(recs, { checkpoints: fx.checkpoints, head: { seq: rec.seq, headHash: rec.contentHash }, now: fx.now });
}

// ------------------------------------------------ no-free-text, from the verifier
await probe("free text under a differently-cased forbidden key (Title) is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.Title = "Example Corp was breached by Fictional Actor"));
  assert.ok(!r.ok, "verifyLedger accepted a clear-text `Title` carrying a victim name");
});
await probe("free text in an unconstrained object (campaignAnchors) is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.campaignAnchors = { who: "Example Corp lost 4,000 customer records" }));
  assert.ok(!r.ok, "verifyLedger accepted a 40-character clear sentence inside campaignAnchors");
});
await probe("free text in inclusionBasis is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.inclusionBasis = ["Example Corp customers were affected"]));
  assert.ok(!r.ok, "verifyLedger accepted a clear sentence inside inclusionBasis");
});
await probe("an unknown top-level key holding a name is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.victimLabel = "Example Corp"));
  assert.ok(!r.ok, "verifyLedger accepted an unknown top-level key `victimLabel: Example Corp`");
});
await probe("free text in provenance entries is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.provenance = [{ field: "/titleC", sourceId: "example-press", use: "quote", licence: "x", note: "Example Corp" }]));
  assert.ok(!r.ok, "verifyLedger accepted an unknown `note` key inside provenance");
});
await probe("a name under key `names` or `label` or `Name` is rejected", async () => {
  const r = await withExtraHack((rec) => (rec.campaignAnchors = { Name: "Example Corp" }));
  assert.ok(!r.ok, "key `Name` (capital N) bypasses the `name` rule");
});

// ----------------------------------------------------- shapes and dates
await probe("an impossible calendar timestamp is rejected", async () => {
  const r = await withTail((rec) => (rec.recordedAt = "2026-12-03T99:99:99.999Z"));
  assert.ok(!r.ok, "recordedAt 2026-12-03T99:99:99.999Z passed ISO_MS_RE");
});
await probe("a record dated far in the future is flagged", async () => {
  const r = await withExtraHack((rec) => (rec.recordedAt = "2099-01-01T00:00:00.000Z"));
  assert.ok(!r.ok || r.warnings.some((w) => /future|ahead|after now/i.test(w)), "a record dated 2099 passes with no failure and no future-date warning when now is 2026");
});
await probe("a checkpoint computedAt that is not a timestamp is rejected", async () => {
  const cps = clone(fx.checkpoints);
  cps[0].computedAt = "2026-12-02 garbage";
  const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head, now: fx.now });
  assert.ok(!r.ok, "computedAt 'garbage' accepted");
});
await probe("a deeply nested record fails closed (a failure, not a crash)", async () => {
  // Minting such a record is refused (computeLedgerHash throws a depth error), so the
  // hostile record is hand-built with a stale hash, as an attacker's file would be.
  const recs = clone(fx.records);
  const prev = recs[recs.length - 1];
  const rec = clone(recs.find((r) => r.id === fx.ids.hk));
  rec.id = "hk_01JY0000000000000000000099";
  rec.seq = prev.seq + 1;
  rec.prevHash = prev.contentHash;
  rec.recordedAt = "2026-12-04T08:00:00.000Z";
  delete rec.partOf;
  let o = {};
  const root = o;
  for (let i = 0; i < 20000; i++) o = o.a = {};
  rec.campaignAnchors = root;
  await assert.rejects(reseal(rec), /nests deeper/);
  recs.push(rec);
  const r = await verifyLedger(recs, { checkpoints: fx.checkpoints, head: { seq: rec.seq, headHash: rec.contentHash }, now: fx.now });
  assert.ok(!r.ok && codes(r).includes("depth"), `expected a depth failure, got ${codes(r)}`);
});

// ------------------------------------------------ truncation, forks, order
await probe("a ledger with no records and no head is not 'ok'", async () => {
  const r = await verifyLedger([], {});
  assert.ok(!r.ok, "verifyLedger([]) returned ok");
});
await probe("a tail truncated after the last checkpoint is at least warned about when a head is given", async () => {
  const recs = clone(fx.records).slice(0, -1); // drop the last record (the retraction)
  const r = await verifyLedger(recs, { checkpoints: fx.checkpoints.slice(0, 2), head: fx.head, now: fx.now });
  assert.ok(codes(r).includes("head"));
});
await probe("a fork (two records at one seq) is reported", async () => {
  const recs = clone(fx.records);
  const twin = clone(recs[4]);
  twin.id = "sj_01JY0000000000000000000077";
  twin.kind = "subject";
  for (const k of Object.keys(twin)) if (!["schema", "id", "kind", "recordedAt", "seq", "prevHash", "provenance", "refs", "contentHash"].includes(k)) delete twin[k];
  Object.assign(twin, { name: "Example Twin", isNaturalPerson: false, subjectKind: "model" });
  await reseal(twin);
  const r = await verifyLedger([...recs, twin], { checkpoints: fx.checkpoints, head: fx.head, now: fx.now });
  assert.ok(!r.ok && (codes(r).includes("seq") || codes(r).includes("prevHash")), `fork not reported: ${codes(r)}`);
});
await probe("two charters are reported", async () => {
  const recs = clone(fx.records);
  const c2 = clone(recs[0]);
  c2.id = "ch_01JY0000000000000000000088";
  c2.seq = recs.length;
  c2.prevHash = recs[recs.length - 1].contentHash;
  c2.recordedAt = "2026-12-04T00:00:01.000Z";
  await reseal(c2);
  const r = await verifyLedger([...recs, c2], { now: fx.now });
  assert.ok(codes(r).includes("genesis"));
});
await probe("a record whose seq is 1.0 / -0 / 2^53 is not trusted", async () => {
  const recs = clone(fx.records);
  recs[2].seq = 2 ** 53;
  const r = await verifyLedger(recs, { now: fx.now });
  assert.ok(!r.ok);
});
await probe("prevHash null on a non-genesis record is reported", async () => {
  const recs = clone(fx.records);
  recs[3].prevHash = null;
  await reseal(recs[3]);
  const r = await verifyLedger(recs, { now: fx.now });
  assert.ok(codes(r).includes("prevHash"));
});
await probe("a deleted middle record that the next record's prevHash is patched around is caught", async () => {
  const recs = clone(fx.records);
  recs.splice(3, 1);
  recs[3].prevHash = recs[2].contentHash; // attacker re-links, keeps seq
  await reseal(recs[3]);
  const r = await verifyLedger(recs, { now: fx.now });
  assert.ok(codes(r).includes("seq"));
});
await probe("the whole tail re-minted consistently from seq 5 is caught by the checkpoints and head", async () => {
  // Rewrite history from seq 5 on: change a field, re-link and re-hash every later record.
  const recs = clone(fx.records);
  recs[5].sector = "retail";
  await reseal(recs[5]);
  for (let i = 6; i < recs.length; i++) {
    recs[i].prevHash = recs[i - 1].contentHash;
    await reseal(recs[i]);
  }
  const r = await verifyLedger(recs, { checkpoints: fx.checkpoints, head: fx.head, now: fx.now });
  assert.ok(!r.ok);
});
// DOCUMENTED LIMIT (not counted): without a head or a checkpoint covering it, a re-hashed
// LAST record verifies. Only the Bitcoin-anchored checkpoint closes this, and only for sealed days.
{
  const recs = clone(fx.records);
  const lastIdx = recs.length - 1;
  recs[lastIdx].reason = "hoax";
  await reseal(recs[lastIdx]);
  const r = await verifyLedger(recs, { now: fx.now });
  console.log(`  limit: re-hashed last record with no head/checkpoint verifies ok=${r.ok} (expected true)`);
}

// ---------------------------------------------- cross-package: retraction
await probe("a retraction with retracts as an ARRAY (the frozen schema shape) verifies", async () => {
  const recs = clone(fx.records);
  const prev = recs[recs.length - 1];
  const rt = { schema: "ledger-v1", provenance: [], refs: [], id: "rt_01JY0000000000000000000055", kind: "retraction", retracts: [fx.ids.cl], reason: "provenance-error", recordedAt: "2026-12-04T08:00:00.000Z", seq: prev.seq + 1, prevHash: prev.contentHash };
  await reseal(rt);
  recs.push(rt);
  const r = await verifyLedger(recs, { checkpoints: fx.checkpoints, head: { seq: rt.seq, headHash: rt.contentHash }, now: fx.now });
  assert.ok(r.ok, `schema-valid retraction fails verification: ${JSON.stringify(r.failures.map((f) => f.code + ": " + f.detail))}`);
});
await probe("a Firestore REST map with a __proto__ key decodes without losing it (cli.ts and apps/web decode)", async () => {
  // The probe used to re-implement the decoder inline (`out[k] = v`), which can never pass;
  // it now exercises the CLI's own decoder.
  const fields = JSON.parse('{"__proto__": {"mapValue": {"fields": {"n": {"integerValue": "1"}}}}, "a": {"integerValue": "2"}}');
  const out = decodeFirestore(fields);
  assert.ok(Object.prototype.hasOwnProperty.call(out, "__proto__"), "decodeFirestore dropped an own `__proto__` key");
  assert.equal(Object.getPrototypeOf(out), null);
  assert.equal(out.a, 2);
  assert.equal(canonicalize(out), '{"__proto__":{"n":1},"a":2}');
});

// ------------------------------------------------------- checkpoints
await probe("a checkpoint for today is refused when now is given", async () => {
  const cps = clone(fx.checkpoints);
  const last = fx.records[fx.records.length - 1];
  cps[2] = { ...cps[2], id: "2026-12-05", computedAt: "2026-12-05T12:00:00.000Z" };
  const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head, now: fx.now });
  assert.ok(codes(r).includes("checkpoint-day"));
  void last;
});
await probe("verifyLedger without `now` still refuses a checkpoint for a day that cannot have ended", async () => {
  const cps = clone(fx.checkpoints);
  cps[2] = { ...cps[2], id: "2099-12-03", computedAt: "2100-01-01T00:00:00.000Z" };
  const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head });
  assert.ok(!r.ok);
});
await probe("a checkpoint that stops one record short of its day is rejected", async () => {
  const cps = clone(fx.checkpoints);
  const day3 = cps[2];
  const rec = fx.records[day3.seq - 1];
  cps[2] = { ...day3, seq: day3.seq - 1, recordCount: day3.recordCount - 1, headHash: rec.contentHash };
  const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head, now: fx.now });
  assert.ok(codes(r).includes("checkpoint-range"));
});
await probe("a checkpoint missing from the middle is rejected", async () => {
  const r = await verifyLedger(fx.records, { checkpoints: [fx.checkpoints[0], fx.checkpoints[2]], head: fx.head, now: fx.now });
  assert.ok(!r.ok);
});
await probe("duplicate checkpoints for one day are rejected", async () => {
  const r = await verifyLedger(fx.records, { checkpoints: [...fx.checkpoints, clone(fx.checkpoints[2])], head: fx.head, now: fx.now });
  assert.ok(!r.ok);
});
await probe("a record backdated into a sealed day (seq after the seal) is rejected", async () => {
  const recs = clone(fx.records);
  const prev = recs[recs.length - 1];
  const late = clone(recs[1]);
  late.id = "sj_01JY0000000000000000000066";
  late.seq = prev.seq + 1;
  late.prevHash = prev.contentHash;
  late.recordedAt = prev.recordedAt; // same day 3, after the seal
  late.name = "Example Late Entry";
  await reseal(late);
  recs.push(late);
  const r = await verifyLedger(recs, { checkpoints: fx.checkpoints, head: { seq: late.seq, headHash: late.contentHash }, now: fx.now });
  assert.ok(codes(r).includes("checkpoint-range"));
});
await probe("a checkpoint with extra/odd id formats (' 2026-12-01', '2026-12-1') is rejected", async () => {
  for (const id of [" 2026-12-01", "2026-12-1", "2026-12-01T00:00:00Z", "20261201"]) {
    const cps = clone(fx.checkpoints);
    cps[0].id = id;
    const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head, now: fx.now });
    assert.ok(codes(r).includes("checkpoint-id"), `id ${JSON.stringify(id)} accepted`);
  }
});
await probe("a checkpoint with a negative or fractional seq is rejected", async () => {
  const cps = clone(fx.checkpoints);
  cps[1].seq = 3.5;
  const r = await verifyLedger(fx.records, { checkpoints: cps, head: fx.head, now: fx.now });
  assert.ok(!r.ok);
});

// ------------------------------------------------------- inclusion proofs
await probe("an inclusion proof with a forged record in the middle fails", async () => {
  const proof = ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.hk);
  const seg = clone(proof.segment);
  seg[1].name = "Example Forged";
  const res = await verifyLedgerInclusion({ ...proof, segment: seg });
  assert.ok(!res.ok);
});
await probe("an inclusion proof against a checkpoint of another day fails", async () => {
  const proof = ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.hk);
  const res = await verifyLedgerInclusion({ ...proof, checkpoint: fx.checkpoints[0] });
  assert.ok(!res.ok);
});
await probe("an inclusion proof that begins one record early (not the named record) fails", async () => {
  const proof = ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.hk);
  const res = await verifyLedgerInclusion({ ...proof, recordId: fx.ids.sjModel });
  assert.ok(!res.ok);
});
await probe("an inclusion proof for a record forged to match the head by omitting the real record fails", async () => {
  const proof = ledgerInclusionProof(fx.records, fx.checkpoints, fx.ids.hk);
  // Segment = [forged, last]: forged record claims prevHash of the real last record's predecessor? no: it cannot recompute.
  const forged = clone(proof.segment[0]);
  forged.name = "x";
  const res = await verifyLedgerInclusion({ ...proof, segment: [forged, proof.segment[proof.segment.length - 1]] });
  assert.ok(!res.ok);
});

// ------------------------------------------------------- canonicalization
await probe("an own `__proto__` key is part of the hash, not silently dropped", async () => {
  const base = JSON.parse('{"schema":"ledger-v1","id":"hk_x","a":1}');
  const withProto = JSON.parse('{"schema":"ledger-v1","id":"hk_x","a":1,"__proto__":{"n":1}}');
  assert.notEqual(await computeLedgerHash(base), await computeLedgerHash(withProto));
});
await probe("canonicalize sorts keys by UTF-16 code unit, like RFC 8785", async () => {
  // U+10000 (surrogates D800 DC00) sorts BEFORE U+FF5E in UTF-16 order, after it in code point order.
  assert.equal(canonicalize({ "～": 1, "\u{10000}": 2 }), '{"\u{10000}":2,"～":1}');
});
await probe("negative zero hashes the same as zero (one record, one hash)", async () => {
  const a = await computeLedgerHash({ schema: "ledger-v1", n: 0 });
  const b = await computeLedgerHash({ schema: "ledger-v1", n: -0 });
  assert.equal(a, b);
});
await probe("an undefined array element cannot produce a different preimage than null", async () => {
  // JSON would encode [undefined] as [null]; canonicalize produces "[]"-like text.
  const withUndef = canonicalize([undefined, 1]);
  assert.equal(withUndef, "[null,1]", `canonicalize([undefined,1]) = ${withUndef}`);
});
await probe("floats are refused in the hash, including exponent forms and 2^53", async () => {
  for (const v of [1.5, 1e21, 2 ** 53, Number.MAX_SAFE_INTEGER + 2, NaN, Infinity]) {
    await assert.rejects(computeLedgerHash({ schema: "ledger-v1", n: v }), /non-integer/, String(v));
  }
});

// --------------------------------------------------------- commitments
const SALT = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SALT_HEX = Buffer.from(SALT).toString("hex");
await probe("a reveal with a non-NFC value whose hash matches is still verifiable (verification must not depend on ICU version)", async () => {
  // Build the commitment the way a mint on an engine with a different Unicode table would have:
  // hash the NFD bytes directly (bypassing the NFC guard), then ask verifyReveal.
  const nfd = "Café Example";
  const enc = new TextEncoder();
  const parts = [enc.encode("agentciv/commit/v1"), [0], enc.encode("hk_X"), [0], enc.encode("/victimC"), [0], SALT, enc.encode(canonicalize(nfd))];
  const buf = Uint8Array.from(parts.flatMap((p) => [...p]));
  const hex = Buffer.from(await crypto.subtle.digest("SHA-256", buf)).toString("hex");
  const ok = await verifyReveal({ c: `c1:${hex}`, recordId: "hk_X", fieldPath: "/victimC", salt: SALT_HEX, value: nfd });
  assert.ok(ok, "verifyReveal rejects a correct hash because the value is not NFC on this engine");
});
await probe("a lone surrogate cannot be committed (Firestore would store U+FFFD and the reveal would never verify)", async () => {
  await assert.rejects(computeCommitment("hk_X", "/victimC", SALT, "bad\ud800name"));
});
await probe("NUL in recordId or fieldPath is refused, and cannot shift the field boundary", async () => {
  await assert.rejects(computeCommitment("hk_X\u0000/titleC", "/x", SALT, "v"));
  await assert.rejects(computeCommitment("hk_X", "/titleC\u0000", SALT, "v"));
  const a = await computeCommitment("ab", "/c", SALT, "v");
  const b = await computeCommitment("a", "b/c", SALT, "v");
  assert.notEqual(a, b);
});
await probe("a NUL inside the committed value changes the commitment (no truncation)", async () => {
  const a = await computeCommitment("hk_X", "/titleC", SALT, "abc");
  const b = await computeCommitment("hk_X", "/titleC", SALT, "abc\u0000def");
  assert.notEqual(a, b);
});
await probe("same value, different record id, different field, different salt: all different commitments", async () => {
  const salt2 = Uint8Array.from(SALT);
  salt2[31] ^= 1;
  const set = new Set([
    await computeCommitment("hk_X", "/titleC", SALT, "v"),
    await computeCommitment("hk_Y", "/titleC", SALT, "v"),
    await computeCommitment("hk_X", "/summaryC", SALT, "v"),
    await computeCommitment("hk_X", "/titleC", salt2, "v"),
  ]);
  assert.equal(set.size, 4);
});
await probe("a string and a number or a 1-array with the same text do not collide", async () => {
  const s = await computeCommitment("hk_X", "/f", SALT, "1");
  const n = await computeCommitment("hk_X", "/f", SALT, 1);
  const a = await computeCommitment("hk_X", "/f", SALT, ["1"]);
  assert.equal(new Set([s, n, a]).size, 3);
});
await probe("key order does not change a commitment, and undefined members are ignored", async () => {
  const a = await computeCommitment("hk_X", "/f", SALT, { name: "A", orgDomain: "example.com" });
  const b = await computeCommitment("hk_X", "/f", SALT, { orgDomain: "example.com", name: "A", extra: undefined });
  assert.equal(a, b);
});
await probe("an uppercase-hex salt in a reveal doc is not treated as a different valid reveal", async () => {
  // The mint only ever writes lower-case hex. A reveal doc with an upper-case salt that
  // still verifies means two distinct reveal documents are valid for one commitment.
  const c = await computeCommitment("hk_X", "/f", SALT, "v");
  const ok = await verifyReveal({ c, recordId: "hk_X", fieldPath: "/f", salt: SALT_HEX.toUpperCase(), value: "v" });
  assert.equal(ok, false, "upper-case salt hex verifies");
});
await probe("a reveal naming another record's commitment is a MISMATCH, not revealed-ok", async () => {
  const reveals = clone(fx.reveals);
  const victim = reveals.find((r) => r.fieldPath === "/titleC" && r.recordId === fx.ids.hk);
  // Copy hk's titleC commitment into hk2's titleC and keep hk's reveal: two places, one reveal.
  const recs = clone(fx.records);
  const hk2 = recs.find((r) => r.id === fx.ids.hk2);
  hk2.titleC = victim.c;
  await reseal(hk2);
  const res = await checkReveals(recs, reveals);
  assert.ok(res.items.some((i) => i.status === "MISMATCH"), "a copied commitment looked revealed-ok at the copy");
});
await probe("a value that has been altered after reveal is MISMATCH", async () => {
  const reveals = clone(fx.reveals);
  reveals[0].value = reveals[0].value + "!";
  const res = await checkReveals(fx.records, reveals);
  assert.ok(!res.ok);
});
await probe("a reveal for a withdrawn commitment that is back in the store is flagged", async () => {
  const res = await checkReveals(fx.records, [...fx.reveals, fx.withdrawnReveal]);
  assert.ok(res.warnings.some((w) => /withdrawn/.test(w)));
});
await probe("verifyReveal never throws on hostile input", async () => {
  for (const bad of [null, undefined, {}, { c: 1 }, { c: "c1:" + "0".repeat(64), recordId: {}, fieldPath: [], salt: 5, value: 1n }]) {
    let out;
    try {
      out = await verifyReveal(bad);
    } catch (e) {
      throw new Error(`verifyReveal threw on ${JSON.stringify(bad, (k, v) => (typeof v === "bigint" ? "1n" : v))}: ${e.message}`);
    }
    assert.equal(out, false);
  }
});

// ------------------------------------------------------------------ report
console.log(`ledger.adversarial (verify): ${blocked} attacks blocked, ${findings.length} open finding(s)`);
for (const f of findings) console.log(`  FINDING: ${f.name}\n           ${f.why}`);
if (findings.length && !process.env.ADV_REPORT_ONLY) process.exit(1);
