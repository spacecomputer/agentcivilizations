// Tests for the hack-ledger guards in scripts/check-out.mjs and
// scripts/leak-scan.mjs. Offline: AC_SKIP_LIVE=1 and a throwaway out/ folder.
// Every value below is fictional.
//
//   node --test scripts/check-leaks.test.mjs        (or: npm test -w web)

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectStrings, findHacksAssets, findHacksTraces, scanForValues, spellings } from "./leak-scan.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "check-leaks-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A throwaway out/ with the entry and file pages the existing floor needs. */
function makeOut(files = {}) {
  const dir = join(tmp, `out${n++}`);
  for (const [rel, text] of Object.entries({
    "event/a.html": "<p>entry</p>",
    "civilization/a.html": "<p>file</p>",
    "index.html": "<p>home</p>",
    ...files,
  })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
function revealsFile(values) {
  const f = join(tmp, `reveals${n++}.json`);
  writeFileSync(f, JSON.stringify({ reveals: values.map((value) => ({ value })) }));
  return f;
}
function run(out, env = {}, args = []) {
  return spawnSync(process.execPath, [join(root, "scripts/check-out.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AC_OUT_DIR: out, AC_SKIP_LIVE: "1", AC_HACKS_PUBLIC: "0", AC_HACKS_FIXTURE: "", ...env },
  });
}

const VALUE = "Quillfeather Holdings";

test("collectStrings takes every string leaf, skips keys, numbers and short strings", () => {
  const got = collectStrings({ name: VALUE, nested: [{ url: "https://gov.example.com/x" }, "ab", 12345], n: 99999 });
  assert.deepEqual([...got].sort(), [VALUE, "https://gov.example.com/x"].sort());
});

test("scanForValues finds raw, HTML-escaped, JSON-escaped and unicode-escaped spellings", () => {
  const tricky = `Café & "Sons" <Ltd>`;
  const out = makeOut({
    "a.html": `<h1>${VALUE}</h1>`,
    "b.html": `<h1>${spellings(tricky)[2]}</h1>`, // HTML-escaped
    "_next/static/c.js": `var x=${JSON.stringify(tricky)};`, // JSON-escaped quotes
    "_next/static/d.js": `var y="${spellings(tricky)[4]}";`, // é
    "clean.html": "<p>nothing here</p>",
  });
  const hits = scanForValues(out, new Set([VALUE, tricky]));
  const files = hits.map((h) => h.file).sort();
  assert.deepEqual(files, ["_next/static/c.js", "_next/static/d.js", "a.html", "b.html"]);
});

test("scanForValues searches binary files too (for longer needles), and ignores absent values", () => {
  // Earlier versions skipped binaries; a name drawn into an image is invisible either way, but a name
  // stored as text inside one (metadata, an SVG-in-PNG) is found.
  const out = makeOut({ "pic.png": VALUE, "ok.html": "<p>fine</p>" });
  assert.deepEqual(scanForValues(out, new Set([VALUE])).map((h) => h.file), ["pic.png"]);
  assert.deepEqual(scanForValues(makeOut({ "pic.png": "nothing here", "ok.html": "<p>fine</p>" }), new Set([VALUE])), []);
});

test("scanForValues: 3-letter names, case, entity forms, host and domain of a URL, whitespace, NFC", () => {
  const hit = (value, text, file = "a.html") => scanForValues(makeOut({ [file]: text }), collectStrings(value)).length === 1;
  assert.ok(hit("SAP", "<h1>SAP</h1>"));
  assert.ok(hit("Example Corp", "<h1>EXAMPLE CORP</h1>"));
  for (const amp of ["&amp;", "&#38;", "&#x26;", "\\u0026", "&"]) assert.ok(hit("Fictional & Sons", `<p>Fictional ${amp} Sons</p>`), amp);
  for (const [raw, forms] of [["<", ["&lt;", "\\u003c", "&#60;"]], [">", ["&gt;", "\\u003e", "&#62;"]]]) {
    for (const f of forms) assert.ok(hit(`Quill ${raw} Feather`, `x Quill ${f} Feather y`, "p.txt"), f);
  }
  assert.ok(hit("https://www.victim.example/news/story?id=7", "<a>www.victim.example</a>"));
  assert.ok(hit("https://news.victim.example/story", "<a>victim.example</a>"));
  assert.ok(hit("Quill   Feather\tLtd", "<p>quill feather ltd</p>"), "whitespace and case folded");
  assert.ok(hit("Cafe\u0301 Noir", "<p>Caf\u00e9 Noir</p>"), "NFC");
  assert.ok(hit("Quill Feather", "<p>Quill<!-- --> Feather</p>"), "React's text joints");
  assert.ok(!hit("Quill Feather", "<p>Quill Plume</p>"));
});

test("findHacksAssets flags images, icons, fonts and SVGs under hacks*", () => {
  assert.deepEqual(findHacksAssets(makeOut({ "about.html": "x", "og.png": "x", "_next/static/f.woff2": "x" })), []);
  for (const f of ["hacks/og.png", "hacks/_/icon.ico", "hacks/x.woff2", "hacks/m.svg", "hacksfoo/a.png"]) {
    assert.equal(findHacksAssets(makeOut({ [f]: "x" }))[0]?.file, f, f);
  }
});

test("findHacksTraces flags hacks files, folders and route strings", () => {
  assert.deepEqual(findHacksTraces(makeOut()), []);
  assert.equal(findHacksTraces(makeOut({ "hacks.html": "x" }))[0].file, "hacks.html");
  assert.equal(findHacksTraces(makeOut({ "hacks/_.html": "x" }))[0].file, "hacks/_.html");
  assert.equal(findHacksTraces(makeOut({ "about.html": `<a href="/hacks">ledger</a>` }))[0].file, "about.html");
  // a path that merely starts with the letters is not the route
  assert.deepEqual(findHacksTraces(makeOut({ "about.html": "see /hackstoday" })), []);
  assert.deepEqual(findHacksTraces(makeOut({ "about.html": "hacks are bad" })), []);
});

test("check-out passes a clean build", () => {
  const r = run(makeOut(), { AC_REVEALS_FILE: revealsFile([VALUE]) });
  assert.equal(r.status, 0, r.stderr);
});

test("check-out FAILS when a revealed value is in the output, and does not print it whole", () => {
  const r = run(makeOut({ "event/a.html": `<p>${VALUE}</p>` }), { AC_REVEALS_FILE: revealsFile([VALUE]) });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /revealed value/);
  assert.ok(!r.stderr.includes(VALUE), "the value must not be echoed into the log");
});

test("check-out FAILS when a value is in a JS chunk", () => {
  const r = run(makeOut({ "_next/static/chunks/p.js": `const t="${VALUE}"` }), { AC_REVEALS_FILE: revealsFile([VALUE]) });
  assert.equal(r.status, 1);
});

test("check-out FAILS on the preview fixture's values, so the fixture cannot ship", () => {
  const r = run(makeOut({ "index.html": "<p>Fictional Motors</p>" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /revealed value/);
});

test("check-out lets the fixture's values through only for a local fixture build", () => {
  const r = run(makeOut({ "index.html": "<p>Fictional Motors</p>" }), { AC_HACKS_FIXTURE: "1" }, ["--allow-public-build"]);
  assert.equal(r.status, 0, r.stderr);
});

test("check-out FAILS when hacksPublic is false and the build has a hacks page", () => {
  for (const files of [{ "hacks.html": "x" }, { "hacks/_.html": "x" }, { "about.html": `<a href="/hacks">x</a>` }]) {
    const r = run(makeOut(files), { AC_REVEALS_FILE: revealsFile([VALUE]) });
    assert.equal(r.status, 1, JSON.stringify(files));
    assert.match(r.stderr, /hacksPublic is false/);
  }
});

test("check-out accepts hacks pages when hacksPublic is true, but not without a way to read the reveals", () => {
  const out = makeOut({ "hacks.html": "x", "hacks/_.html": "x" });
  const flag = ["--allow-public-build"];
  assert.equal(run(out, { AC_HACKS_PUBLIC: "1", AC_REVEALS_FILE: revealsFile([VALUE]) }, flag).status, 0);
  const blind = run(out, { AC_HACKS_PUBLIC: "1" }, flag);
  assert.equal(blind.status, 1);
  assert.match(blind.stderr, /could not be read/);
  // an export with nothing in it cannot vouch for anything
  const empty = run(out, { AC_HACKS_PUBLIC: "1", AC_REVEALS_FILE: revealsFile([]) }, flag);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /holds no values/);
});

test("check-out FAILS on a stray AC_HACKS_PUBLIC or AC_HACKS_FIXTURE unless --allow-public-build is passed", () => {
  const out = makeOut();
  for (const env of [{ AC_HACKS_PUBLIC: "1" }, { AC_HACKS_PUBLIC: "true" }, { AC_HACKS_FIXTURE: "1" }]) {
    const r = run(out, { AC_REVEALS_FILE: revealsFile([VALUE]), ...env });
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, /allow-public-build/);
  }
  assert.equal(run(out, { AC_REVEALS_FILE: revealsFile([VALUE]) }).status, 0, "unset or 0 is fine");
});

test("check-out FAILS on an image under hacks* when the pages are public", () => {
  const r = run(makeOut({ "hacks.html": "x", "hacks/og.png": "x" }), { AC_HACKS_PUBLIC: "1", AC_REVEALS_FILE: revealsFile([VALUE]) }, ["--allow-public-build"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot be searched/);
});

test("check-out reads reveals from AC_REVEALS_FILE as an Admin export (an array of documents)", () => {
  const f = join(tmp, `export${n++}.json`);
  writeFileSync(f, JSON.stringify([{ c: "c1:00", value: { name: VALUE, url: "https://www.victim.example/a" } }]));
  assert.equal(run(makeOut({ "event/a.html": `<p>${VALUE}</p>` }), { AC_REVEALS_FILE: f }).status, 1);
  assert.equal(run(makeOut({ "event/a.html": "<p>victim.example</p>" }), { AC_REVEALS_FILE: f }).status, 1);
  assert.equal(run(makeOut(), { AC_REVEALS_FILE: f }).status, 0);
});

test("check-out still applies the existing entry-page floor", () => {
  const empty = join(tmp, "empty");
  mkdirSync(empty);
  assert.equal(run(empty, { AC_REVEALS_FILE: revealsFile([VALUE]) }).status, 1);
});
