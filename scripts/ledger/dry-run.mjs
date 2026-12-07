#!/usr/bin/env node
// The full Phase 1 dry run (memo, Implementation order step 6), on the Firestore
// emulator, with FICTIONAL data only. It drives the real tools as child processes:
// scripts/ledger/mint.mjs, withdraw.mjs, export.mjs and the real verifier CLI.
//
//   JAVA_HOME=/opt/homebrew/opt/openjdk@21 \
//   npx firebase emulators:exec --only firestore --project demo-ledger-dryrun \
//     "node scripts/ledger/dry-run.mjs"
//
// (the emulator needs Java 21 or newer). It reads FIRESTORE_EMULATOR_HOST, refuses
// to run without it, and refuses any host that is not loopback. It never talks to
// a real project. Scratch files go to private/dry-run/ (gitignored); they hold
// fictional cleartext only and are not committed.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ulid } from "ulid";
import { REPO } from "./lib.mjs";

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
if (!HOST || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(HOST)) {
  console.error("refusing to run: FIRESTORE_EMULATOR_HOST must be a loopback emulator. Use `firebase emulators:exec` (see the header).");
  process.exit(64);
}
const PROJECT = process.env.GCLOUD_PROJECT || "demo-ledger-dryrun";
if (!PROJECT.startsWith("demo-")) {
  console.error(`refusing to run: project ${PROJECT} is not a demo- project`);
  process.exit(64);
}
process.env.GCLOUD_PROJECT = PROJECT;

const SCRATCH = join(REPO, "private", "dry-run");
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(SCRATCH, { recursive: true });
const FIX = join(REPO, "packages/schema/src/__fixtures__/ledger");
const POLICY = join(FIX, "test-policy.json");
const fixture = (n) => JSON.parse(readFileSync(join(FIX, "ok", `${n}.json`), "utf8"));
const MINT = join(REPO, "scripts/ledger/mint.mjs");
const WITHDRAW = join(REPO, "scripts/ledger/withdraw.mjs");
const EXPORT = join(REPO, "scripts/ledger/export.mjs");
const VERIFY = join(REPO, "packages/verify/dist/cli.js");
const FIRESTORE_BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;

let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${extra && !ok ? `  [${extra}]` : ""}`);
  if (!ok) failures++;
};
const step = (t) => console.log(`\n=== ${t}`);

function exec(file, args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, cwd: REPO });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}
const show = (r, max = 14) => {
  const lines = r.out.trimEnd().split("\n");
  console.log(lines.slice(0, max).map((l) => "    | " + l).join("\n") + (lines.length > max ? `\n    | ... (${lines.length - max} more lines)` : ""));
};
const T = ["--emulator", HOST];
const tool = (file, args, o = {}) => exec(file, args, o.env);
const verify = (args) => exec(VERIFY, args, { FIRESTORE_BASE });

// ---------- admin handle, to count and to tamper (the tools themselves never do)
const { initializeApp } = await import("firebase-admin/app");
const { getFirestore } = await import("firebase-admin/firestore");
initializeApp({ projectId: PROJECT });
const db = getFirestore();
const count = async (c) => (await db.collection(c).get()).size;
await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });

// ---------- drafts (fictional)
const ID = { ch: `ch_${ulid()}`, mdl: `sj_${ulid()}`, lab: `sj_${ulid()}`, dep: `sj_${ulid()}`, hk: `hk_${ulid()}`, cl: `cl_${ulid()}` };
const ENV = ["schema", "id", "kind", "recordedAt", "seq", "prevHash"];
function draftFromFixture(name, overrides = {}) {
  const f = fixture(name);
  const body = { ...f.record };
  for (const k of ENV) delete body[k];
  const reveals = f.reveals.map((r) => { delete body[r.fieldPath.slice(1)]; return { fieldPath: r.fieldPath, value: r.value }; });
  return { kind: f.kind, body: { ...body, ...overrides }, reveals, own: f.request.own, confirmNotPerson: f.request.confirmNotPerson };
}
const subj = (id, name, subjectKind) => ({ kind: "subject", id, body: { name, isNaturalPerson: false, subjectKind }, confirmNotVictim: true });
const drafts = {
  charter: { ...draftFromFixture("charter"), id: ID.ch },
  mdl: subj(ID.mdl, "Fictional Model One", "model"),
  lab: subj(ID.lab, "Fictional Lab", "evaluator"),
  dep: subj(ID.dep, "Fictional Deployer Inc", "vendor"),
  hack: { ...draftFromFixture("hack"), id: ID.hk },
};
const claimFx = fixture("claim-agent");
drafts.claim = {
  ...draftFromFixture("claim-agent", {
    objectId: ID.hk, subjectIds: [ID.mdl], claimantId: ID.lab,
    agentAction: { ...claimFx.record.agentAction, deployerId: ID.dep, evaluatorId: ID.lab },
  }),
  id: ID.cl,
};
for (const [k, d] of Object.entries(drafts)) writeFileSync(join(SCRATCH, `draft-${k}.json`), JSON.stringify(d, null, 2));
const df = (k) => join(SCRATCH, `draft-${k}.json`);
const mintArgs = (k, now, extra = []) => ["--draft", df(k), "--policy", POLICY, "--now", now, ...extra];
const PRIV = ["--private-dir", join(SCRATCH, "private")];

// ============================================================ 1. guards
step("1. Guards: nothing is written without --write and a target; production is refused");
let r = await tool(MINT, mintArgs("charter", "2026-12-01T10:00:00.000Z", ["--write"]));
check("--write without a target exits 64", r.code === 64, r.out);
r = await exec(MINT, mintArgs("charter", "2026-12-01T10:00:00.000Z", ["--write", "--project", "agent-civilizations"]), { FIRESTORE_EMULATOR_HOST: "" });
check("--write to production exits 64 and names the flag", r.code === 64 && /production/.test(r.out) && /i-am-the-owner/.test(r.out), r.out);
r = await tool(MINT, mintArgs("charter", "2026-12-01T10:00:00.000Z", ["--write", "--project", "agent-civilizations"]));
check("--write to production is refused even with the emulator variable set", r.code === 64, r.out);
show(r, 3);
r = await tool(MINT, ["--draft", df("charter"), "--write", "--project", "my-staging", "--emulator", HOST]);
check("two targets exit 64", r.code === 64, r.out);
r = await tool(MINT, ["--draft", df("charter"), "--bogus"]);
check("unknown flag exits 64", r.code === 64);
r = await tool(MINT, ["--draft", df("charter"), "--write", "--emulator", "example.com:8080"]);
check("a non-loopback --emulator exits 64", r.code === 64);
r = await tool(MINT, ["--draft", df("charter"), "--write", "--project", "my-staging"], {});
check("--project with FIRESTORE_EMULATOR_HOST set is refused (no silent redirect)", r.code === 64 && /FIRESTORE_EMULATOR_HOST/.test(r.out), r.out);
r = await tool(MINT, mintArgs("charter", "2026-12-01T10:00:00.000Z", [...T]));
check("a dry run against the empty emulator succeeds", r.code === 0 && /DRY RUN/.test(r.out) && /NOTHING WRITTEN/.test(r.out), r.out);
show(r, 8);
check("a dry run wrote nothing", (await count("ledger")) === 0 && (await count("ledgerHead")) === 0);

// ============================================================ 2. mint
step("2. Mint: genesis charter, then 5 records across 3 kinds (2 concurrent)");
const D1 = "2026-12-01", D2 = "2026-12-02";
r = await tool(MINT, mintArgs("mdl", `${D1}T10:00:00.000Z`, [...T, "--write"]));
check("a first record that is not the charter is refused (genesis)", r.code === 1 && /genesis/.test(r.out), r.out);
r = await tool(MINT, mintArgs("charter", `${D1}T10:00:00.000Z`, [...T, "--write", ...PRIV]));
check("genesis charter minted at seq 0", r.code === 0 && /MINTED\s+charter .* seq 0/.test(r.out), r.out);
show(r, 3);
// two at once, same fake instant: they must serialise on ledgerHead/main
const [a, b] = await Promise.all([
  tool(MINT, mintArgs("mdl", `${D1}T10:05:00.000Z`, [...T, "--write", ...PRIV])),
  tool(MINT, mintArgs("lab", `${D1}T10:05:00.000Z`, [...T, "--write", ...PRIV])),
]);
check("two concurrent mints both succeed", a.code === 0 && b.code === 0, a.out + b.out);
const seqs = [a, b].map((x) => Number(/seq (\d+)/.exec(x.out)?.[1])).sort();
check("concurrent mints got seq 1 and 2 (serialised, no gap, no duplicate)", seqs[0] === 1 && seqs[1] === 2, JSON.stringify(seqs));
r = await tool(MINT, mintArgs("dep", `${D2}T09:00:00.000Z`, [...T, "--write", ...PRIV]));
check("subject (3rd) minted on day 2", r.code === 0 && /seq 3/.test(r.out), r.out);
r = await tool(MINT, mintArgs("hack", `${D2}T10:00:00.000Z`, [...T, "--write", ...PRIV]));
check("hack minted with 4 reveals", r.code === 0 && /seq 4/.test(r.out) && (r.out.match(/reveal ledgerReveals/g) ?? []).length === 4, r.out);
show(r, 6);
check("the hack's cleartext is in no public record line", !/Example Corp/.test(r.out.split("reveal ledgerReveals")[0]));
r = await tool(MINT, mintArgs("claim", `${D2}T11:00:00.000Z`, [...T, "--write", ...PRIV]));
check("claim minted (references hack and subjects)", r.code === 0 && /seq 5/.test(r.out), r.out);
check("ledger holds 6 records (charter + 5), kinds subject/hack/claim", (await count("ledger")) === 6);
check("ledgerReveals holds 6 docs (4 hack + 2 claim)", (await count("ledgerReveals")) === 6);
check("local reveal copies were saved (6 files)", readdirSync(join(SCRATCH, "private/ledger-reveals")).length === 6);
check("roots and events were never touched", (await count("roots")) === 0 && (await count("events")) === 0);

// ============================================================ 3. seal + OTS stub
step("3. Seal the finished days, stamp (network stubbed)");
const backend = await import(pathToFileURL(join(REPO, "functions/lib-modules/ledger.js")).href);
const ots = await import(pathToFileURL(join(REPO, "functions/lib-modules/opentimestamps.js")).href);
const sealNow = () => new Date(`2026-12-03T10:00:00.000Z`);
const sealed = await backend.sealLedgerPending({ db, now: sealNow });
check("sealLedgerPending sealed 2026-12-01 and 2026-12-02, oldest first", JSON.stringify(sealed) === JSON.stringify([D1, D2]), JSON.stringify(sealed));
let stubCalls = 0;
const stamp = async () => { stubCalls++; return new Uint8Array([0xde, 0xad, 0xbe, 0xef]); };
for (const d of sealed) await ots.anchorDailyRoot(d, "ledgerCheckpoints", "headHash", { db, stamp });
check("an OTS stamp (stub) is attached to each checkpoint, no network", stubCalls === 2 && (await db.collection("ledgerCheckpoints").doc(D1).get()).data().otsProof === "3q2+7w==");
check("today (2026-12-03) cannot be sealed", await backend.sealLedgerDay("2026-12-03", { db, now: sealNow }).then(() => false, () => true));

// ============================================================ 4. verifier
step("4. The real verifier CLI against the emulator (public REST, so the rules are exercised)");
r = await verify(["--ledger"]);
check("--ledger (Firestore REST) verifies, exit 0", r.code === 0 && /VERIFIED/.test(r.out), r.out);
show(r, 4);
r = await verify(["--ledger", "--checkpoint", D1]);
check("--ledger --checkpoint 2026-12-01 exit 0", r.code === 0, r.out);
r = await verify(["--ledger", "--checkpoint", D2]);
check("--ledger --checkpoint 2026-12-02 exit 0", r.code === 0, r.out);
r = await verify(["--ledger", "--record", ID.hk]);
check("--ledger --record <hack> exit 0 (proof up to its checkpoint)", r.code === 0, r.out);
show(r, 4);
r = await verify(["--ledger", "--claim", ID.cl]);
check("--claim alias exit 0", r.code === 0, r.out);
r = await tool(EXPORT, ["--out", join(SCRATCH, "export1"), ...T]);
check("export (read only) wrote ledger.json and reveals.json", r.code === 0, r.out);
const E1 = join(SCRATCH, "export1");
r = await verify(["--ledger", join(E1, "ledger.json"), "--reveals", join(E1, "reveals.json")]);
check("--reveals: every commitment is revealed-ok, exit 0", r.code === 0 && /6 revealed-ok · 0 withdrawn · 0 unrevealed · 0 MISMATCH/.test(r.out), r.out);
show(r, 8);
r = await tool(WITHDRAW, ["--record", ID.hk, "--fields", "/victimC", "--basis", "privacy", "--ledger-file", join(E1, "ledger.json"), "--policy", POLICY, "--now", "2026-12-03T10:30:00.000Z"]);
check("a withdrawal dry run works offline from a saved bundle", r.code === 0 && /NOTHING WRITTEN/.test(r.out) && /mintable/.test(r.out), r.out);

// ============================================================ 5. withdrawal
step("5. Withdrawal: emergency path, then the full path");
const reveal = async (c) => (await db.collection("ledgerReveals").doc(c.slice(3)).get()).exists;
const hackRec = (await db.collection("ledger").doc(ID.hk).get()).data();
const victimC = hackRec.victimC, titleC = hackRec.titleC;
r = await tool(WITHDRAW, ["--record", ID.hk, "--fields", "/victimC", "--basis", "legal", ...T, ...PRIV, "--now", "2026-12-03T10:30:00.000Z"]);
check("withdraw dry run deletes nothing", r.code === 0 && /NOTHING WRITTEN/.test(r.out) && (await reveal(victimC)), r.out);
show(r, 6);
r = await tool(WITHDRAW, ["--emergency", "--record", ID.hk, "--fields", "/victimC", "--write", ...T, ...PRIV]);
check("emergency path deletes the reveal and mints no record", r.code === 0 && !(await reveal(victimC)) && (await count("ledger")) === 6, r.out);
show(r, 4);
await tool(EXPORT, ["--out", join(SCRATCH, "export2"), ...T]);
const E2 = join(SCRATCH, "export2");
r = await verify(["--ledger", join(E2, "ledger.json"), "--reveals", join(E2, "reveals.json")]);
check("after the emergency delete the verifier reports unrevealed (warning), exit 0", r.code === 0 && /unrevealed/.test(r.out), r.out);
show(r, 10);
r = await tool(WITHDRAW, ["--record", ID.hk, "--fields", "/victimC,/titleC", "--basis", "legal", "--write", ...T, ...PRIV, "--now", "2026-12-03T10:30:00.000Z"]);
check("full withdraw deletes the reveals then mints the withdrawal record (seq 6)", r.code === 0 && /MINTED\s+withdrawal .* seq 6/.test(r.out) && !(await reveal(titleC)), r.out);
show(r, 6);
check("local reveal copies for the withdrawn fields were removed", !existsSync(join(SCRATCH, "private/ledger-reveals", `${victimC.slice(3)}.json`)));
await tool(EXPORT, ["--out", join(SCRATCH, "export3"), ...T]);
const E3 = join(SCRATCH, "export3");
r = await verify(["--ledger", join(E3, "ledger.json"), "--reveals", join(E3, "reveals.json")]);
check("a withdrawal reports 'withdrawn' (victimC, titleC), exit 0", r.code === 0 && /4 revealed-ok · 2 withdrawn · 0 unrevealed · 0 MISMATCH/.test(r.out), r.out);
show(r, 12);
const sealed3 = await backend.sealLedgerPending({ db, now: () => new Date("2026-12-04T10:00:00.000Z") });
check("2026-12-03 sealed the next day", JSON.stringify(sealed3) === JSON.stringify(["2026-12-03"]), JSON.stringify(sealed3));
r = await verify(["--ledger"]);
check("--ledger still verifies with the withdrawal sealed, exit 0", r.code === 0, r.out);
r = await verify(["--ledger", "--checkpoint", "2026-12-03"]);
check("--checkpoint 2026-12-03 exit 0", r.code === 0, r.out);

// ============================================================ 6. tamper and delete
step("6. Tamper, delete, reorder, forged checkpoint: all must exit 2");
await tool(EXPORT, ["--out", join(SCRATCH, "export4"), ...T]);
const base = JSON.parse(readFileSync(join(SCRATCH, "export4/ledger.json"), "utf8"));
const variant = (name, mutate) => {
  const b = structuredClone(base);
  mutate(b);
  const p = join(SCRATCH, `tamper-${name}.json`);
  writeFileSync(p, JSON.stringify(b));
  return p;
};
const idx = (id) => base.records.findIndex((x) => x.id === id);
const cases = {
  "edit a field of the hack": (b) => { b.records[idx(ID.hk)].hackType = "theft"; },
  "edit a subject name": (b) => { b.records[idx(ID.mdl)].name = "Altered"; },
  "delete a middle record": (b) => { b.records.splice(idx(ID.dep), 1); },
  "delete the last record": (b) => { b.records.pop(); },
  "reorder two records (swap their seq)": (b) => { const i = idx(ID.mdl), j = idx(ID.lab); const t = b.records[i].seq; b.records[i].seq = b.records[j].seq; b.records[j].seq = t; },
  "wrong prevHash": (b) => { b.records[3].prevHash = "0".repeat(64); },
  "forged checkpoint head": (b) => { b.checkpoints[0].headHash = "f".repeat(64); },
  "forged head record": (b) => { b.head.headHash = "e".repeat(64); },
};
for (const [name, fn] of Object.entries(cases)) {
  const r2 = await verify(["--ledger", variant(name.replace(/\W+/g, "-"), fn)]);
  check(`${name} -> exit 2`, r2.code === 2, `exit ${r2.code}: ${r2.out.slice(0, 200)}`);
}
{
  const p = variant("record-focus", (b) => { b.records[idx(ID.hk)].sector = "energy"; });
  const r2 = await verify(["--ledger", p, "--record", ID.hk]);
  check("tampered record checked with --record -> exit 2", r2.code === 2, `exit ${r2.code}`);
  const r3 = await verify(["--ledger", p, "--checkpoint", D2]);
  check("tampered record checked with --checkpoint -> exit 2", r3.code === 2, `exit ${r3.code}`);
}
{
  const bad = JSON.parse(readFileSync(join(E3, "reveals.json"), "utf8"));
  bad[0].value = typeof bad[0].value === "string" ? bad[0].value + "x" : { ...bad[0].value, name: "Altered" };
  const p = join(SCRATCH, "reveals-tampered.json");
  writeFileSync(p, JSON.stringify(bad));
  const r2 = await verify(["--ledger", join(E3, "ledger.json"), "--reveals", p]);
  check("a reveal that does not match its commitment -> MISMATCH, exit 2", r2.code === 2 && /MISMATCH/.test(r2.out), r2.out);
}
{ // live: tamper in the emulator itself (the Admin SDK ignores the rules; the tools never do this)
  const ref = db.collection("ledger").doc(ID.lab);
  const orig = (await ref.get()).data();
  await ref.update({ name: "Altered live" });
  const r2 = await verify(["--ledger"]);
  check("live tamper in Firestore -> verifier over REST exits 2", r2.code === 2, `exit ${r2.code}`);
  await ref.set(orig);
  const r3 = await verify(["--ledger"]);
  check("restoring the document makes it verify again", r3.code === 0, r3.out);
}
r = await verify(["--ledger", join(SCRATCH, "export4/ledger.json"), "--record", "hk_01ZZZZZZZZZZZZZZZZZZZZZZZZ"]);
check("an unknown record exits 1 (not 0, not 2)", r.code === 1, `exit ${r.code}`);

// ============================================================ 7. replay after restore
step("7. Replay after a restore: withdrawn reveals must not come back");
// Simulate a restore that re-imported reveals from a stale copy: put the withdrawn docs back.
const stale = JSON.parse(readFileSync(join(E1, "reveals.json"), "utf8"));
for (const d of stale) await db.collection("ledgerReveals").doc(d.c.slice(3)).set(d);
check("setup: the stale import brought the withdrawn reveals back", (await reveal(victimC)) && (await reveal(titleC)));
const rv = join(SCRATCH, "export5"); 
r = await tool(WITHDRAW, ["--replay", ...T, ...PRIV]);
check("replay dry run lists the two deletions and changes nothing", r.code === 0 && /WOULD DELETE/.test(r.out) && (await reveal(victimC)), r.out);
show(r, 6);
r = await tool(WITHDRAW, ["--replay", "--write", ...T, ...PRIV]);
check("replay --write deletes every withdrawn reveal", r.code === 0 && !(await reveal(victimC)) && !(await reveal(titleC)), r.out);
show(r, 6);
check("reveals that were not withdrawn are untouched (4 left)", (await count("ledgerReveals")) === 4);
r = await tool(WITHDRAW, ["--replay", "--write", ...T, ...PRIV]);
check("replay is idempotent", r.code === 0 && /deleted 0/.test(r.out), r.out);
// restore-from a local copy folder that still holds a withdrawn one
const copies = join(SCRATCH, "restore-copies");
mkdirSync(copies, { recursive: true });
for (const d of stale) writeFileSync(join(copies, `${d.c.slice(3)}.json`), JSON.stringify(d));
await db.collection("ledgerReveals").get().then((s) => Promise.all(s.docs.map((x) => x.ref.delete())));
r = await tool(WITHDRAW, ["--replay", "--restore-from", copies, "--write", ...T, ...PRIV]);
check("--restore-from re-imports the 4 live reveals and refuses the 2 withdrawn", r.code === 0 && (await count("ledgerReveals")) === 4 && !(await reveal(victimC)) && /not restored/.test(r.out), r.out);
show(r, 8);
await tool(EXPORT, ["--out", rv, ...T]);
r = await verify(["--ledger", join(rv, "ledger.json"), "--reveals", join(rv, "reveals.json")]);
check("final: ledger + reveals verify, withdrawn fields stay withdrawn, exit 0", r.code === 0 && /withdrawn/.test(r.out), r.out);
r = await verify(["--ledger"]);
check("final: --ledger over REST exit 0", r.code === 0, r.out);

console.log(`\n${failures === 0 ? "DRY RUN PASSED" : `DRY RUN FAILED (${failures} check(s))`}`);
process.exit(failures === 0 ? 0 : 1);
