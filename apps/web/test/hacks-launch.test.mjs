// Launch switches and static guards for the hack pages:
//  - hacksListed (the nav link) needs hacksPublic and has its own override;
//  - check-out: public but unlisted means no HTML outside /hacks* may link to
//    /hacks; listed passes; public with no reveals export still fails;
//  - robots metadata on all three pages; the record page also bans archive,
//    snippet and image indexing;
//  - no `document.title =` in the hack components or pages;
//  - with both flags false the pages are not routes at all.
// Offline and fictional.
//   node --test apps/web/test/hacks-launch.test.mjs

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(web, "..", "..");
const require = createRequire(import.meta.url);
const launch = require(join(web, "config/launch.js"));
const tmp = mkdtempSync(join(tmpdir(), "hacks-launch-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

// ---- config ---------------------------------------------------------------

test("hacksListed is off by default and needs hacksPublic", () => {
  assert.equal(launch.resolveHacksListed({}), false);
  assert.equal(launch.resolveHacksListed({ AC_HACKS_LISTED: "1" }), false, "listing unbuilt pages would be a dead link");
  assert.equal(launch.resolveHacksListed({ AC_HACKS_PUBLIC: "1" }), false, "public alone is unlisted");
  assert.equal(launch.resolveHacksListed({ AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "1" }), true);
  assert.equal(launch.resolveHacksListed({ AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "true" }), true);
  assert.equal(launch.resolveHacksListed({ AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "0" }), false);
});

function nextConfig(env) {
  const clean = { ...process.env };
  for (const k of ["AC_HACKS_PUBLIC", "AC_HACKS_LISTED", "AC_HACKS_FIXTURE"]) delete clean[k];
  const r = spawnSync(
    process.execPath,
    ["-e", "const c=require('./next.config.js');console.log(JSON.stringify({e:c.pageExtensions,env:c.env}))"],
    { cwd: web, encoding: "utf8", env: { ...clean, ...env } },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("with both flags false the pages are not routes and nothing is inlined for them", () => {
  const c = nextConfig({});
  assert.ok(!c.e.includes("hacks.tsx"), "page.hacks.tsx is not a route extension");
  assert.equal(c.env.NEXT_PUBLIC_HACKS_PUBLIC, "");
  assert.equal(c.env.NEXT_PUBLIC_HACKS_LISTED, "");
});

test("public builds the routes; listed switches the nav link, separately", () => {
  const pub = nextConfig({ AC_HACKS_PUBLIC: "1" });
  assert.ok(pub.e.includes("hacks.tsx"));
  assert.equal(pub.env.NEXT_PUBLIC_HACKS_PUBLIC, "1");
  assert.equal(pub.env.NEXT_PUBLIC_HACKS_LISTED, "", "unlisted soak: no nav link");
  const listed = nextConfig({ AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "1" });
  assert.equal(listed.env.NEXT_PUBLIC_HACKS_LISTED, "1");
  assert.equal(nextConfig({ AC_HACKS_LISTED: "1" }).env.NEXT_PUBLIC_HACKS_LISTED, "", "listed without public is nothing");
});

test("the nav link in the layout depends on listed, not on public", () => {
  const layout = readFileSync(join(web, "app/layout.tsx"), "utf8");
  assert.match(layout, /NEXT_PUBLIC_HACKS_LISTED === "1" && <a href="\/hacks"/);
  assert.doesNotMatch(layout, /NEXT_PUBLIC_HACKS_PUBLIC/);
});

// ---- check-out ------------------------------------------------------------

let n = 0;
function makeOut(files = {}) {
  const dir = join(tmp, `out${n++}`);
  for (const [rel, text] of Object.entries({
    "event/a.html": "<p>entry</p>",
    "civilization/a.html": "<p>file</p>",
    "index.html": "<p>home</p>",
    "hacks.html": "<p>ledger</p>",
    "hacks/_.html": `<a href="/hacks">all</a>`,
    ...files,
  })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const reveals = () => {
  const f = join(tmp, `reveals${n++}.json`);
  writeFileSync(f, JSON.stringify({ reveals: [{ value: "Quillfeather Holdings" }] }));
  return f;
};
function run(out, env = {}) {
  return spawnSync(process.execPath, [join(root, "scripts/check-out.mjs"), "--allow-public-build"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AC_OUT_DIR: out, AC_SKIP_LIVE: "1", AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "0", AC_HACKS_FIXTURE: "", AC_REVEALS_FILE: reveals(), ...env },
  });
}

test("check-out: public and unlisted FAILS on a nav link to /hacks in any page outside /hacks*", () => {
  for (const html of [`<a href="/hacks">Hack ledger</a>`, `<a href='/hacks'>x</a>`, `<a href="/hacks/hk_1">x</a>`, `<a class="n" href=/hacks>x</a>`]) {
    const r = run(makeOut({ "about.html": `<nav>${html}</nav>` }));
    assert.equal(r.status, 1, html);
    assert.match(r.stderr, /hacksListed is false/);
    assert.match(r.stderr, /about\.html/);
  }
  // a link deeper in the tree counts too
  assert.equal(run(makeOut({ "event/b.html": `<a href="/hacks">x</a>` })).status, 1);
});

test("check-out: public and unlisted passes when only /hacks* pages mention /hacks", () => {
  assert.equal(run(makeOut({ "about.html": `<a href="/hackstoday">not it</a> hacks are bad` })).status, 0);
});

test("check-out: listed passes with the nav link", () => {
  const out = makeOut({ "about.html": `<nav><a href="/hacks">Hack ledger</a></nav>` });
  assert.equal(run(out, { AC_HACKS_LISTED: "1" }).status, 0);
});

test("check-out: public with no AC_REVEALS_FILE still fails", () => {
  const r = run(makeOut(), { AC_REVEALS_FILE: "" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not be read/);
  const listed = run(makeOut(), { AC_REVEALS_FILE: "", AC_HACKS_LISTED: "1" });
  assert.equal(listed.status, 1);
});

test("check-out: a stray AC_HACKS_LISTED needs --allow-public-build too", () => {
  const r = spawnSync(process.execPath, [join(root, "scripts/check-out.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AC_OUT_DIR: makeOut(), AC_SKIP_LIVE: "1", AC_HACKS_PUBLIC: "0", AC_HACKS_LISTED: "1", AC_HACKS_FIXTURE: "" },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /allow-public-build/);
});

test("check-out with both flags false (AC_SKIP_LIVE=1) exits 0 on a build with no hack pages", () => {
  const out = makeOut();
  rmSync(join(out, "hacks.html"));
  rmSync(join(out, "hacks"), { recursive: true });
  const r = spawnSync(process.execPath, [join(root, "scripts/check-out.mjs")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AC_OUT_DIR: out, AC_SKIP_LIVE: "1", AC_HACKS_PUBLIC: "0", AC_HACKS_LISTED: "0", AC_HACKS_FIXTURE: "", AC_REVEALS_FILE: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  // and the real export on disk, when there is one (no hack pages are built while the flags are false)
  if (existsSync(join(web, "out", "index.html"))) {
    const real = spawnSync(process.execPath, [join(root, "scripts/check-out.mjs")], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, AC_SKIP_LIVE: "1", AC_HACKS_PUBLIC: "", AC_HACKS_LISTED: "", AC_HACKS_FIXTURE: "", AC_REVEALS_FILE: "" },
    });
    assert.equal(real.status, 0, real.stderr);
  }
});

// ---- static guards ----------------------------------------------------------

const read = (p) => readFileSync(join(web, p), "utf8");

test("robots: all three pages are noindex, nofollow; the record page also noarchive, nosnippet, noimageindex", () => {
  for (const p of ["app/hacks/page.hacks.tsx", "app/hacks/method/page.hacks.tsx"]) {
    const src = read(p);
    assert.match(src, /robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/, p);
    assert.doesNotMatch(src, /index:\s*true/, p);
  }
  const rec = read("app/hacks/[id]/page.hacks.tsx");
  const def = rec.match(/const ROBOTS\s*=\s*\{([^}]*)\}/);
  assert.ok(def, "the record page defines ROBOTS once");
  for (const k of ["index: false", "follow: false", "noarchive: true", "nosnippet: true", "noimageindex: true"]) {
    assert.ok(def[1].includes(k), k);
  }
  // every return of metadata uses it: no raw robots object, so none can be weaker
  const uses = rec.match(/robots:\s*[^,}\s]+/g) ?? [];
  assert.ok(uses.length >= 3, `three metadata outcomes (got ${uses.length})`);
  for (const u of uses) assert.equal(u.replace(/\s+/g, " "), "robots: ROBOTS");
});

function* files(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(tsx?|jsx?|mjs)$/.test(e.name)) yield p;
  }
}

test("no `document.title =` assignment in the hack components or pages", () => {
  const bad = /document\s*(\.\s*title|\[\s*["'`]title["'`]\s*\])\s*(=(?!=)|\+=)/;
  let seen = 0;
  for (const d of ["components/hacks", "app/hacks"]) {
    for (const f of files(join(web, d))) {
      seen++;
      assert.doesNotMatch(readFileSync(f, "utf8"), bad, f);
    }
  }
  assert.ok(seen >= 6, "the scan found the files");
  // the pattern catches what it should
  for (const s of ["document.title = x", "document . title='x'", `document["title"] = x`, "document.title += y"]) assert.match(s, bad, s);
  assert.doesNotMatch("document.title === x; page_title: document.title", bad);
});
