// Refuse to deploy a build that left most of the register behind.
//
// Runs as the last hosting predeploy hook (firebase.json), so it guards every
// deploy: the nightly workflow's and a hand-run `firebase deploy` alike. The
// build reads the register over its public endpoints; if those time out or
// answer with less than they hold, the export still succeeds and produces a
// site with a fraction of its entry pages. Deploying that over the live site
// would quietly take hundreds of canonical URLs back to client-rendered
// shells, which is the kind of failure nobody notices for a week.
//
// The live register's own counts are the yardstick. If they cannot be read,
// the comparison is skipped and only the absolute floor applies: a guard
// that blocks deploys whenever the API blinks would train people to bypass it.
//
// It also guards the hack ledger (see scripts/leak-scan.mjs):
//  - while hacksPublic is false (apps/web/config/launch.js), no trace of the
//    /hacks pages may be in the output;
//  - no revealed value (a title, name, quotation or URL the ledger keeps
//    behind a deletable reveal) may be in the output at all. The values come
//    from AC_REVEALS_FILE (an Admin-SDK export of ledgerReveals, made by
//    scripts/ledger/export.mjs), which is the PRIMARY source because the rules
//    do not allow listing ledgerReveals (a list would let anyone scrape every
//    value). Only without that file does it try the live collection, which an
//    unauthenticated read cannot list, so in practice the file is required
//    whenever hacksPublic is true. The preview fixture's values, which must
//    never reach a production build, are always searched for too;
//  - while hacksPublic is true but hacksListed is false (the unlisted soak), no
//    HTML page outside /hacks* may link to /hacks, so nothing on the site
//    points at the pages; hacksListed true is the only way a link may exist;
//  - no image, icon, font or SVG may sit under a hacks* path;
//  - a stray AC_HACKS_PUBLIC or AC_HACKS_FIXTURE in the shell (which would turn
//    the pages on, or ship the fixture) fails the check unless the owner
//    passes --allow-public-build for a deliberate local proof build.
//
// Usage: node scripts/check-out.mjs [--allow-public-build]
// Test hooks: AC_OUT_DIR, AC_SKIP_LIVE=1 (no network), AC_REVEALS_FILE.

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { collectStrings, findHacksAssets, findHacksTraces, masked, scanForValues } from "./leak-scan.mjs";

const OUT = process.env.AC_OUT_DIR ?? "apps/web/out";
const SKIP_LIVE = process.env.AC_SKIP_LIVE === "1";
const { hacksPublic, hacksListed } = createRequire(import.meta.url)("../apps/web/config/launch.js");
const FIRESTORE = "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents";
const MIN_SHARE = 0.8;
const FIGURES = "https://agentcivilizations.org/api/figures.json";

const htmlIn = (dir) => {
  try {
    return readdirSync(join(OUT, dir)).filter((f) => f.endsWith(".html")).length;
  } catch {
    return 0;
  }
};

const entries = htmlIn("event");
const files = htmlIn("civilization");
const note = (msg) => console.log(process.env.GITHUB_ACTIONS ? `::notice::${msg}` : msg);
const fail = (msg) => {
  console.error(process.env.GITHUB_ACTIONS ? `::error::${msg}` : `REFUSING TO DEPLOY: ${msg}`);
  process.exit(1);
};

// ---- the hack ledger ------------------------------------------------------

const envOn = (v) => v === "1" || v === "true";
if ((envOn(process.env.AC_HACKS_PUBLIC) || envOn(process.env.AC_HACKS_LISTED) || envOn(process.env.AC_HACKS_FIXTURE)) && !process.argv.includes("--allow-public-build")) {
  fail(
    "AC_HACKS_PUBLIC, AC_HACKS_LISTED or AC_HACKS_FIXTURE is set in the environment. That turns the hack pages on, lists them, or ships the preview fixture. Unset it, or pass --allow-public-build if this is a deliberate local proof build (never for a deploy).",
  );
}

if (!hacksPublic) {
  const traces = findHacksTraces(OUT);
  if (traces.length > 0) {
    fail(
      `hacksPublic is false but the build has hack-ledger pages or links:\n${traces
        .slice(0, 10)
        .map((t) => `  ${t.file} (${t.why})`)
        .join("\n")}`,
    );
  }
}

/** HTML outside the hacks routes that links to /hacks (either quote, or unquoted). */
function findLinksToHacks(dir, rel = "") {
  const found = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) found.push(...findLinksToHacks(dir, r));
    else if (e.name.endsWith(".html") && !/(^|\/)hacks([./]|$)/.test(r)) {
      if (/href\s*=\s*["']?\/hacks(?![A-Za-z0-9_-])/i.test(readFileSync(join(dir, r), "utf8"))) found.push(r);
    }
  }
  return found;
}

if (hacksPublic && !hacksListed) {
  const links = findLinksToHacks(OUT);
  if (links.length > 0) {
    fail(
      `hacksPublic is true but hacksListed is false, and pages outside /hacks link to it (the pages are meant to be reachable by address only):\n${links
        .slice(0, 10)
        .map((f) => `  ${f}`)
        .join("\n")}`,
    );
  }
}

/**
 * Revealed values to look for. `complete` is false when the real ones could
 * not be read; the fixture's values are searched for either way.
 */
async function revealValues() {
  const values = new Set();
  const partial = { values, complete: false, real: 0 };
  // The preview fixture is fictional and exists only for local preview: its
  // values in a build mean the fixture reached production code.
  if (process.env.AC_HACKS_FIXTURE !== "1") {
    try {
      const fx = JSON.parse(readFileSync("apps/web/__fixtures__/hacks/ledger.json", "utf8"));
      for (const r of fx.reveals ?? []) collectStrings(r.value, undefined, values);
    } catch {
      // no fixture checked out: nothing to look for
    }
  }
  if (process.env.AC_REVEALS_FILE) {
    let json;
    try {
      json = JSON.parse(readFileSync(process.env.AC_REVEALS_FILE, "utf8"));
    } catch (e) {
      fail(`AC_REVEALS_FILE could not be read as JSON: ${e.message}`);
    }
    const docs = Array.isArray(json) ? json : (json.reveals ?? Object.values(json));
    const real = new Set();
    for (const d of docs) collectStrings(d?.value, undefined, real);
    for (const v of real) values.add(v);
    return { values, complete: true, real: real.size };
  }
  if (SKIP_LIVE) return partial;
  try {
    let token;
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`${FIRESTORE}/ledgerReveals?pageSize=300${token ? `&pageToken=${token}` : ""}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 404) return { values, complete: true, real: 0 };
      if (!res.ok) return partial;
      const json = await res.json();
      for (const d of json.documents ?? []) collectStrings(decodeFields(d.fields ?? {}).value, undefined, values);
      token = json.nextPageToken;
      if (!token) break;
    }
    return { values, complete: true, real: values.size };
  } catch {
    return partial;
  }
}

function decodeValue(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields ?? {});
  return null;
}
function decodeFields(f) {
  return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decodeValue(v)]));
}

const revealed = await revealValues();
if (!revealed.complete) {
  // A leak is worse than a blocked deploy once the pages are public, and no
  // worse than today while they are off; the same logic as the figures check.
  if (hacksPublic) {
    fail("hacksPublic is true but the revealed values could not be read, so the build cannot be checked for leaks. ledgerReveals cannot be listed without credentials (by design): set AC_REVEALS_FILE to a fresh Admin export, made just now with scripts/ledger/export.mjs.");
  }
  note("Revealed ledger values unavailable (set AC_REVEALS_FILE to an export to check them); only the preview fixture was checked for leaks.");
} else if (hacksPublic && revealed.real === 0) {
  fail("hacksPublic is true but the reveals export holds no values, so there is nothing to check the build against. Re-export (scripts/ledger/export.mjs) and set AC_REVEALS_FILE.");
}
if (hacksPublic) {
  const assets = findHacksAssets(OUT);
  if (assets.length > 0) {
    fail(
      `images, icons, fonts or SVGs under a hacks route cannot be searched for revealed text:\n${assets
        .slice(0, 10)
        .map((a) => `  ${a.file}`)
        .join("\n")}`,
    );
  }
}
const leaks = scanForValues(OUT, revealed.values);
if (leaks.length > 0) {
  fail(
    `${leaks.length} revealed value${leaks.length === 1 ? "" : "s"} appear in the build output; withdrawal cannot work if they are baked into static files:\n${leaks
      .slice(0, 10)
      .map((l) => `  ${l.file}: ${masked(l.value)}`)
      .join("\n")}`,
  );
}

if (entries < 1 || files < 1) fail(`the build generated ${entries} entry pages and ${files} file pages.`);

let live = null;
try {
  if (SKIP_LIVE) throw new Error("live reads skipped");
  const res = await fetch(FIGURES, { signal: AbortSignal.timeout(15_000) });
  if (res.ok) live = await res.json();
} catch {
  // Unreadable: fall through to the floor alone.
}

if (live && typeof live.events === "number" && typeof live.civilizations === "number") {
  const e = entries / live.events;
  const f = files / live.civilizations;
  note(
    `Build has ${entries} entry pages for ${live.events} live entries (${Math.round(e * 100)}%) and ${files} file pages for ${live.civilizations} files (${Math.round(f * 100)}%).`,
  );
  if (e < MIN_SHARE || f < MIN_SHARE) {
    fail(`the build covers less than ${MIN_SHARE * 100}% of the live register; it would replace real pages with shells.`);
  }
} else {
  note(`Build has ${entries} entry pages and ${files} file pages; live figures unreadable, so only the floor was checked.`);
}
