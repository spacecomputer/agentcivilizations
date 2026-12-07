// Adversarial leak review of the ledger mint (assignment D). Read-only with
// respect to production code: it drives mintRecord on the in-memory
// Firestore and looks for any reveal value (or salt) outside `ledgerReveals`:
// in a stored record, in the head, in a thrown error, in a read route.
//
// Every name is fictional. Usage: node functions/src/ledgerLeak.test.mjs
// Lines starting "GAP:" are findings that currently hold; the process exits
// 1 when any gap is present, so a fix shows up as a clean run.
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mintRecord, handleLedgerRead } from "../lib-modules/ledger.js";
import { pickCollections } from "../lib-modules/backup.js";
import { fakeFirestore } from "./__fixtures__/fakeFirestore.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, "..", "..", "packages/schema/src/__fixtures__/ledger");
const policy = JSON.parse(readFileSync(join(fixtureDir, "test-policy.json"), "utf8"));
const fixture = (n) => JSON.parse(readFileSync(join(fixtureDir, "ok", `${n}.json`), "utf8"));

let clock = Date.parse("2026-12-01T10:00:00.000Z");
const now = () => new Date(clock);
const mint = (db, kind, body, reveals = [], opts = {}) => {
  clock += 60_000;
  return mintRecord(kind, body, reveals, { db, now, policy, ...opts });
};
const ENV = ["schema", "id", "kind", "recordedAt", "seq", "prevHash"];
function fromFixture(name, overrides = {}) {
  const f = fixture(name);
  const body = { ...f.record };
  for (const k of ENV) delete body[k];
  const reveals = f.reveals.map((r) => {
    delete body[r.fieldPath.slice(1)];
    return { fieldPath: r.fieldPath, value: r.value };
  });
  return { body: { ...body, ...overrides }, reveals, opts: { own: f.request.own, confirmNotPerson: f.request.confirmNotPerson } };
}
const mintFx = (db, name, ov, extra = {}) => {
  const { body, reveals, opts } = fromFixture(name, ov);
  return mint(db, fixture(name).kind, body, reveals, { ...opts, ...extra });
};

const strings = (v, out = new Set()) => {
  if (typeof v === "string") out.add(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
};
const dump = async (db, c) => (await db.collection(c).get()).docs.map((d) => ({ id: d.id, ...d.data() }));

const gaps = [];
const gap = (msg) => {
  gaps.push(msg);
  console.log(`GAP: ${msg}`);
};
let ok = 0;
const pass = (msg) => {
  ok++;
  console.log(`ok:  ${msg}`);
};

const db = fakeFirestore();
await mintFx(db, "charter");
const hack = await mintFx(db, "hack");
const hackFx = fixture("hack");
const SECRETS = new Set();
for (const r of hackFx.reveals) {
  strings(r.value, SECRETS);
}
// Words and hosts a careless renderer might derive from a value.
const derived = new Set();
for (const s of SECRETS) {
  try {
    derived.add(new URL(s).hostname);
  } catch {
    /* not a URL */
  }
}
// sourceIds and ISO dates are clear fields by design, so they are not secrets.
const CLEAR_OK = /^(\d{4}(-\d{2}(-\d{2})?)?|example-[a-z]+)$/;
const needles = [...SECRETS, ...derived].filter((s) => s.length >= 4 && !CLEAR_OK.test(s));
const salts = (await dump(db, "ledgerReveals")).map((r) => r.salt);

// 1. Nothing outside ledgerReveals holds a value or a salt.
const spill = [];
for (const coll of ["ledger", "ledgerHead", "ledgerCheckpoints"]) {
  const text = JSON.stringify(await dump(db, coll));
  for (const n of [...needles, ...salts]) if (text.includes(n)) spill.push(`${coll} holds ${JSON.stringify(n)}`);
}
assert.deepEqual(spill, [], "stored record / head carries a reveal value or salt");
pass("ledger, ledgerHead and ledgerCheckpoints hold no reveal value, derived host or salt");

// 2. Read routes (a replay of B1's check, plus the proof route and 404s).
const routes = ["/head", "/records", `/records/${hack.record.id}`, "/records?order=recent", `/proof/${hack.record.id}`, "/checkpoints", "/nope"];
for (const r of routes) {
  const out = await handleLedgerRead(db, `/api/ledger${r}`, r.includes("?") ? { order: "recent" } : {});
  const t = JSON.stringify(out);
  for (const n of [...needles, ...salts]) assert.ok(!t.includes(n), `${r} leaks ${n.slice(0, 3)}`);
}
pass("read routes never return a value or salt");

// 3. Thrown errors. Each bad mint must not echo a value in message, stack,
//    or util.inspect(err) (what console.error prints, including
//    violations[].detail).
async function failing(label, reveals, overrides = {}, opts = {}) {
  const f = fromFixture("hack", overrides);
  const body = f.body;
  const rv = f.reveals.map((r) => reveals[r.fieldPath] ?? r);
  let err;
  try {
    await mint(db, "hack", body, rv, { ...f.opts, ...opts });
  } catch (e) {
    err = e;
  }
  if (!err) return `${label}: unexpectedly minted`;
  const text = [err.message, err.stack, inspect(err, { depth: 6 }), JSON.stringify(err.violations ?? null)].join("\n");
  return { err, text };
}

const SECRET_HOST = "www.victim-secret-host.example";
const r1 = await failing("source on a host the policy row does not allow", {
  "/sourcesC": {
    fieldPath: "/sourcesC",
    value: [{ sourceId: hackFx.reveals.find((r) => r.fieldPath === "/sourcesC").value[0].sourceId, url: `https://${SECRET_HOST}/story` }],
  },
});
if (typeof r1 === "string") console.log("note:", r1);
else if (r1.text.includes(SECRET_HOST)) gap(`a rejected mint puts the source URL host in the error (violations[].detail): ${r1.err.name}`);
else { console.log("   r1 error:", r1.err.name, r1.err.message.slice(0,160), JSON.stringify(r1.err.violations ?? null).slice(0,300)); pass("host mismatch error does not echo the host"); }

const r2 = await failing("malformed victim", {
  "/victimC": { fieldPath: "/victimC", value: { name: "Secret Victim Name Ltd", orgDomain: 12345 } },
});
if (typeof r2 === "string") console.log("note:", r2);
else if (r2.text.includes("Secret Victim Name")) gap("a malformed victim reveal echoes the victim name in the error");
else pass("malformed victim error does not echo the name");

const r3 = await failing("non-NFC value", {
  "/titleC": { fieldPath: "/titleC", value: "Café Secret Title" },
});
if (typeof r3 === "string") console.log("note:", r3);
else if (r3.text.includes("Secret Title")) gap("a non-NFC title echoes in the error");
else pass("non-NFC error does not echo the title");

// 4. Free-text smuggling into the hashed (public, permanent) side.
async function smuggle(label, kind, bodyPatch, bodyDelete = []) {
  const f = kind === "hack" ? fromFixture("hack") : null;
  const body = f ? { ...f.body, ...bodyPatch } : bodyPatch;
  bodyDelete.forEach((k) => delete body[k]);
  try {
    await mint(db, kind, body, f ? f.reveals : [], f ? f.opts : {});
    return true;
  } catch {
    return false;
  }
}
const minted = await smuggle("victim name in a clear field", "hack", { sector: "Secret Victim Ltd" });
assert.equal(minted, false);
pass("a victim name in an enum field is refused");
const m2 = await smuggle("victim name in attackCampaign", "hack", { campaignAnchors: { attackCampaign: "Secret Victim Ltd" } });
assert.equal(m2, false);
pass("a victim name in a campaign anchor is refused");

// The one clear-text exception: subject.name. Nothing stops a victim being
// minted as a subject; and no withdrawal can ever remove it.
let victimSubject = null;
try {
  victimSubject = await mint(db, "subject", { name: "Fictional Bank Holdings", isNaturalPerson: false, subjectKind: "vendor" });
} catch (e) {
  console.log("note: subject mint refused:", e.message);
}
if (victimSubject) {
  gap("subject.name is permanent clear text and nothing distinguishes a victim from a vendor; policy only (memo: 'Victims are never subjects')");
  let withdrew = true;
  try {
    await mintFx(db, "withdrawal", {
      withdraws: [{ recordId: victimSubject.record.id, fieldPath: "/name", c: "c1:" + "0".repeat(64) }],
    });
  } catch {
    withdrew = false;
  }
  if (!withdrew) gap("a subject name cannot be withdrawn: withdrawal fieldPath is limited to commitment fields");
}


// 5. Salts. A caller may supply its own salt (the pre-committed form). The
//    mint accepts a constant salt reused for every field, which makes the
//    commitment a dictionary-guessable hash once the reveal is deleted.
{
  const f = fromFixture("hack");
  const weak = "0".repeat(64);
  const rv = f.reveals.map((r) => ({ ...r, salt: weak }));
  let minted5 = false;
  try {
    await mint(db, "hack", f.body, rv, f.opts);
    minted5 = true;
  } catch {
    /* refused: good */
  }
  if (minted5) gap("mint accepts a caller-supplied all-zero salt reused across every field of a record (commitments become guessable after takedown)");
  else pass("a constant, reused salt is refused");
}

// 6. Backups. The exclusion is a deny-list on the exact name, so any other
//    collection that ever holds cleartext (a staging or draft store) is
//    exported for a year by default.
{
  const picked = pickCollections(["events", "roots", "ledger", "ledgerReveals", "ledgerRevealsStaging", "ledgerDrafts"]);
  if (picked.includes("ledgerRevealsStaging") || picked.includes("ledgerDrafts")) {
    gap("backup excludes only the exact name 'ledgerReveals'; a differently named cleartext collection would be exported (deny-list, not allow-list)");
  } else pass("backup excludes cleartext-looking collection names");
  assert.ok(!picked.includes("ledgerReveals"));
  pass("backup excludes ledgerReveals");
}

console.log(`\n${ok} ok, ${gaps.length} gap(s)`);
process.exit(gaps.length ? 1 : 0);
