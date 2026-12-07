#!/usr/bin/env node
// What firestore.rules really allows an anonymous browser to do, asked of the emulator
// (which loads the rules file named in firebase.json). The dry run uses the Admin SDK,
// which bypasses rules, so nothing else tests the rules file.
//
//   npx firebase emulators:exec --only firestore --project demo-ledger-rules "node scripts/ledger/rules-check.mjs"
//
// Refuses anything but a loopback emulator. Exit 0 all as expected, 1 not, 64 usage.

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = process.env.GCLOUD_PROJECT || "demo-ledger-rules";
if (!HOST || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(HOST) || !PROJECT.startsWith("demo-")) {
  console.error("refusing to run: needs a loopback emulator and a demo- project (use firebase emulators:exec)");
  process.exit(64);
}
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const fields = { fields: { x: { stringValue: "1" } } };
const send = async (method, path, body) =>
  (await fetch(`${BASE}/${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).status;

let bad = 0;
const expect = async (label, want, p) => {
  const got = await p;
  const ok = Array.isArray(want) ? want.includes(got) : got === want;
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${label}  (HTTP ${got}, want ${want})`);
  if (!ok) bad++;
};

// the new, public-readable collections
await expect("anyone can LIST ledger", 200, send("GET", "ledger?pageSize=1"));
await expect("anyone can LIST ledgerCheckpoints", 200, send("GET", "ledgerCheckpoints?pageSize=1"));
await expect("anyone can GET ledgerHead/main (404 = allowed, absent)", 404, send("GET", "ledgerHead/main"));
await expect("anyone can GET one reveal by id (404 = allowed, absent)", 404, send("GET", "ledgerReveals/" + "a".repeat(64)));
await expect("NO ONE can LIST ledgerReveals (a list is a scrape of every cleartext value)", 403, send("GET", "ledgerReveals?pageSize=1"));
// no anonymous write anywhere new
for (const c of ["ledger/x", "ledgerHead/main", "ledgerCheckpoints/2026-01-01", "ledgerReveals/x"]) {
  await expect(`anonymous write to ${c} is refused`, 403, send("PATCH", c, fields));
  await expect(`anonymous delete of ${c} is refused`, 403, send("DELETE", c));
}
// what was private stays private, what was public stays public
await expect("backups/last stays private", 403, send("GET", "backups/last"));
await expect("an unlisted collection stays private", 403, send("GET", "ledgerDrafts?pageSize=1"));
await expect("events stay publicly listable", 200, send("GET", "events?pageSize=1"));
await expect("anonymous write to events is refused", 403, send("PATCH", "events/x", fields));
await expect("anonymous write to roots is refused", 403, send("PATCH", "roots/2026-01-01", fields));
console.log(bad ? `\nRULES WRONG (${bad})` : "\nRULES AS INTENDED");
process.exit(bad ? 1 : 0);
