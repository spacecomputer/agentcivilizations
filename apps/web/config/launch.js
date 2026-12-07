// Launch switches. CommonJS on purpose: next.config.js, the layout (through
// next's env inlining) and scripts/check-out.mjs all read the same answer.
//
// hacksPublic: the hack-ledger pages (/hacks, /hacks/[id], /hacks/method).
// Default false. While false, the page files are not compiled into the
// build at all (see next.config.js), nothing links to them, and
// scripts/check-out.mjs fails the deploy if any trace of them is in out/.
//
// To prove the pages build without editing this file, run a build with
// AC_HACKS_PUBLIC=1. The owner flips the constant below when the ledger
// is ready to be seen.
const FILE_SETTING = false;

function resolveHacksPublic(env = process.env) {
  const v = env.AC_HACKS_PUBLIC;
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return FILE_SETTING === true;
}

module.exports = { hacksPublic: resolveHacksPublic(), resolveHacksPublic };
