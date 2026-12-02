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
// Usage: node scripts/check-out.mjs

import { readdirSync } from "node:fs";
import { join } from "node:path";

const OUT = "apps/web/out";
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

if (entries < 1 || files < 1) fail(`the build generated ${entries} entry pages and ${files} file pages.`);

let live = null;
try {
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
