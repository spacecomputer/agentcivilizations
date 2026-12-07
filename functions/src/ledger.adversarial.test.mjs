// Adversarial probes against the ledger mint and the nightly seal.
// In-memory Firestore (src/__fixtures__/fakeFirestore.mjs); every name is fictional.
// Run: node functions/src/ledger.adversarial.test.mjs   (build functions and verify first)
//
// Each probe states the SECURE behaviour it wants. A probe that does not get
// it is a FINDING: counted, printed, exit code 1 (ADV_REPORT_ONLY=1 forces 0).
// Not part of npm test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mintRecord, sealLedgerDay, sealLedgerPending, handleLedgerRead, inSealWindow, LedgerError } from "../lib-modules/ledger.js";
import { verifyLedger, checkReveals } from "@agent-civilizations/verify";
import { foldSubjectName } from "@agent-civilizations/schema";
import { fakeFirestore } from "./__fixtures__/fakeFirestore.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, "..", "..", "packages/schema/src/__fixtures__/ledger");
const policy = JSON.parse(readFileSync(join(fixtureDir, "test-policy.json"), "utf8"));
const fixture = (n) => JSON.parse(readFileSync(join(fixtureDir, "ok", `${n}.json`), "utf8"));

let clockMs = Date.parse("2026-12-01T10:00:00.000Z");
const setClock = (iso) => (clockMs = Date.parse(iso));
const nowFn = () => new Date(clockMs);
const advance = (min = 1) => (clockMs += min * 60_000);
const mint = async (db, kind, body, reveals = [], opts = {}) => {
  advance();
  const o = { db, now: nowFn, policy, ...opts };
  if (kind === "subject" && !("confirmSubject" in opts) && typeof body.name === "string") o.confirmSubject = foldSubjectName(body.name);
  return mintRecord(kind, body, reveals, o);
};
const ENVELOPE = ["schema", "id", "kind", "recordedAt", "seq", "prevHash"];
function fromFixture(name, overrides = {}) {
  const f = fixture(name);
  const body = { ...f.record };
  for (const k of ENVELOPE) delete body[k];
  const reveals = f.reveals.map((r) => {
    delete body[r.fieldPath.slice(1)];
    return { fieldPath: r.fieldPath, value: r.value };
  });
  return { body: { ...body, ...overrides }, reveals, opts: { own: f.request.own, confirmNotPerson: f.request.confirmNotPerson } };
}
const mintFixture = (db, name, overrides, extra = {}) => {
  const { body, reveals, opts } = fromFixture(name, overrides);
  return mint(db, fixture(name).kind, body, reveals, { ...opts, ...extra });
};
const subj = (name, subjectKind = "model") => ({ name, isNaturalPerson: false, subjectKind });
const dump = async (db, c) => (await db.collection(c).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const bySeq = (xs) => [...xs].sort((a, b) => a.seq - b.seq);
const dumpHead = async (db) => (await db.collection("ledgerHead").doc("main").get()).data();
const genesis = (db) => mintFixture(db, "charter");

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
const refuses = async (p, what) => {
  try {
    await p;
  } catch {
    return;
  }
  assert.fail(`${what} was accepted`);
};

// ------------------------------------------------------------- concurrency
await probe("12 concurrent mints give one unbroken chain (no fork, no gap)", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const t0 = clockMs;
  await Promise.all(Array.from({ length: 12 }, (_, i) => mintRecord("subject", subj(`Fictional Model ${i}`), [], { db, now: () => new Date(t0 + 60_000 + i * 1000), policy, confirmSubject: foldSubjectName(`Fictional Model ${i}`) })));
  const recs = bySeq(await dump(db, "ledger"));
  assert.equal(recs.length, 13);
  recs.forEach((r, i) => assert.equal(r.seq, i, `seq gap at ${i}`));
  const v = await verifyLedger(recs, { head: await dumpHead(db), now: new Date("2026-12-10") });
  assert.ok(v.ok, JSON.stringify(v.failures.slice(0, 3)));
});
await probe("two concurrent charters on an empty ledger: exactly one wins", async () => {
  const db = fakeFirestore();
  const a = fromFixture("charter");
  const rs = await Promise.allSettled([0, 1].map(() => mintRecord("charter", a.body, a.reveals, { db, now: nowFn, policy })));
  assert.equal(rs.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await dump(db, "ledger")).length, 1);
});
await probe("a charter minted second, sequentially, is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const c = fromFixture("charter");
  await refuses(mint(db, "charter", c.body, c.reveals), "a second charter");
});
await probe("a non-charter first record is refused even when a head doc is planted", async () => {
  const db = fakeFirestore();
  await db.collection("ledgerHead").doc("main").set({ seq: 0, headHash: "0".repeat(64), recordedAt: "2026-12-01T00:00:00.000Z" });
  await refuses(mint(db, "subject", subj("Fictional Model")), "a mint on a planted head");
});
await probe("a mint after the last record is deleted (head ahead of the ledger) is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const m = await mint(db, "subject", subj("Fictional Model"));
  await db.collection("ledger").doc(m.record.id).delete();
  await refuses(mint(db, "subject", subj("Fictional Model 2")), "a mint over a truncated ledger");
});
await probe("a mint after a MIDDLE record is deleted is refused (the chain is already broken)", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const a = await mint(db, "subject", subj("Fictional Model A"));
  await mint(db, "subject", subj("Fictional Model B"));
  await db.collection("ledger").doc(a.record.id).delete();
  await refuses(mint(db, "subject", subj("Fictional Model C")), "a mint over a ledger with a deleted middle record");
});
await probe("a mint after a stored record was edited in place is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const a = await mint(db, "subject", subj("Fictional Model A"));
  await db.collection("ledger").doc(a.record.id).update({ name: "Fictional Edited" });
  await refuses(mint(db, "subject", subj("Fictional Model B")), "a mint on top of a tampered record");
});

// ------------------------------------------------------- envelope tricks
await probe("a caller cannot set seq, prevHash, contentHash, id, kind, recordedAt or schema", async () => {
  const db = fakeFirestore();
  await genesis(db);
  for (const k of ["seq", "prevHash", "contentHash", "id", "kind", "recordedAt", "schema"]) {
    await refuses(mint(db, "subject", { ...subj("Fictional Model"), [k]: k === "seq" ? 0 : "x" }), `body.${k}`);
  }
});
await probe("a __proto__ / constructor key in the body is refused and nothing is written", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const before = (await dump(db, "ledger")).length;
  await refuses(mint(db, "subject", JSON.parse('{"name":"Fictional Model","isNaturalPerson":false,"subjectKind":"model","__proto__":{"x":1}}')), "__proto__ key");
  await refuses(mint(db, "subject", { ...subj("Fictional Model"), constructor: { x: 1 } }), "constructor key");
  assert.equal((await dump(db, "ledger")).length, before);
});
await probe("a float, NaN or Infinity in a body is refused, not coerced to null/0", async () => {
  const db = fakeFirestore();
  await genesis(db);
  for (const v of [1.5, NaN, Infinity]) {
    const { body, reveals, opts } = fromFixture("hack");
    body.inclusionBasis = [{ kind: "x", n: v }];
    await refuses(mint(db, "hack", body, reveals, opts), `inclusionBasis number ${v}`);
  }
});
await probe("unknown clear-text fields in a hack body are refused by the mint (closed world)", async () => {
  const db = fakeFirestore();
  await genesis(db);
  for (const extra of [{ victimLabel: "Example Corp" }, { Title: "Example Corp breached" }, { campaignAnchors: { who: "Example Corp lost records" } }]) {
    const { body, reveals, opts } = fromFixture("hack", extra);
    await refuses(mint(db, "hack", body, reveals, opts), `extra ${JSON.stringify(extra)}`);
  }
});
await probe("a raw commitment string with no reveal is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  const without = reveals.filter((r) => r.fieldPath !== "/titleC");
  await refuses(mint(db, "hack", { ...body, titleC: "c1:" + "ab".repeat(32) }, without, opts), "a titleC commitment with no reveal");
});

// ---------------------------------------------------------------- salts
await probe("the same salt cannot be reused for two fields of one record", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  const salt = "ab".repeat(32);
  await refuses(mint(db, "hack", body, reveals.map((r) => ({ ...r, salt })), opts), "one salt on every field");
});
await probe("a degenerate salt (all zero) is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  await refuses(mint(db, "hack", body, reveals.map((r, i) => (i === 0 ? { ...r, salt: "0".repeat(64) } : r)), opts), "an all-zero salt");
});
await probe("a salt already used by an existing reveal cannot be used again", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const first = await mintFixture(db, "hack");
  const used = first.reveals[0].salt;
  const { body, reveals, opts } = fromFixture("hack");
  await refuses(mint(db, "hack", body, reveals.map((r, i) => (i === 0 ? { ...r, salt: used } : r)), opts), "a previously used salt");
});
await probe("fresh salts are 64 hex characters and never repeat", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const r = await mintFixture(db, "hack");
    for (const rv of r.reveals) {
      assert.match(rv.salt, /^[0-9a-f]{64}$/);
      assert.ok(!seen.has(rv.salt), "salt repeated");
      seen.add(rv.salt);
    }
  }
});

// ------------------------------------------- commitments: value handling
await probe("a NaN / Date member in a reveal value is refused, not silently rewritten", async () => {
  const db = fakeFirestore();
  await genesis(db);
  for (const value of [{ name: "Example Corp", n: NaN }, { name: "Example Corp", d: new Date(0) }]) {
    const { body, reveals, opts } = fromFixture("hack");
    const rs = reveals.map((r) => (r.fieldPath === "/victimC" ? { ...r, value } : r));
    await refuses(mint(db, "hack", body, rs, opts), `value ${String(JSON.stringify(value))}`);
  }
});
await probe("a lone surrogate in a reveal value is refused", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  await refuses(mint(db, "hack", body, reveals.map((r) => (r.fieldPath === "/titleC" ? { ...r, value: "Example\ud800 Corp" } : r)), opts), "a lone surrogate");
});
await probe("a non-NFC reveal value is refused with a LedgerError, not a crash", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  try {
    await mint(db, "hack", body, reveals.map((r) => (r.fieldPath === "/titleC" ? { ...r, value: "Café Example" } : r)), opts);
  } catch (e) {
    assert.ok(e instanceof LedgerError && e.code === "bad-input", `${e?.name}: ${e?.message}`);
    return;
  }
  assert.fail("accepted a non-NFC value");
});
await probe("a BigInt reveal value fails with a LedgerError", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const { body, reveals, opts } = fromFixture("hack");
  try {
    await mint(db, "hack", body, reveals.map((r) => (r.fieldPath === "/titleC" ? { ...r, value: 10n } : r)), opts);
  } catch (e) {
    assert.ok(e instanceof LedgerError, `${e?.name}: ${e?.message}`);
    return;
  }
  assert.fail("accepted");
});
await probe("a subject name must be NFC, free of NUL, controls, bidi overrides and edge spaces", async () => {
  const db = fakeFirestore();
  await genesis(db);
  const bad = [];
  for (const name of ["Café Model", "Fictional\u0000Model", "Fictional‮Model", "Fictional​Model", " Fictional Model", "Fictional Model "]) {
    try {
      await mint(db, "subject", subj(name));
      bad.push(JSON.stringify(name));
    } catch {
      /* refused */
    }
  }
  assert.deepEqual(bad, [], `subject names accepted: ${bad.join(" ")}`);
});
await probe("two subjects whose names differ only by case or spacing are not both accepted", async () => {
  const db = fakeFirestore();
  await genesis(db);
  await mint(db, "subject", subj("Fictional Model"));
  await refuses(mint(db, "subject", subj("fictional  model")), "a look-alike duplicate subject");
});

// ----------------------------------------------------- the clock and seals
await probe("a mint cannot be dated far ahead of real time (it would pin every later record and block sealing)", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  // The minting machine's clock reads two years ahead. There is no server-time check to give.
  // (This probe used to call assert.fail after the mint, so a correct refusal
  // was reported as a finding. A refusal is the secure behaviour.)
  await refuses(
    mintRecord("subject", subj("Fictional Skew Model"), [], { db, now: () => new Date("2028-12-01T10:30:00.000Z"), policy }),
    "a record dated two years ahead of server time",
  );
  assert.equal((await dump(db, "ledger")).length, 1, "nothing was written");
});
await probe("after a future-dated record, a record minted on a normal day is still sealed on time", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  await mintRecord("subject", subj("Fictional Skew Model"), [], { db, now: () => new Date("2028-01-01T10:00:00.000Z"), policy }).catch(() => {});
  await mintRecord("subject", subj("Fictional Normal Model"), [], { db, now: () => new Date("2026-12-03T10:00:00.000Z"), policy }).catch(() => {});
  const sealed = await sealLedgerPending({ db, now: () => new Date("2026-12-10T00:30:00.000Z") });
  const recs = await dump(db, "ledger");
  const last = bySeq(recs).pop();
  assert.ok(sealed.includes(last.recordedAt.slice(0, 10)), `sealed ${JSON.stringify(sealed)}, but the newest record is dated ${last.recordedAt} and is still unsealed on 2026-12-10`);
});
await probe("sealLedgerDay refuses today, the future, and impossible dates", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const now = () => new Date("2026-12-02T00:30:00.000Z");
  for (const d of ["2026-12-02", "2026-12-03", "2027-01-01", "2026-02-30", "2026-12-1", "", "2026-12-01T00:00:00Z", "../x"]) {
    await assert.rejects(sealLedgerDay(d, { db, now }), undefined, `sealed ${d}`);
  }
});
await probe("a day cannot be sealed before an earlier day, never twice differently, and a sealed day takes no more records", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  setClock("2026-12-02T10:00:00.000Z");
  await mint(db, "subject", subj("Fictional Model D2"));
  const now = () => new Date("2026-12-05T00:30:00.000Z");
  await assert.rejects(sealLedgerDay("2026-12-02", { db, now }), (e) => e.code === "out-of-order");
  assert.equal(await sealLedgerDay("2026-12-01", { db, now }), true);
  const cp1 = (await db.collection("ledgerCheckpoints").doc("2026-12-01").get()).data();
  setClock("2026-12-01T12:00:00.000Z");
  await refuses(mint(db, "subject", subj("Fictional Late Model")), "a mint into a sealed day");
  assert.equal(await sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-09T00:30:00.000Z") }), true);
  assert.deepEqual((await db.collection("ledgerCheckpoints").doc("2026-12-01").get()).data(), cp1, "checkpoint rewritten");
});
await probe("sealing a day whose stored records no longer hash correctly is refused", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const a = await mint(db, "subject", subj("Fictional Model A"));
  await db.collection("ledger").doc(a.record.id).update({ name: "Fictional Edited" });
  await refuses(sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-02T00:30:00.000Z") }), "a seal over a tampered record");
});
await probe("a seal over a deleted record in the day is refused as corrupt", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const a = await mint(db, "subject", subj("Fictional Model A"));
  await mint(db, "subject", subj("Fictional Model B"));
  await db.collection("ledger").doc(a.record.id).delete();
  await assert.rejects(sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-02T00:30:00.000Z") }), (e) => e.code === "corrupt");
});
await probe("the seal window is exactly 23:55:00.000 to 00:19:59.999 UTC", async () => {
  const at = (s) => inSealWindow(new Date(`2026-12-01T${s}Z`));
  assert.equal(at("23:54:59.999"), false);
  assert.equal(at("23:55:00.000"), true);
  assert.equal(at("00:00:00.000"), true);
  assert.equal(at("00:19:59.999"), true);
  assert.equal(at("00:20:00.000"), false);
});
await probe("a mint dated into a day that has already been sealed is refused", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  await sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-02T00:30:00.000Z") });
  await refuses(mintRecord("subject", subj("Fictional Stale Model"), [], { db, now: () => new Date("2026-12-01T23:50:00.000Z"), policy }), "a record dated into a sealed day");
});
await probe("a clock stepped backwards across a sealed day cannot date a record into it", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  setClock("2026-12-02T10:00:00.000Z");
  await mint(db, "subject", subj("Fictional Model D2"));
  await sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-03T00:30:00.000Z") });
  setClock("2026-12-01T10:00:00.000Z");
  try {
    const r = await mint(db, "subject", subj("Fictional Clock Back Model"));
    assert.ok(r.record.recordedAt >= "2026-12-02", "recordedAt went backwards");
  } catch (e) {
    assert.ok(e instanceof LedgerError && e.code === "sealed-day", `${e?.message}`);
  }
});

// ---------------------------------------------- events and roots untouched
await probe("a full mint, seal and read cycle never touches events or roots", async () => {
  const inner = fakeFirestore();
  const touched = new Set();
  const db = new Proxy(inner, {
    get(t, p) {
      if (p === "collection") return (name) => { touched.add(name); return t.collection(name); };
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  await mintFixture(db, "hack");
  await sealLedgerPending({ db, now: () => new Date("2026-12-05T00:30:00.000Z") });
  await handleLedgerRead(db, "/api/ledger/head");
  await handleLedgerRead(db, "/api/ledger/records", { limit: "5" });
  await handleLedgerRead(db, "/api/ledger/checkpoints");
  assert.ok(![...touched].some((n) => n === "events" || n === "roots"), `touched ${[...touched]}`);
});
await probe("the read API never serves a reveal, and refuses odd paths, kinds and numbers", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const h = await mintFixture(db, "hack");
  await sealLedgerPending({ db, now: () => new Date("2026-12-05T00:30:00.000Z") });
  const blob = JSON.stringify([
    await handleLedgerRead(db, "/api/ledger/records", { limit: "500" }),
    await handleLedgerRead(db, `/api/ledger/records/${h.record.id}`),
    await handleLedgerRead(db, `/api/ledger/proof/${h.record.id}`),
  ]);
  for (const rv of h.reveals) assert.ok(!blob.includes(rv.salt), "a salt was served");
  assert.ok(!blob.includes("Fictional Motors"), "cleartext served");
  const cases = [
    ["/api/ledger/records/..%2F..%2Fevents", {}],
    ["/api/ledger/records", { kind: "__proto__" }],
    ["/api/ledger/records", { limit: "1e3" }],
    ["/api/ledger/records", { after: "-5x" }],
    ["/api/ledger/checkpoints/2026-13-45", {}],
    ["/api/ledger/reveals", {}],
    ["/api/ledger/ledgerReveals/x", {}],
  ];
  for (const [p, q] of cases) {
    const r = await handleLedgerRead(db, p, q);
    assert.ok(r.status === 400 || r.status === 404, `${p} ${JSON.stringify(q)} gave ${r.status}`);
  }
});

// ----------------------------------------------- end to end: what a verifier sees
await probe("after a seal, the verifier is clean and every reveal is revealed-ok", async () => {
  const db = fakeFirestore();
  setClock("2026-12-01T10:00:00.000Z");
  await genesis(db);
  const h = await mintFixture(db, "hack");
  await sealLedgerPending({ db, now: () => new Date("2026-12-05T00:30:00.000Z") });
  const recs = bySeq(await dump(db, "ledger"));
  const cps = await dump(db, "ledgerCheckpoints");
  const reveals = await dump(db, "ledgerReveals");
  const v = await verifyLedger(recs, { checkpoints: cps, head: await dumpHead(db), now: new Date("2026-12-05T12:00:00.000Z") });
  assert.ok(v.ok, JSON.stringify(v.failures.slice(0, 3)));
  const rv = await checkReveals(recs, reveals);
  assert.ok(rv.ok && rv.items.every((i) => i.status === "revealed-ok"), "reveals not all ok");
  assert.equal(h.reveals.length, reveals.length);
});

console.log(`ledger.adversarial (functions): ${blocked} attacks blocked, ${findings.length} open finding(s)`);
for (const f of findings) console.log(`  FINDING: ${f.name}\n           ${f.why}`);
if (findings.length && !process.env.ADV_REPORT_ONLY) process.exit(1);
