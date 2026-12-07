// Ledger backend: minting, the daily seal, the read routes and the switch.
//
// By default this runs against an in-memory Firestore (src/__fixtures__/
// fakeFirestore.mjs) that models transactions, contention and retries, so it
// needs no emulator. With FIRESTORE_EMULATOR_HOST set it runs the same tests
// against the real Firestore emulator:
//
//   firebase emulators:exec --only firestore --project demo-ledger-test \
//     "node functions/src/ledger.test.mjs"
//
// Every name below is fictional. Usage: node functions/src/ledger.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  mintRecord,
  sealLedgerDay,
  sealLedgerPending,
  deleteReveals,
  handleLedgerRead,
  LedgerError,
  LEDGER_ENABLED,
  inSealWindow,
} from "../lib-modules/ledger.js";
import { MintViolationError, foldSubjectName } from "@agent-civilizations/schema";
import {
  verifyLedger,
  verifyReveal,
  computeLedgerHash,
  checkReveals,
  ledgerInclusionProof,
  verifyLedgerInclusion,
} from "@agent-civilizations/verify";
import { fakeFirestore } from "./__fixtures__/fakeFirestore.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const fixtureDir = join(repo, "packages/schema/src/__fixtures__/ledger");
const policy = JSON.parse(readFileSync(join(fixtureDir, "test-policy.json"), "utf8"));
const fixture = (name) => JSON.parse(readFileSync(join(fixtureDir, "ok", `${name}.json`), "utf8"));

const USE_EMULATOR = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const PROJECT = process.env.GCLOUD_PROJECT || "demo-ledger-test";

async function freshDb() {
  if (!USE_EMULATOR) return fakeFirestore();
  const { initializeApp, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  if (getApps().length === 0) initializeApp({ projectId: PROJECT });
  const url = `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
  const r = await fetch(url, { method: "DELETE" });
  assert.equal(r.status, 200, "emulator cleared");
  return getFirestore();
}

const dump = async (db, name) => (await db.collection(name).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const count = async (db, name) => (await db.collection(name).get()).size;
const bySeq = (xs) => [...xs].sort((a, b) => a.seq - b.seq);
const LEDGER_COLLS = ["ledger", "ledgerHead", "ledgerCheckpoints", "ledgerReveals"];

// A clock the tests move by hand. Each helper call that mints advances it a
// minute, so recordedAt rises strictly and always sits outside 23:55-00:20.
let clockMs = Date.parse("2026-12-01T10:00:00.000Z");
const setClock = (iso) => (clockMs = Date.parse(iso));
const nowFn = () => new Date(clockMs);
const advance = (min = 1) => (clockMs += min * 60_000);

// A subject needs the owner to type its name back (confirmSubject). The helper does
// that for the test unless the call says otherwise (confirmSubject: undefined or "none").
const mint = async (db, kind, body, reveals = [], opts = {}) => {
  advance();
  const o = { db, now: nowFn, policy, ...opts };
  if (kind === "subject" && !("confirmSubject" in opts) && typeof body.name === "string") o.confirmSubject = foldSubjectName(body.name);
  return mintRecord(kind, body, reveals, o);
};

const ENVELOPE = ["schema", "id", "kind", "recordedAt", "seq", "prevHash"];
// Build a mint call from a schema fixture: its body, a RevealSpec per
// commitment, and its request. Overrides replace fields (ids to minted ones).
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

const charterBody = () => fromFixture("charter").body;
const subjectBody = (name, subjectKind) => ({ name, isNaturalPerson: false, subjectKind });

// A ledger with a charter, three subjects, a hack and a claim about it.
async function buildLedger(db) {
  const ch = await mintFixture(db, "charter");
  const model = await mint(db, "subject", subjectBody("Fictional Model One", "model"));
  // Organisation-like subjects are permanent clear text: the owner confirms them.
  const lab = await mint(db, "subject", subjectBody("Fictional Lab", "evaluator"), []);
  const dep = await mint(db, "subject", subjectBody("Fictional Deployer Inc", "vendor"), []);
  const hack = await mintFixture(db, "hack");
  const claim = await mintFixture(db, "claim-agent", {
    objectId: hack.record.id,
    subjectIds: [model.record.id],
    claimantId: lab.record.id,
    agentAction: {
      ...fixture("claim-agent").record.agentAction,
      deployerId: dep.record.id,
      evaluatorId: lab.record.id,
    },
  });
  return { ch, model, lab, dep, hack, claim };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}
const rejectsWith = async (p, ctor, code) => {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ctor, `expected ${ctor.name}, got ${err?.name}: ${err?.message}`);
    if (code) assert.equal(err.code, code, `code ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`expected ${ctor.name}${code ? ` (${code})` : ""}, but it resolved`);
};

// ------------------------------------------------------------------ genesis

await test("genesis: the first record must be the charter, and nothing is written when it is not", async () => {
  const db = await freshDb();
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model One", "model")), LedgerError, "genesis");
  const h = fromFixture("hack");
  await rejectsWith(mint(db, "hack", h.body, h.reveals, h.opts), LedgerError, "genesis");
  for (const c of LEDGER_COLLS) assert.equal(await count(db, c), 0, `${c} still empty`);
});

await test("genesis: charter is seq 0 with no predecessor, sets the head, and a second charter is refused", async () => {
  const db = await freshDb();
  const { record } = await mintFixture(db, "charter");
  assert.equal(record.seq, 0);
  assert.equal(record.prevHash, null);
  assert.equal(record.schema, "ledger-v1");
  assert.match(record.id, /^ch_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(record.contentHash, await computeLedgerHash(record));
  const head = (await db.collection("ledgerHead").doc("main").get()).data();
  assert.equal(head.seq, 0);
  assert.equal(head.headHash, record.contentHash);
  await rejectsWith(mintFixture(db, "charter"), LedgerError, "second-charter");
  assert.equal(await count(db, "ledger"), 1);
});

await test("genesis: two charters minted at once leave exactly one", async () => {
  const db = await freshDb();
  const results = await Promise.allSettled([mintFixture(db, "charter"), mintFixture(db, "charter")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const lost = results.find((r) => r.status === "rejected");
  assert.equal(lost.reason.code, "second-charter");
  assert.equal(await count(db, "ledger"), 1);
});

await test("input: the envelope is the mint's, a caller cannot set it", async () => {
  const db = await freshDb();
  for (const k of ["id", "seq", "prevHash", "contentHash", "recordedAt", "schema", "kind"]) {
    await rejectsWith(mint(db, "charter", { ...charterBody(), [k]: "x" }), LedgerError, "bad-input");
  }
  await rejectsWith(mintRecord("nope", {}, [], { db, now: nowFn }), LedgerError, "bad-input");
  await rejectsWith(mintRecord("constructor", {}, [], { db, now: nowFn }), LedgerError, "bad-input");
  assert.equal(await count(db, "ledger"), 0);
});

// ---------------------------------------------------------- seq and prevHash

await test("chain: seq and prevHash advance, hashes recompute, and the verifier accepts it", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const recs = bySeq(await dump(db, "ledger"));
  assert.deepEqual(recs.map((r) => r.seq), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(recs.map((r) => r.kind), ["charter", "subject", "subject", "subject", "hack", "claim"]);
  recs.forEach((r, i) => {
    assert.equal(r.prevHash, i === 0 ? null : recs[i - 1].contentHash);
    assert.match(r.id, /^(ch|sj|hk|cl)_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
  for (const r of recs) {
    const { id, ...rest } = r;
    assert.equal(await computeLedgerHash({ id, ...rest }), r.contentHash, `${r.id} hash recomputes`);
  }
  const head = (await db.collection("ledgerHead").doc("main").get()).data();
  assert.equal(head.seq, 5);
  assert.equal(head.headHash, l.claim.record.contentHash);
  const result = await verifyLedger(recs, { head });
  assert.deepEqual(result.failures, [], JSON.stringify(result.failures));
  assert.equal(result.ok, true);
});

await test("chain: recordedAt never goes backwards when the clock does", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const a = await mint(db, "subject", subjectBody("Fictional Model One", "model"));
  setClock("2026-12-01T08:00:00.000Z"); // five hours earlier
  const b = await mintRecord("subject", subjectBody("Fictional Model Two", "model"), [], {
    confirmSubject: foldSubjectName("Fictional Model Two"),
    db,
    now: nowFn,
    policy,
  });
  assert.equal(b.record.recordedAt, a.record.recordedAt);
  setClock("2026-12-01T10:30:00.000Z");
});

// ----------------------------------------------------------------- reveals

await test("reveals: written with the record, one per commitment, and each recomputes", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const reveals = await dump(db, "ledgerReveals");
  // hack: title, summary, victim, sources. claim: verbatim, sources.
  assert.equal(reveals.length, 6);
  for (const r of reveals) {
    assert.equal(r.id, r.c.slice(3), "doc id is the commitment hex");
    assert.deepEqual(Object.keys(r).sort(), ["c", "fieldPath", "id", "recordId", "revealedAt", "salt", "value"].sort());
    assert.match(r.salt, /^[0-9a-f]{64}$/);
    assert.equal(await verifyReveal(r), true);
    const owner = [l.hack.record, l.claim.record].find((x) => x.id === r.recordId);
    assert.ok(owner, "names a minted record");
    assert.equal(owner[r.fieldPath.slice(1)], r.c, "the record holds this commitment");
  }
  assert.equal(new Set(reveals.map((r) => r.salt)).size, 6, "no salt is reused");
  const recs = bySeq(await dump(db, "ledger"));
  const report = await checkReveals(recs, reveals.map(({ id, ...r }) => r));
  assert.ok(report.ok, JSON.stringify(report));
  assert.ok(report.items.every((c) => c.status === "revealed-ok"));
});

await test("reveals: the cleartext never reaches the record", async () => {
  const db = await freshDb();
  await buildLedger(db);
  const text = JSON.stringify(await dump(db, "ledger"));
  for (const s of ["Example Corp", "example.com", "Fictional release", "fictional automaker", "we assess"]) {
    assert.ok(!text.includes(s), `record leaks ${s}`);
  }
});

await test("reveals: an id chosen in advance lets a caller supply its own salt and commitment", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const { computeCommitment } = await import("@agent-civilizations/verify");
  const id = "sj_01JZZZZZZZZZZZZZZZZZZZZZ99";
  const f = fromFixture("hack");
  const hid = "hk_01JZZZZZZZZZZZZZZZZZZZZZ77";
  const salt = randomBytes(32).toString("hex");
  const wantTitle = await computeCommitment(hid, "/titleC", salt, "Example Corp intrusion");
  const reveals = f.reveals.map((r) => (r.fieldPath === "/titleC" ? { ...r, salt } : r));
  // a caller's salt is refused unless the replay option and an id are both given
  await rejectsWith(mint(db, "hack", f.body, reveals, { ...f.opts, id: hid }), LedgerError, "bad-input");
  await rejectsWith(mint(db, "hack", f.body, reveals, { ...f.opts, allowCallerSalt: true }), LedgerError, "bad-input");
  const { record } = await mint(db, "hack", f.body, reveals, { ...f.opts, id: hid, allowCallerSalt: true });
  assert.equal(record.id, hid);
  assert.equal(record.titleC, wantTitle);
  // a commitment already in the body that is not the one the reveal gives is refused
  const f2 = fromFixture("hack", { titleC: "c1:" + "0".repeat(64) });
  await rejectsWith(mint(db, "hack", f2.body, f2.reveals, f2.opts), LedgerError, "bad-input");
  // an id of the wrong kind, or not an id at all
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model One", "model"), [], { id: hid }), LedgerError, "bad-input");
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model One", "model"), [], { id: "sj_short" }), LedgerError, "bad-input");
  // a reused id cannot overwrite: create() fails and nothing changes
  const n = await count(db, "ledger");
  await assert.rejects(() => mint(db, "subject", subjectBody("Fictional Model One", "model"), [], { id }).then(() => mint(db, "subject", subjectBody("Fictional Model Two", "model"), [], { id })));
  assert.equal(await count(db, "ledger"), n + 1, "only the first use of the id was stored");
});

// ------------------------------------------------- refusals write nothing

async function snapshotState(db) {
  const out = {};
  for (const c of LEDGER_COLLS) out[c] = JSON.stringify(bySeq(await dump(db, c)).map((x) => x));
  return out;
}

await test("refusal: a failing checkMintable writes nothing (record, reveals and head all unchanged)", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const before = await snapshotState(db);

  const cases = [];
  // person-like victim, not confirmed
  {
    const f = fromFixture("hack");
    const reveals = f.reveals.map((r) => (r.fieldPath === "/victimC" ? { ...r, value: { name: "Jane Doe" } } : r));
    cases.push(["person-like victim", () => mint(db, "hack", f.body, reveals, f.opts), "person-like-subject-name"]);
  }
  // a source url on a host the policy does not list
  {
    const f = fromFixture("hack");
    const reveals = f.reveals.map((r) =>
      r.fieldPath === "/sourcesC"
        ? { ...r, value: [{ ...r.value[0], url: "https://elsewhere.example.net/x" }] }
        : r,
    );
    cases.push(["host mismatch", () => mint(db, "hack", f.body, reveals, f.opts), "source-host-mismatch"]);
  }
  // a sourceable field with neither provenance nor an own declaration
  {
    const f = fromFixture("hack");
    cases.push(["missing origin", () => mint(db, "hack", f.body, f.reveals, { ...f.opts, own: [] }), "missing-origin"]);
  }
  // a quote over 25 words
  {
    const f = fromFixture("claim-agent", {
      objectId: l.hack.record.id,
      subjectIds: [l.model.record.id],
      claimantId: l.lab.record.id,
      agentAction: {
        ...fixture("claim-agent").record.agentAction,
        deployerId: l.dep.record.id,
        evaluatorId: l.lab.record.id,
      },
    });
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const reveals = f.reveals.map((r) => (r.fieldPath === "/verbatimC" ? { ...r, value: long } : r));
    cases.push(["quote too long", () => mint(db, "claim", f.body, reveals, f.opts), "quote-too-long"]);
  }
  for (const [label, run, code] of cases) {
    const err = await rejectsWith(run(), MintViolationError);
    assert.ok(err.violations.some((v) => v.code === code), `${label}: ${JSON.stringify(err.violations)}`);
  }
  assert.deepEqual(await snapshotState(db), before, "no document changed");
});

await test("refusal: schema errors, bad references and bad reveals write nothing", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const before = await snapshotState(db);
  const claim = (o) =>
    fromFixture("claim-agent", {
      objectId: l.hack.record.id,
      subjectIds: [l.model.record.id],
      claimantId: l.lab.record.id,
      agentAction: { ...fixture("claim-agent").record.agentAction, deployerId: l.dep.record.id, evaluatorId: l.lab.record.id },
      ...o,
    });
  const run = (f, kind = "claim", extra = {}) => mint(db, kind, f.body, f.reveals, { ...f.opts, ...extra });

  await rejectsWith(run(claim({ surprise: 1 })), LedgerError, "schema");
  await rejectsWith(run(claim({ predicate: "made-up" })), LedgerError, "schema");
  await rejectsWith(run(claim({ objectId: "hk_01JZZZZZZZZZZZZZZZZZZZZZ55" })), LedgerError, "reference");
  await rejectsWith(run(claim({ objectId: l.model.record.id })), LedgerError); // a subject is not a hack
  await rejectsWith(run(claim({ claimantId: l.hack.record.id })), LedgerError, "reference");
  await rejectsWith(run(claim({ subjectIds: [l.ch.record.id] })), LedgerError); // the charter is not a subject
  // a reveal at a path the kind does not commit
  const f = claim({});
  await rejectsWith(run({ ...f, reveals: [...f.reveals, { fieldPath: "/victimC", value: { name: "Example Corp" } }] }), LedgerError, "bad-input");
  await rejectsWith(run({ ...f, reveals: [...f.reveals, f.reveals[0]] }), LedgerError, "bad-input");
  // a missing reveal (the commitment has no cleartext)
  await rejectsWith(
    mint(db, "claim", { ...f.body, verbatimC: "c1:" + "1".repeat(64) }, f.reveals.filter((r) => r.fieldPath !== "/verbatimC"), f.opts),
    MintViolationError,
  );
  // NFC: a non-normalised value cannot be committed
  const nfd = claim({});
  nfd.reveals = nfd.reveals.map((r) => (r.fieldPath === "/verbatimC" ? { ...r, value: "é" } : r));
  await rejectsWith(run(nfd), LedgerError, "bad-input");
  assert.deepEqual(await snapshotState(db), before);
});

await test("refusal: a withdrawal must name a commitment the target holds, and creates nothing otherwise", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const before = await snapshotState(db);
  const wd = (c) =>
    mintFixture(db, "withdrawal", {
      withdraws: [{ recordId: l.hack.record.id, fieldPath: "/victimC", c }],
    });
  await rejectsWith(wd("c1:" + "2".repeat(64)), LedgerError, "reference");
  await rejectsWith(
    mintFixture(db, "withdrawal", {
      withdraws: [{ recordId: "hk_01JZZZZZZZZZZZZZZZZZZZZZ55", fieldPath: "/victimC", c: l.hack.record.victimC }],
    }),
    LedgerError,
    "reference",
  );
  assert.deepEqual(await snapshotState(db), before);
  // and the right one goes through
  const ok = await wd(l.hack.record.victimC);
  assert.equal(ok.record.kind, "withdrawal");
  assert.equal(ok.record.seq, 6);
});

await test("refusal: a head that disagrees with the chain, or is missing, refuses every mint", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const headRef = db.collection("ledgerHead").doc("main");
  const good = (await headRef.get()).data();
  await headRef.set({ ...good, seq: good.seq - 1 });
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model Two", "model")), LedgerError, "head-mismatch");
  await headRef.set({ ...good, headHash: "f".repeat(64) });
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model Two", "model")), LedgerError, "head-mismatch");
  await headRef.delete();
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model Two", "model")), LedgerError, "head-mismatch");
  assert.equal(await count(db, "ledger"), 6);
  await headRef.set(good);
  const ok = await mint(db, "subject", subjectBody("Fictional Model Two", "model"));
  assert.equal(ok.record.prevHash, l.claim.record.contentHash);
});

// ------------------------------------------------------------- concurrency

await test("concurrent mints serialise: no duplicate seq, no fork, every record chained", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const N = 12;
  const names = Array.from({ length: N }, (_, i) => `Fictional Model ${String.fromCharCode(65 + i)}`);
  const results = await Promise.all(names.map((n) => mintRecord("subject", subjectBody(n, "model"), [], { confirmSubject: foldSubjectName(n), db, now: nowFn, policy })));
  const recs = bySeq(await dump(db, "ledger"));
  assert.equal(recs.length, N + 1);
  assert.deepEqual(recs.map((r) => r.seq), Array.from({ length: N + 1 }, (_, i) => i));
  assert.equal(new Set(results.map((r) => r.record.seq)).size, N, "each mint got its own seq");
  recs.forEach((r, i) => i > 0 && assert.equal(r.prevHash, recs[i - 1].contentHash, `link at ${i}`));
  const head = (await db.collection("ledgerHead").doc("main").get()).data();
  assert.equal(head.seq, N);
  assert.equal(head.headHash, recs[N].contentHash);
  const v = await verifyLedger(recs, { head });
  assert.deepEqual(v.failures, [], JSON.stringify(v.failures));
});

await test("concurrent mints with reveals: each record keeps exactly its own reveals", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const f = () => fromFixture("hack");
  const results = await Promise.all(
    [0, 1, 2, 3, 4].map(() => {
      const { body, reveals, opts } = f();
      return mintRecord("hack", body, reveals, { db, now: nowFn, policy, ...opts });
    }),
  );
  assert.equal(await count(db, "ledger"), 6);
  const reveals = await dump(db, "ledgerReveals");
  assert.equal(reveals.length, 20);
  for (const r of results) {
    const mine = reveals.filter((x) => x.recordId === r.record.id);
    assert.equal(mine.length, 4);
    for (const m of mine) assert.equal(r.record[m.fieldPath.slice(1)], m.c);
  }
});

await test("a mint that loses a race to a refusal leaves the chain intact", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const settled = await Promise.allSettled([
    mint(db, "subject", subjectBody("Fictional Model One", "model")),
    mintFixture(db, "charter"),
    mint(db, "subject", subjectBody("Fictional Model Two", "model")),
    mintRecord("claim", { objectId: "hk_01JZZZZZZZZZZZZZZZZZZZZZ55" }, [], { db, now: nowFn, policy }),
  ]);
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled", "rejected"]);
  const recs = bySeq(await dump(db, "ledger"));
  assert.deepEqual(recs.map((r) => r.seq), [0, 1, 2]);
  assert.equal((await verifyLedger(recs)).ok, true);
});

// ------------------------------------------------------------ seal window

await test("window: no record from 23:55 to 00:20 UTC, and none on a day already sealed", async () => {
  assert.equal(inSealWindow(new Date("2026-12-01T23:54:59.999Z")), false);
  assert.equal(inSealWindow(new Date("2026-12-01T23:55:00.000Z")), true);
  assert.equal(inSealWindow(new Date("2026-12-02T00:00:00.000Z")), true);
  assert.equal(inSealWindow(new Date("2026-12-02T00:19:59.999Z")), true);
  assert.equal(inSealWindow(new Date("2026-12-02T00:20:00.000Z")), false);

  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await mintFixture(db, "charter");
  for (const t of ["2026-12-01T23:57:00.000Z", "2026-12-02T00:10:00.000Z"]) {
    setClock(t);
    await rejectsWith(mintRecord("subject", subjectBody("Fictional Model One", "model"), [], { confirmSubject: foldSubjectName("Fictional Model One"), db, now: nowFn, policy }), LedgerError, "seal-window");
  }
  assert.equal(await count(db, "ledger"), 1);

  // today already has a checkpoint (should never happen, but it refuses)
  setClock("2026-12-02T10:00:00.000Z");
  await db.collection("ledgerCheckpoints").doc("2026-12-02").create({ id: "2026-12-02" });
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model One", "model")), LedgerError, "sealed-day");
  assert.equal(await count(db, "ledger"), 1);
});

// -------------------------------------------------------------------- seal

await test("seal: refuses today, the future and anything malformed, without touching the database", async () => {
  const db = await freshDb();
  setClock("2026-12-05T12:00:00.000Z");
  for (const bad of ["2026-12-05", "2026-12-06", "2027-01-01", "2026-13-01", "2026-02-30", "2026-1-1", "", "yesterday", "2026-12-04x", "../x"]) {
    await assert.rejects(() => sealLedgerDay(bad, { db, now: nowFn }), /refusing to seal/, `rejects "${bad}"`);
  }
  if (db.log) assert.deepEqual(db.log, [], "rejected before any database call");
  assert.equal(await count(db, "ledgerCheckpoints"), 0);
  // the real clock too, as roots.test does
  const today = new Date().toISOString().slice(0, 10);
  await assert.rejects(() => sealLedgerDay(today, { db }), /refusing to seal/);
});

await test("seal: an empty day has no checkpoint; a sealed day is never rewritten", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await buildLedger(db); // all on 2026-12-01
  setClock("2026-12-05T12:00:00.000Z");
  assert.equal(await sealLedgerDay("2026-11-30", { db, now: nowFn }), false, "nothing recorded");
  assert.equal(await sealLedgerDay("2026-12-03", { db, now: nowFn }), false);
  assert.equal(await count(db, "ledgerCheckpoints"), 0);

  assert.equal(await sealLedgerDay("2026-12-01", { db, now: nowFn }), true);
  const ref = db.collection("ledgerCheckpoints").doc("2026-12-01");
  const cp = (await ref.get()).data();
  assert.deepEqual(
    Object.keys(cp).sort(),
    ["computedAt", "firstSeq", "headHash", "id", "prevCheckpointHash", "recordCount", "seq"],
  );
  assert.equal(cp.id, "2026-12-01");
  assert.equal(cp.firstSeq, 0);
  assert.equal(cp.seq, 5);
  assert.equal(cp.recordCount, 6);
  assert.equal(cp.prevCheckpointHash, null);
  assert.equal(cp.computedAt, "2026-12-05T12:00:00.000Z");
  const recs = bySeq(await dump(db, "ledger"));
  assert.equal(cp.headHash, recs[5].contentHash);

  // attach a stamp, seal again: the checkpoint and its stamp are untouched
  await ref.update({ otsProof: "AAAA", otsStampedAt: "x" });
  setClock("2026-12-06T12:00:00.000Z");
  assert.equal(await sealLedgerDay("2026-12-01", { db, now: nowFn }), true);
  const again = (await ref.get()).data();
  assert.equal(again.otsProof, "AAAA");
  assert.equal(again.computedAt, "2026-12-05T12:00:00.000Z");
  assert.equal(await count(db, "ledgerCheckpoints"), 1);
});

await test("seal: a lost race to create() keeps the first checkpoint", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await mintFixture(db, "charter");
  setClock("2026-12-03T12:00:00.000Z");
  const r = await Promise.all([sealLedgerDay("2026-12-01", { db, now: nowFn }), sealLedgerDay("2026-12-01", { db, now: nowFn })]);
  assert.deepEqual(r, [true, true]);
  assert.equal(await count(db, "ledgerCheckpoints"), 1);
});

await test("seal: days seal oldest first and link to each other; the verifier accepts the lot", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  const l = await buildLedger(db); // day 1: seq 0..5
  setClock("2026-12-03T10:00:00.000Z"); // nothing on day 2
  await mint(db, "subject", subjectBody("Fictional Model Two", "model")); // day 3: seq 6
  await mintFixture(db, "dispute", { targetId: l.claim.record.id, partyId: l.lab.record.id }); // day 3: seq 7
  setClock("2026-12-04T10:00:00.000Z");
  await mint(db, "subject", subjectBody("Fictional Model Three", "model")); // day 4: seq 8

  // day 3 before day 1 is out of order, and writes nothing
  setClock("2026-12-06T12:00:00.000Z");
  await rejectsWith(sealLedgerDay("2026-12-03", { db, now: nowFn }), LedgerError, "out-of-order");
  assert.equal(await count(db, "ledgerCheckpoints"), 0);

  const sealed = await sealLedgerPending({ db, now: nowFn });
  assert.deepEqual(sealed, ["2026-12-01", "2026-12-03", "2026-12-04"]);
  const cps = (await dump(db, "ledgerCheckpoints")).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(cps.map((c) => [c.firstSeq, c.seq, c.recordCount]), [[0, 5, 6], [6, 7, 2], [8, 8, 1]]);
  assert.equal(cps[0].prevCheckpointHash, null);
  assert.equal(cps[1].prevCheckpointHash, cps[0].headHash);
  assert.equal(cps[2].prevCheckpointHash, cps[1].headHash);

  const recs = bySeq(await dump(db, "ledger"));
  const head = (await db.collection("ledgerHead").doc("main").get()).data();
  const v = await verifyLedger(recs, { head, checkpoints: cps, now: nowFn() });
  assert.deepEqual(v.failures, [], JSON.stringify(v.failures));
  assert.equal(v.checkpointsChecked, 3);

  // a second pass finds nothing, and today (day 6 has no records anyway) is not sealed
  assert.deepEqual(await sealLedgerPending({ db, now: nowFn }), []);
});

await test("seal: pending never seals today, and a mint into a sealed day (clock stepped back) is refused", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await mintFixture(db, "charter");
  setClock("2026-12-02T10:00:00.000Z");
  await mint(db, "subject", subjectBody("Fictional Model One", "model"));
  assert.deepEqual(await sealLedgerPending({ db, now: nowFn }), ["2026-12-01"], "today's record stays open");
  assert.equal(await count(db, "ledgerCheckpoints"), 1);

  // the clock steps back into the sealed day: refused, nothing written
  setClock("2026-12-01T11:00:00.000Z");
  await rejectsWith(mintRecord("subject", subjectBody("Fictional Model Two", "model"), [], { confirmSubject: foldSubjectName("Fictional Model Two"), db, now: nowFn, policy }), LedgerError, "sealed-day");
  assert.equal(await count(db, "ledger"), 2);
  // once 2026-12-02 is sealed too, nothing can join it either
  setClock("2026-12-04T10:00:00.000Z");
  await sealLedgerPending({ db, now: nowFn });
  assert.equal(await count(db, "ledgerCheckpoints"), 2);
  setClock("2026-12-02T12:00:00.000Z");
  await rejectsWith(mintRecord("subject", subjectBody("Fictional Model Three", "model"), [], { confirmSubject: foldSubjectName("Fictional Model Three"), db, now: nowFn, policy }), LedgerError, "sealed-day");
  assert.equal(await count(db, "ledger"), 2);
});

await test("seal: a ledger with a gap in the day's run is refused rather than sealed", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await buildLedger(db);
  const victim = bySeq(await dump(db, "ledger"))[3];
  await db.collection("ledger").doc(victim.id).delete();
  setClock("2026-12-03T10:00:00.000Z");
  await rejectsWith(sealLedgerDay("2026-12-01", { db, now: nowFn }), LedgerError, "corrupt");
  assert.equal(await count(db, "ledgerCheckpoints"), 0);
});

// ------------------------------------------------------- takedown + status

await test("takedown: deleting a reveal reads as unrevealed, then a withdrawal record reads as withdrawn", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const c = l.hack.record.victimC;
  assert.equal(await deleteReveals([c], { db }), 1);
  assert.equal(await deleteReveals([c], { db }), 0, "already gone");
  await assert.rejects(() => deleteReveals(["nope"], { db }), LedgerError);
  const status = async () => {
    const recs = bySeq(await dump(db, "ledger"));
    const reveals = (await dump(db, "ledgerReveals")).map(({ id, ...r }) => r);
    const rep = await checkReveals(recs, reveals);
    return rep.items.find((x) => x.c === c).status;
  };
  assert.equal(await status(), "unrevealed");
  await mintFixture(db, "withdrawal", { withdraws: [{ recordId: l.hack.record.id, fieldPath: "/victimC", c }] });
  assert.equal(await status(), "withdrawn");
});

// ----------------------------------------------------------- all kinds chain

await test("every kind mints and the whole chain verifies (retraction aside, see below)", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  const l = await buildLedger(db);
  await mintFixture(db, "dispute", { targetId: l.claim.record.id, partyId: l.lab.record.id });
  await mintFixture(db, "withdrawal", { withdraws: [{ recordId: l.hack.record.id, fieldPath: "/victimC", c: l.hack.record.victimC }] });
  const recs = bySeq(await dump(db, "ledger"));
  assert.deepEqual(
    [...new Set(recs.map((r) => r.kind))].sort(),
    ["charter", "claim", "dispute", "hack", "subject", "withdrawal"],
  );
  const v = await verifyLedger(recs);
  assert.deepEqual(v.failures, [], JSON.stringify(v.failures));
});

// A second claim about the same hack, built like the one in buildLedger.
const mintClaim = (db, l, overrides = {}) =>
  mintFixture(db, "claim-agent", {
    objectId: l.hack.record.id,
    subjectIds: [l.model.record.id],
    claimantId: l.lab.record.id,
    agentAction: { ...fixture("claim-agent").record.agentAction, deployerId: l.dep.record.id, evaluatorId: l.lab.record.id },
    ...overrides,
  });
const retract = (db, ids, extra = {}) => mintFixture(db, "retraction", { retracts: ids, supersededBy: undefined, reason: "misclassified", ...extra });

await test("retraction mints in the shape the schema freezes (an array), and the verifier accepts it", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const replacement = await mintClaim(db, l);
  const rt = await mintFixture(db, "retraction", { retracts: [l.claim.record.id], supersededBy: replacement.record.id });
  assert.deepEqual(rt.record.retracts, [l.claim.record.id]);
  await rejectsWith(mintFixture(db, "retraction", { retracts: [l.ch.record.id] }), LedgerError, "reference");
  await rejectsWith(mintFixture(db, "retraction", { retracts: ["cl_01JZZZZZZZZZZZZZZZZZZZZZ55"] }), LedgerError, "reference");
  // The verifier must accept the frozen schema's array form of `retracts`.
  const v = await verifyLedger(bySeq(await dump(db, "ledger")));
  assert.equal(v.ok, true, JSON.stringify(v.failures));
});

await test("retraction refusals: a retraction, a withdrawal, a charter, an already retracted record, a missing or mismatched replacement", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const rt = await retract(db, [l.claim.record.id]);
  const n = await count(db, "ledger");
  // a retraction cannot be retracted
  await rejectsWith(retract(db, [rt.record.id]), LedgerError, "reference");
  // the first retraction wins: no second retraction of the same record, alone or in a batch
  await rejectsWith(retract(db, [l.claim.record.id]), LedgerError, "reference");
  await rejectsWith(retract(db, [l.hack.record.id, l.claim.record.id]), LedgerError, "reference");
  // a withdrawal cannot be retracted
  const c = l.hack.record.victimC;
  const wd = await mintFixture(db, "withdrawal", { withdraws: [{ recordId: l.hack.record.id, fieldPath: "/victimC", c }] });
  await rejectsWith(retract(db, [wd.record.id]), LedgerError, "reference");
  // the charter
  await rejectsWith(retract(db, [l.ch.record.id]), LedgerError, "reference");
  // a replacement that does not exist, or is not the kind of the record it replaces
  await rejectsWith(
    mintFixture(db, "retraction", { retracts: [l.hack.record.id], reason: "duplicate", supersededBy: "hk_01JZZZZZZZZZZZZZZZZZZZZZ55" }),
    LedgerError,
    "reference",
  );
  await rejectsWith(
    mintFixture(db, "retraction", { retracts: [l.hack.record.id], reason: "duplicate", supersededBy: l.model.record.id }),
    LedgerError,
    "reference",
  );
  assert.equal(await count(db, "ledger"), n + 1, "only the withdrawal was added");
  // a retraction of an unretracted record still works
  await retract(db, [l.hack.record.id]);
  const v = await verifyLedger(bySeq(await dump(db, "ledger")));
  assert.equal(v.ok, true, JSON.stringify(v.failures));
});

await test("retraction refusals: a claim about a retracted hack or subject, and a hack inside a retracted hack", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const other = await mint(db, "subject", subjectBody("Fictional Model Other", "model"));
  await retract(db, [other.record.id]);
  await rejectsWith(mintClaim(db, l, { subjectIds: [other.record.id] }), LedgerError, "reference");
  await rejectsWith(mintClaim(db, l, { subjectIds: [l.model.record.id, other.record.id] }), LedgerError, "reference");
  // a retracted claimant or deployer is refused as well
  await retract(db, [l.dep.record.id]);
  await rejectsWith(mintClaim(db, l), LedgerError, "reference");
  const db2 = await freshDb();
  const l2 = await buildLedger(db2);
  const part = await mintFixture(db2, "hack", { partOf: l2.hack.record.id });
  assert.equal(part.record.partOf, l2.hack.record.id);
  await retract(db2, [l2.hack.record.id]);
  await rejectsWith(mintClaim(db2, l2), LedgerError, "reference");
  await rejectsWith(mintFixture(db2, "hack", { partOf: l2.hack.record.id }), LedgerError, "reference");
  // an unrelated, unretracted hack and claim still mint
  const h2 = await mintFixture(db2, "hack");
  await mintClaim(db2, l2, { objectId: h2.record.id });
});

await test("disputes: allowed against a retracted record; refused against a charter, subject, retraction or withdrawal", async () => {
  const db = await freshDb();
  const l = await buildLedger(db);
  const rt = await retract(db, [l.claim.record.id]);
  const against = (targetId) => mintFixture(db, "dispute", { targetId, partyId: l.lab.record.id });
  await against(l.claim.record.id); // retracted, still disputable
  await against(l.hack.record.id);
  const n = await count(db, "ledger");
  await rejectsWith(against(l.ch.record.id), LedgerError, "reference");
  await rejectsWith(against(l.model.record.id), LedgerError, "reference");
  await rejectsWith(against(rt.record.id), LedgerError, "reference");
  const wd = await mintFixture(db, "withdrawal", { withdraws: [{ recordId: l.hack.record.id, fieldPath: "/victimC", c: l.hack.record.victimC }] });
  await rejectsWith(against(wd.record.id), LedgerError, "reference");
  assert.equal(await count(db, "ledger"), n + 1);
});

await test("recordedAt: a last record dated without milliseconds is refused at mint, and nothing is written", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  await mintFixture(db, "charter");
  const doc = db.collection("ledger").doc((await dump(db, "ledger"))[0].id);
  const rec = (await doc.get()).data();
  const { contentHash: _drop, ...rest } = rec;
  const odd = { ...rest, recordedAt: "2026-12-01T11:00:00Z" }; // later than the test clock, so the clamp keeps it
  const hash = await computeLedgerHash(odd);
  await doc.set({ ...odd, contentHash: hash });
  await db.collection("ledgerHead").doc("main").set({ seq: 0, headHash: hash, recordedAt: odd.recordedAt });
  const err = await rejectsWith(mint(db, "subject", subjectBody("Fictional Model Millis", "model")), LedgerError, "clock");
  assert.match(err.message, /mmm/);
  assert.equal(await count(db, "ledger"), 1);
});

await test("subjects: names collide by skeleton, a retracted subject still blocks its name, and a Latin/Cyrillic mix is refused", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const a = await mint(db, "subject", subjectBody("Open AI", "vendor"));
  for (const n of ["OpenAI", "openai", "Open-AI", "OPEN  AI", "Open.AI"]) {
    await rejectsWith(mint(db, "subject", subjectBody(n, "vendor")), LedgerError, "bad-input");
  }
  // retracted, still taken
  await retract(db, [a.record.id]);
  await rejectsWith(mint(db, "subject", subjectBody("OpenAI", "vendor")), LedgerError, "bad-input");
  // a Cyrillic A in the first letter
  await rejectsWith(mint(db, "subject", subjectBody("\u0410nthropic", "vendor")), LedgerError, "schema");
  const n = await count(db, "ledger");
  assert.equal(n, 3, "charter, Open AI, its retraction");
  // an unrelated name is fine
  await mint(db, "subject", subjectBody("Fictional Model Unrelated", "model"));
});

await test("subjects: confirmSubject must equal the folded name; a different name's confirmation approves nothing", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const b = subjectBody("Fictional Holdings Group", "vendor");
  await rejectsWith(mint(db, "subject", b, [], { confirmSubject: undefined }), MintViolationError);
  await rejectsWith(mint(db, "subject", b, [], { confirmSubject: "fictional model one" }), MintViolationError);
  await rejectsWith(mint(db, "subject", b, [], { confirmSubject: undefined, confirmNotVictim: true }), MintViolationError);
  const ok = await mint(db, "subject", b, [], { confirmSubject: foldSubjectName("Fictional Holdings Group") });
  assert.equal(ok.record.name, "Fictional Holdings Group");
});

await test("subjects: a name needs confirmSubject or the allowlist; look-alikes and edge spaces are refused", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const org = subjectBody("Fictional Holdings Group", "vendor");
  await rejectsWith(mint(db, "subject", org, [], { confirmSubject: undefined }), MintViolationError);
  const a = await mint(db, "subject", org, []);
  assert.equal(a.record.name, "Fictional Holdings Group");
  await rejectsWith(mint(db, "subject", subjectBody("fictional holdings group", "vendor"), []), LedgerError, "bad-input");
  const listed = await mint(db, "subject", subjectBody("Fictional Agency Two", "government-body"), [], { confirmSubject: undefined, subjectAllowlist: ["fictional  agency TWO"] });
  assert.equal(listed.record.subjectKind, "government-body");
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model ", "model")), LedgerError, "schema");
});

await test("clock: a record dated more than two minutes ahead of server time is refused; a lone surrogate or BigInt is a bad-input", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const n = await count(db, "ledger");
  await rejectsWith(
    mintRecord("subject", subjectBody("Fictional Model Clock", "model"), [], { confirmSubject: foldSubjectName("Fictional Model Clock"), db, now: () => new Date(Date.now() + 3 * 3600_000), policy }),
    LedgerError,
    "clock",
  );
  const f = fromFixture("hack");
  const withValue = (v) => f.reveals.map((r) => (r.fieldPath === "/titleC" ? { ...r, value: v } : r));
  await rejectsWith(mint(db, "hack", f.body, withValue("Example\ud800 Corp"), f.opts), LedgerError, "bad-input");
  await rejectsWith(mint(db, "hack", f.body, withValue(10n), f.opts), LedgerError, "bad-input");
  assert.equal(await count(db, "ledger"), n, "nothing was written");
});

await test("integrity: a mint refuses to extend a ledger whose tip was edited, and a seal refuses a day that does not hash", async () => {
  const db = await freshDb();
  await mintFixture(db, "charter");
  const a = await mint(db, "subject", subjectBody("Fictional Model A", "model"));
  await db.collection("ledger").doc(a.record.id).update({ name: "Fictional Edited" });
  await rejectsWith(mint(db, "subject", subjectBody("Fictional Model B", "model")), LedgerError, "corrupt");
  await rejectsWith(sealLedgerDay("2026-12-01", { db, now: () => new Date("2026-12-02T00:30:00.000Z") }), LedgerError, "corrupt");
  assert.equal(await count(db, "ledgerCheckpoints"), 0);
});

// ------------------------------------------------------------------ routes

await test("routes: list, get, head, checkpoint, ots and proof, and none of them reads or returns a reveal", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  const l = await buildLedger(db);
  setClock("2026-12-02T10:00:00.000Z");
  await mint(db, "subject", subjectBody("Fictional Model Two", "model"));
  setClock("2026-12-04T10:00:00.000Z");
  await sealLedgerPending({ db, now: nowFn });
  await db.collection("ledgerCheckpoints").doc("2026-12-01").update({ otsProof: Buffer.from("proof-bytes").toString("base64") });

  const bodies = [];
  const get = async (path, q = {}) => {
    const r = await handleLedgerRead(db, path, q);
    bodies.push(JSON.stringify(r.json ?? ""));
    return r;
  };

  const head = await get("/api/ledger/head");
  assert.equal(head.status, 200);
  assert.equal(head.json.seq, 6);

  const all = await get("/api/ledger/records");
  assert.deepEqual(all.json.records.map((r) => r.seq), [0, 1, 2, 3, 4, 5, 6]);
  const page = await get("/records", { after: "2", limit: "2" });
  assert.deepEqual(page.json.records.map((r) => r.seq), [3, 4]);
  const kind = await get("/records", { kind: "subject" });
  assert.deepEqual(kind.json.records.map((r) => r.kind), ["subject", "subject", "subject", "subject"]);
  const recent = await get("/records", { order: "recent", kind: "subject", limit: "1" });
  assert.equal(recent.json.records[0].seq, 6);
  const rec = await get(`/api/ledger/records/${l.hack.record.id}`);
  assert.equal(rec.json.contentHash, l.hack.record.contentHash);

  const cps = await get("/checkpoints");
  assert.deepEqual(cps.json.checkpoints.map((c) => c.id), ["2026-12-01", "2026-12-02"]);
  assert.ok(cps.json.checkpoints.every((c) => !("otsProof" in c)), "the stamp is served by its own route");
  assert.equal(cps.json.checkpoints[0].otsStamped, true);
  assert.equal(cps.json.checkpoints[1].otsStamped, false);
  assert.deepEqual((await get("/checkpoints", { after: "2026-12-01" })).json.checkpoints.map((c) => c.id), ["2026-12-02"]);
  assert.equal((await get("/checkpoints/2026-12-01")).json.seq, 5);

  const ots = await handleLedgerRead(db, "/checkpoints/2026-12-01/ots");
  assert.equal(ots.status, 200);
  assert.equal(Buffer.from(ots.bytes).toString(), "proof-bytes");
  assert.equal((await handleLedgerRead(db, "/checkpoints/2026-12-02/ots")).status, 404);

  const proof = await get(`/proof/${l.hack.record.id}`);
  assert.equal(proof.status, 200);
  assert.equal(proof.json.checkpoint.id, "2026-12-01");
  assert.deepEqual(proof.json.segment.map((r) => r.seq), [4, 5]);
  const verified = await verifyLedgerInclusion(proof.json);
  assert.equal(verified.ok, true, verified.reason);
  // the same proof the verifier builds itself
  const recs = bySeq(await dump(db, "ledger"));
  const cpsRaw = await dump(db, "ledgerCheckpoints");
  assert.equal(ledgerInclusionProof(recs, cpsRaw, l.hack.record.id).segment.length, proof.json.segment.length);

  // an unsealed record has no proof yet
  setClock("2026-12-04T11:00:00.000Z");
  const late = await mint(db, "subject", subjectBody("Fictional Model Three", "model"));
  assert.equal((await get(`/proof/${late.record.id}`)).status, 404);

  // validation
  assert.equal((await get("/records", { limit: "0" })).status, 400);
  assert.equal((await get("/records", { limit: "501" })).status, 400);
  assert.equal((await get("/records", { limit: "abc" })).status, 400);
  assert.equal((await get("/records", { after: "-5" })).status, 400);
  assert.equal((await get("/records", { kind: "constructor" })).status, 400);
  assert.equal((await get("/records", { kind: "nope" })).status, 400);
  assert.equal((await get("/records/not-an-id")).status, 400);
  assert.equal((await get("/records/hk_01JZZZZZZZZZZZZZZZZZZZZZ55")).status, 404);
  assert.equal((await get("/checkpoints/2026-13-01")).status, 400);
  assert.equal((await get("/checkpoints/2026-12-30")).status, 404);
  assert.equal((await get("/reveals")).status, 404);
  assert.equal((await get("/ledgerReveals/abc")).status, 404);
  assert.equal((await get("/nothing")).status, 404);

  // never a reveal: no cleartext in any body, and the reveals collection was never read
  const joined = bodies.join("\n");
  for (const r of await dump(db, "ledgerReveals")) {
    assert.ok(!joined.includes(r.salt), "a salt left the building");
    const text = typeof r.value === "string" ? r.value : JSON.stringify(r.value);
    assert.ok(!joined.includes(text), `cleartext ${text.slice(0, 20)} left the building`);
  }
});

await test("routes: reads touch only the ledger collections, never reveals", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  const l = await buildLedger(db);
  if (!db.log) return; // emulator: no access log
  const mark = db.log.length;
  setClock("2026-12-04T10:00:00.000Z");
  await sealLedgerPending({ db, now: nowFn });
  const afterSeal = db.log.length;
  for (const p of ["/head", "/records", `/records/${l.hack.record.id}`, "/checkpoints", "/checkpoints/2026-12-01", "/checkpoints/2026-12-01/ots", `/proof/${l.hack.record.id}`]) {
    await handleLedgerRead(db, p, {});
  }
  const routeColls = new Set(db.log.slice(afterSeal).map((x) => x.coll));
  assert.ok([...routeColls].every((c) => ["ledger", "ledgerHead", "ledgerCheckpoints"].includes(c)), [...routeColls].join());
  assert.ok(!db.log.slice(mark, afterSeal).some((x) => x.coll === "ledgerReveals"), "the seal never touches reveals");
});

// ----------------------------------------------- separate stream, and the switch

await test("separate stream: minting, sealing and reading never touch roots or events", async () => {
  const db = await freshDb();
  setClock("2026-12-01T10:00:00.000Z");
  const l = await buildLedger(db);
  await mintFixture(db, "dispute", { targetId: l.claim.record.id, partyId: l.lab.record.id });
  setClock("2026-12-04T10:00:00.000Z");
  await sealLedgerPending({ db, now: nowFn });
  for (const p of ["/head", "/records", "/checkpoints", `/proof/${l.hack.record.id}`]) await handleLedgerRead(db, p, {});
  await deleteReveals([l.hack.record.victimC], { db });
  if (db.log) {
    const touched = db._touched();
    assert.ok(touched.every((c) => LEDGER_COLLS.includes(c)), `touched ${touched.join()}`);
    assert.ok(!touched.includes("roots") && !touched.includes("events"));
  }
  assert.equal(await count(db, "roots"), 0);
  assert.equal(await count(db, "events"), 0);
  // and the source says so too: no reference to either collection by name
  for (const f of ["ledger.ts", "ledgerFunctions.ts"]) {
    const src = readFileSync(join(here, f), "utf8");
    assert.ok(!/["'](roots|events)["']/.test(src), `${f} names roots or events as a string`);
    assert.ok(!/collection\(\s*["'`](roots|events|civilizations)/.test(src));
  }
});

await test("switch: LEDGER_ENABLED is true (the backend flip), index.ts defines nothing unless it is true, and write routes are private", async () => {
  // The value is the flip commit; scripts/ledger/check-wiring.mjs ties it to firebase.json.
  assert.equal(LEDGER_ENABLED, true);
  const indexSrc = readFileSync(join(here, "index.ts"), "utf8");
  assert.match(indexSrc, /LEDGER_ENABLED \? buildLedgerFunctions\(\) : undefined/);
  assert.ok(!/export const (ledgerApi|nightlyLedgerSeal|upgradeLedgerOts|sealLedgerDayManual)\s*=\s*(onRequest|onSchedule)/.test(indexSrc));
  const { buildLedgerFunctions } = await import("../lib-modules/ledgerFunctions.js");
  const fns = buildLedgerFunctions();
  assert.deepEqual(Object.keys(fns).sort(), ["ledgerApi", "nightlyLedgerSeal", "sealLedgerDayManual", "upgradeLedgerOts"]);
  const ep = (f) => f.__endpoint;
  assert.deepEqual(ep(fns.ledgerApi).httpsTrigger.invoker, ["public"]);
  assert.deepEqual(ep(fns.sealLedgerDayManual).httpsTrigger.invoker, ["private"]);
  assert.equal(ep(fns.nightlyLedgerSeal).scheduleTrigger.schedule, "25 0 * * *");
  assert.notEqual(ep(fns.nightlyLedgerSeal).scheduleTrigger.schedule, "15 0 * * *", "not the events root's slot");
  // the public route is read-only
  const src = readFileSync(join(here, "ledgerFunctions.ts"), "utf8");
  assert.match(src, /req\.method !== "GET" && req\.method !== "HEAD"/);
  assert.equal((src.match(/invoker: "public"/g) ?? []).length, 1);
  // the route is guarded by the switch in source, and while the switch is off it answers 404 even if somehow deployed
  assert.match(src, /LEDGER_ENABLED/);
  if (!LEDGER_ENABLED) {
    const res = { code: 0, body: null, headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
    await fns.ledgerApi({ method: "GET", path: "/api/ledger/head", query: {} }, res);
    assert.equal(res.code, 404);
  }
});

await test("rules and indexes: the ledger collections are public read (reveals: get only, never list), write false, behind the default deny", async () => {
  const rules = readFileSync(join(repo, "firestore.rules"), "utf8");
  for (const c of LEDGER_COLLS) {
    const m = rules.match(new RegExp(`match /${c}/\\{id\\} \\{([^}]*)\\}`));
    assert.ok(m, `${c} has a rule`);
    if (c === "ledgerReveals") {
      // get by document id only: a list would let one scrape mirror every cleartext value
      assert.match(m[1], /allow get: if true;/);
      assert.match(m[1], /allow list: if false;/);
      assert.ok(!/allow read/.test(m[1]), "ledgerReveals must not allow list through `read`");
    } else {
      assert.match(m[1], /allow read: if true;/);
    }
    assert.match(m[1], /allow write: if false;/);
    assert.ok(!/allow (create|update|delete|write): if (true|request)/.test(m[1]));
  }
  const last = rules.lastIndexOf("match /{document=**}");
  assert.ok(last > rules.indexOf("match /ledgerReveals/"), "default deny stays last");
  assert.match(rules.slice(last), /allow read, write: if false;/);
  const idx = JSON.parse(readFileSync(join(repo, "firestore.indexes.json"), "utf8")).indexes.filter((i) => i.collectionGroup === "ledger");
  const sig = idx.map((i) => i.fields.map((f) => `${f.fieldPath}:${f.order}`).join(","));
  assert.ok(sig.includes("kind:ASCENDING,seq:ASCENDING"));
  assert.ok(sig.includes("kind:ASCENDING,recordedAt:DESCENDING"));
});

await test("opentimestamps: the ledger stamps a checkpoint's headHash and leaves roots alone", async () => {
  const { anchorDailyRoot, stampMissing } = await import("../lib-modules/opentimestamps.js");
  const db = await freshDb();
  const hex = "ab".repeat(32);
  db._seed?.("ledgerCheckpoints", "2026-12-01", { id: "2026-12-01", headHash: hex });
  if (!db._seed) await db.collection("ledgerCheckpoints").doc("2026-12-01").set({ id: "2026-12-01", headHash: hex });
  await db.collection("ledgerCheckpoints").doc("2026-12-02").set({ id: "2026-12-02", headHash: "not hex" });
  const stamped = [];
  const stamp = async (h) => { stamped.push(h); return new Uint8Array([1, 2, 3]); };
  await anchorDailyRoot("2026-12-01", "ledgerCheckpoints", "headHash", { db, stamp });
  assert.deepEqual(stamped, [hex]);
  const cp = (await db.collection("ledgerCheckpoints").doc("2026-12-01").get()).data();
  assert.equal(cp.otsProof, Buffer.from([1, 2, 3]).toString("base64"));
  assert.ok(cp.otsStampedAt);
  // not hex: skipped, not stamped as garbage
  await anchorDailyRoot("2026-12-02", "ledgerCheckpoints", "headHash", { db, stamp });
  assert.equal(stamped.length, 1);
  // already stamped: not stamped again
  await anchorDailyRoot("2026-12-01", "ledgerCheckpoints", "headHash", { db, stamp });
  assert.equal(stamped.length, 1);
  const r = await stampMissing("ledgerCheckpoints", "headHash", { db, stamp });
  assert.deepEqual(r, { attempted: 1, stamped: 0 });
  if (db.log) assert.ok(!db._touched().includes("roots"));
  assert.equal(await count(db, "roots"), 0);
});

console.log(`ledger.test: ALL PASS (${passed} tests${USE_EMULATOR ? ", emulator" : ", in-memory"})`);
