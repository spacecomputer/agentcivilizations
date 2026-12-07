// A withdrawal record is authoritative in the browser: if the chain says a
// field was withdrawn, the page shows the notice and never fetches or shows a
// reveal, even when a reveal document for it exists (a restore without
// --replay, a stale replica, a half-failed delete). Also: reveal reads are
// no-store and do not outlive a short TTL.
//
// Bundles the real components with esbuild and renders them with
// react-dom/server. Every value is fictional. (esbuild is hoisted from functions'
// devDependencies; it is not declared in apps/web so the lockfile is untouched.)
//   node --test apps/web/test/reveal-withdrawn.test.mjs        (or: npm test -w web)

import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(web, "node_modules", ".cache", "reveal-test", "bundle.mjs");
mkdirSync(dirname(outfile), { recursive: true });
await build({
  stdin: {
    contents: `
      import React from "react";
      import { renderToString } from "react-dom/server";
      import { RevealText } from "@/components/hacks/Reveal";
      import { resolveReveal } from "@/lib/ledger-client";
      import { computeCommitment } from "@agent-civilizations/verify";
      export { React, renderToString, RevealText, resolveReveal, computeCommitment };`,
    resolveDir: web,
    loader: "js",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  alias: { "@": web },
  external: ["react", "react-dom", "react-dom/server"],
  jsx: "automatic",
  logLevel: "error",
});
const { React, renderToString, RevealText, resolveReveal, computeCommitment } = await import(pathToFileURL(outfile).href);

const VALUE = "Quillfeather Holdings";
const SALT = "ab".repeat(32);
let n = 0;

/** A record whose /victimC commitment has a genuine, verifying reveal behind it. */
async function fixture(value = VALUE) {
  const id = `hk_TEST${n++}`;
  const fieldPath = "/victimC";
  const c = await computeCommitment(id, fieldPath, SALT, value);
  const rec = { id, kind: "hack", seq: 1, victimC: c };
  const s = (v) => ({ stringValue: v });
  const doc = { fields: { c: s(c), recordId: s(id), fieldPath: s(fieldPath), salt: s(SALT), value: s(value) } };
  return { id, fieldPath, rec, doc };
}

/** Replace fetch with a stub that serves `doc` and records how it was called. */
function stubFetch(doc) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, restore: () => (globalThis.fetch = real) };
}

test("a reveal that exists and verifies is shown when nothing withdraws it (control)", async () => {
  const f = await fixture();
  const net = stubFetch(f.doc);
  try {
    const s = await resolveReveal(f.rec, f.fieldPath, new Map());
    assert.equal(s.phase, "verified");
    assert.equal(s.value, VALUE);
    assert.equal(net.calls.length, 1);
    assert.equal(net.calls[0].init?.cache, "no-store", "the reveal read must not be served from an HTTP cache");
  } finally {
    net.restore();
  }
});

test("a withdrawal record wins over a reveal document that exists: gone, and no fetch", async () => {
  const f = await fixture();
  const net = stubFetch(f.doc);
  try {
    const withdrawals = new Map([[`${f.id}${f.fieldPath}`, { date: "2026-02-03", basis: "legal" }]]);
    assert.deepEqual(await resolveReveal(f.rec, f.fieldPath, withdrawals), { phase: "gone" });
    assert.equal(net.calls.length, 0, "a withdrawn field must not be fetched at all");
  } finally {
    net.restore();
  }
});

test("RevealText for a withdrawn field renders the notice, never the text or a verified tick, even though the reveal exists", async () => {
  const f = await fixture();
  const net = stubFetch(f.doc);
  try {
    const withdrawals = new Map([[`${f.id}${f.fieldPath}`, { date: "2026-02-03", basis: "legal" }]]);
    const html = renderToString(
      React.createElement(RevealText, {
        rec: f.rec,
        fieldPath: f.fieldPath,
        withdrawals,
        render: (v) => React.createElement("b", null, String(v)),
      }),
    );
    assert.match(html, /withdrawn from display on 2026-02-03 \(legal\)/);
    assert.ok(!html.includes(VALUE), "the withdrawn text must not be rendered");
    assert.ok(!/verified/.test(html), "no verified tick on a withdrawn field");
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

test("a settled reveal is not kept past the short TTL (an open tab must not keep showing withdrawn text)", async () => {
  const f = await fixture();
  const net = stubFetch(f.doc);
  const realNow = Date.now;
  try {
    const t0 = realNow();
    Date.now = () => t0;
    await resolveReveal(f.rec, f.fieldPath);
    await resolveReveal(f.rec, f.fieldPath);
    assert.equal(net.calls.length, 1, "within the TTL concurrent asks share one read");
    Date.now = () => t0 + 31_000;
    await resolveReveal(f.rec, f.fieldPath);
    assert.equal(net.calls.length, 2, "after the TTL the reveal is read again");
  } finally {
    Date.now = realNow;
    net.restore();
  }
});
