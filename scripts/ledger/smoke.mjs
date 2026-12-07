#!/usr/bin/env node
// Read-only smoke test of the public ledger surface. Run it after the empty-ledger deploy, after the
// charter, and after every release. It makes GET requests, and POSTs only Firestore's read-only runQuery.
//
//   node scripts/ledger/smoke.mjs                              production Firestore REST + https://agentcivilizations.org
//   node scripts/ledger/smoke.mjs --nonempty                   also require a head, a record and a checkpoint
//   node scripts/ledger/smoke.mjs --base http://127.0.0.1:8080/v1/projects/demo-x/databases/(default)/documents   an emulator
//        [--site <https url or "none">] [--no-verify]
//
// It checks, in order:
//   1. the exact runQuery bodies the web client sends (apps/web/lib/ledger-client.ts), and the two
//      composite-index queries the API's ?kind= routes need;
//   2. a GET of one reveal by id (404 absent is allowed, 403 is not) and a LIST of ledgerReveals, which MUST be 403;
//   3. every /api/ledger/** route through hosting (with --site);
//   4. the real verifier, `--ledger`, against the same base.
// It FAILS on any status other than the one expected, and on any 'requires an index' error text: the
// emulator does not enforce composite indexes, so this is the check that catches a missing one.
// It refuses a base that is neither production Firestore nor a loopback emulator.
// Exit 0 all as expected, 1 not, 64 usage.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO, UsageError, parseArgs, run } from "./lib.mjs";

const PROD_BASE = "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents";
const PROD_SITE = "https://agentcivilizations.org";
const OK_BASE = /^(https:\/\/firestore\.googleapis\.com\/|http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}\/)v1\/projects\/[a-z0-9-]+\/databases\/\(default\)\/documents$/;
const PAGE = 300;

let bad = 0;
const check = (ok, msg, extra = "") => {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}${!ok && extra ? `\n          ${String(extra).slice(0, 400)}` : ""}`);
  if (!ok) bad++;
};
/** An error response that talks about an index: the query needs a composite index that is not (yet) built. */
const idx = (r) => r.status >= 400 && /index/i.test(r.text);

async function fetchText(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: await res.text() };
}
const runQuery = async (base, structuredQuery) => {
  const r = await fetchText(`${base}:runQuery`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ structuredQuery }) });
  let rows = [];
  try {
    rows = JSON.parse(r.text);
  } catch {
    /* reported by the caller through the status */
  }
  return { ...r, docs: Array.isArray(rows) ? rows.filter((x) => x.document) : [] };
};
const cursorQuery = (collectionId, field, after) => ({
  from: [{ collectionId }],
  where: { fieldFilter: { field: { fieldPath: field }, op: "GREATER_THAN", value: typeof after === "number" ? { integerValue: String(after) } : { stringValue: after } } },
  orderBy: [{ field: { fieldPath: field }, direction: "ASCENDING" }],
  limit: PAGE,
});
const kindQuery = (field, direction) => ({
  from: [{ collectionId: "ledger" }],
  where: { fieldFilter: { field: { fieldPath: "kind" }, op: "EQUAL", value: { stringValue: "hack" } } },
  orderBy: [{ field: { fieldPath: field }, direction }],
  limit: 1,
});

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ["base", "site"], booleans: ["nonempty", "no-verify"] });
  const base = args.base ?? PROD_BASE;
  if (!OK_BASE.test(base)) throw new UsageError("--base must be production Firestore REST or a loopback emulator: https://firestore.googleapis.com/v1/projects/<id>/databases/(default)/documents or http://127.0.0.1:PORT/v1/...");
  const isProd = base === PROD_BASE;
  const site = args.site === "none" ? null : args.site ?? (isProd ? PROD_SITE : null);
  if (site && !/^https:\/\/[a-z0-9.-]+$/.test(site)) throw new UsageError("--site must be an https origin, or 'none'");
  console.log(`smoke: ${base}${site ? `  site ${site}` : ""}${isProd ? "  (PRODUCTION, read only)" : ""}`);

  console.log("\n1. the queries the web client sends");
  const recs = await runQuery(base, cursorQuery("ledger", "seq", -1));
  check(recs.status === 200 && !idx(recs), `runQuery ledger seq > -1 order seq (${recs.docs.length} record(s))`, `HTTP ${recs.status} ${recs.text}`);
  const cps = await runQuery(base, cursorQuery("ledgerCheckpoints", "id", ""));
  check(cps.status === 200 && !idx(cps), `runQuery ledgerCheckpoints id > '' order id (${cps.docs.length} checkpoint(s))`, `HTTP ${cps.status} ${cps.text}`);
  for (const [field, dir] of [["seq", "ASCENDING"], ["recordedAt", "DESCENDING"]]) {
    const q = await runQuery(base, kindQuery(field, dir));
    check(q.status === 200 && !idx(q), `composite index query: kind == hack order ${field} ${dir.toLowerCase()} (the API's ?kind= routes)`, `HTTP ${q.status} ${q.text}`);
  }
  const head = await fetchText(`${base}/ledgerHead/main`);
  check(args.nonempty ? head.status === 200 : head.status === 200 || head.status === 404, `GET ledgerHead/main -> ${head.status}${args.nonempty ? " (must exist)" : " (404 = empty ledger)"}`, head.text);
  if (args.nonempty) {
    check(recs.docs.length > 0, "the ledger holds at least one record");
    check(cps.docs.length > 0, "the ledger holds at least one checkpoint (a day has been sealed)");
  }

  console.log("\n2. reveals: GET by id allowed, LIST refused");
  const one = await fetchText(`${base}/ledgerReveals/${"0".repeat(64)}`);
  check(one.status === 404, `GET of one reveal by id: absent is 404, not 403 (got ${one.status})`, one.text);
  const list = await fetchText(`${base}/ledgerReveals?pageSize=1`);
  check(list.status === 403, `LIST ledgerReveals is 403 (got ${list.status}): a list is a scrape of every cleartext value`, list.text);
  const listQ = await runQuery(base, { from: [{ collectionId: "ledgerReveals" }], limit: 1 });
  check(listQ.status === 403 && listQ.docs.length === 0, `runQuery over ledgerReveals is refused (got ${listQ.status})`, listQ.text);

  if (site) {
    console.log("\n3. the hosting routes (/api/ledger/**)");
    const get = async (path, want) => {
      const r = await fetchText(`${site}${path}`);
      const ok = (Array.isArray(want) ? want.includes(r.status) : r.status === want) && !idx(r);
      check(ok, `GET ${path} -> ${r.status} (want ${want})`, r.text);
      return r;
    };
    await get("/api/ledger/head", args.nonempty ? 200 : [200, 404]);
    const rr = await get("/api/ledger/records?limit=1", 200);
    check(Array.isArray(safeJson(rr.text)?.records), "/api/ledger/records answers {records: [...]}");
    await get("/api/ledger/records?kind=hack&limit=1", 200);
    await get("/api/ledger/records?kind=hack&order=recent&limit=1", 200);
    await get("/api/ledger/records?order=recent&limit=1", 200);
    await get("/api/ledger/checkpoints?limit=1", 200);
    await get("/api/ledger/records?kind=nope", 400);
    await get("/api/ledger/nonsense", 404);
    const first = safeJson(rr.text)?.records?.[0];
    if (first) {
      await get(`/api/ledger/records/${first.id}`, 200);
      await get(`/api/ledger/proof/${first.id}`, [200, 404]);
    }
    const day = cps.docs[0]?.document?.name?.split("/").pop();
    if (day) await get(`/api/ledger/checkpoints/${day}`, 200);
  }

  if (!args["no-verify"]) {
    console.log("\n4. the real verifier, over the same base");
    const cli = join(REPO, "packages/verify/dist/cli.js");
    const v = spawnSync(process.execPath, [cli, "--ledger"], { encoding: "utf8", timeout: 120_000, env: { ...process.env, FIRESTORE_BASE: base } });
    check(v.status === 0, `verify --ledger exits 0 (got ${v.status})`, v.stdout + v.stderr);
  }

  console.log(bad ? `\nSMOKE FAILED (${bad})` : "\nSMOKE PASSED");
  return bad ? 1 : 0;
}
const safeJson = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
};
run(main);
