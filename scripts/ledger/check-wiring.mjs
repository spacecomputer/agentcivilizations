#!/usr/bin/env node
// The deploy wiring must say the same thing in four places, or a deploy half-fails:
//   functions/src/ledger.ts        LEDGER_ENABLED        -> which functions exist
//   firebase.json                  hosting rewrites      -> which functions hosting points at
//   apps/web/config/launch.js      hacksPublic           -> which pages exist
//   functions/lib/index.js         (built)               -> what a deploy would really create
// A rewrite to a function that does not exist fails the hosting deploy (the nightly
// refresh would go red); a function with no rewrite is a dead route. This loads the
// BUILT bundle the way firebase-tools does and checks all four against each other.
//
// Run after `npm run build -w functions`. No network, no credentials, no Firestore.
//   --root <dir>   read ledger.ts, firebase.json and launch.js from another tree (a copy with a
//                  switch flipped by hand), to prove each half-flipped state fails. The built
//                  functions are always the ones in this repo.
// Exit 0 consistent, 1 not.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REPO } from "./lib.mjs";

const ri = process.argv.indexOf("--root");
const ROOT = ri > 0 && process.argv[ri + 1] ? process.argv[ri + 1] : REPO;
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const LEDGER_FNS = ["ledgerApi", "nightlyLedgerSeal", "upgradeLedgerOts", "sealLedgerDayManual"];
// Public (unauthenticated) functions, all read-only. Anything else public is a mistake.
const PUBLIC_OK = new Set(["otsProof", "feed", "sitemap", "corrections", "figures", "health", "snapshot", "ledgerApi"]);

const m = read("functions/src/ledger.ts").match(/export const LEDGER_ENABLED = (true|false) as boolean;/);
if (!m) throw new Error("cannot find LEDGER_ENABLED in functions/src/ledger.ts (its declaration changed: update this check)");
const ledgerOn = m[1] === "true";
const { resolveHacksPublic, resolveHacksListed } = createRequire(import.meta.url)(join(ROOT, "apps/web/config/launch.js"));
const hacksOn = resolveHacksPublic({}); // the file setting alone: never the shell
const listedOn = resolveHacksListed({}, hacksOn);

const fb = JSON.parse(read("firebase.json"));
const rewrites = fb.hosting.rewrites ?? [];
const headers = fb.hosting.headers ?? [];
const rewriteFns = rewrites.filter((r) => r.function).map((r) => r.function.functionId);

async function manifest() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const bin = join(REPO, "node_modules/firebase-functions/lib/bin/firebase-functions.js");
  const p = spawn(process.execPath, [bin, "."], {
    cwd: join(REPO, "functions"),
    env: { ...process.env, FUNCTIONS_CONTROL_API: "true", PORT: String(port), GCLOUD_PROJECT: "agent-civilizations" },
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/__/functions.yaml`);
        if (res.ok) return JSON.parse(await res.text()).endpoints;
      } catch {
        /* not up yet */
      }
    }
    throw new Error("the functions loader did not answer in 15 s (is functions/lib built?)");
  } finally {
    p.kill();
  }
}

const endpoints = await manifest();
const names = Object.keys(endpoints);
let bad = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${msg}`);
  if (!ok) bad++;
};

console.log(`LEDGER_ENABLED=${ledgerOn}  hacksPublic=${hacksOn}  hacksListed=${listedOn}  deployable functions=${names.length}`);
for (const f of rewriteFns) check(names.includes(f), `hosting rewrite target "${f}" exists as a deployed function`);
check(
  LEDGER_FNS.every((f) => names.includes(f) === ledgerOn),
  ledgerOn ? "all four ledger functions are deployable" : "no ledger function is deployable",
);
const apiRw = rewrites.find((r) => r.source === "/api/ledger/**");
check(
  ledgerOn ? apiRw?.function?.functionId === "ledgerApi" && apiRw.function.region === "us-central1" : !apiRw,
  ledgerOn ? "/api/ledger/** rewrites to ledgerApi (us-central1)" : "no /api/ledger/** rewrite while the backend is off",
);
const hacksRw = rewrites.find((r) => r.source === "/hacks/**");
check(
  hacksOn ? hacksRw?.destination === "/hacks/_.html" : !hacksRw,
  hacksOn ? "/hacks/** rewrites to the /hacks/_.html shell" : "no /hacks/** rewrite while the pages are off",
);
check(!hacksOn || ledgerOn, "the pages are not on unless the backend is");
check(!listedOn || hacksOn, "the pages are not listed unless they are public");
for (const s of ["/hacks", "/hacks/**"]) {
  const h = headers.find((x) => x.source === s);
  const robots = h?.headers.find((x) => x.key === "X-Robots-Tag")?.value ?? "";
  check(["noindex", "nofollow", "noarchive", "nosnippet", "noimageindex"].every((d) => robots.includes(d)), `${s} carries X-Robots-Tag noindex, nofollow, noarchive, nosnippet, noimageindex`);
}
const pub = names.filter((n) => endpoints[n].httpsTrigger?.invoker?.includes("public"));
check(pub.every((n) => PUBLIC_OK.has(n)), `public functions are only the known read-only set (${pub.sort().join(", ")})`);
check(!names.includes("sealLedgerDayManual") || endpoints.sealLedgerDayManual.httpsTrigger.invoker.includes("private"), "sealLedgerDayManual is private");
const seal = endpoints.nightlyLedgerSeal?.scheduleTrigger?.schedule;
check(!ledgerOn || seal === "25 0 * * *", "nightlyLedgerSeal runs at 00:25 UTC (after nightlyRoot 00:15, after the mint window)");
console.log(bad ? `\nWIRING INCONSISTENT (${bad})` : "\nWIRING CONSISTENT");
process.exit(bad ? 1 : 0);
