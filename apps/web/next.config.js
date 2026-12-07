const { hacksPublic, hacksListed } = require("./config/launch.js");

// The hack-ledger pages are written as `page.hacks.tsx`. Next only treats a
// file as a route when its extension is listed here, so while hacksPublic is
// false those files are never compiled and the routes do not exist: not in
// the export, not in the route manifest, not in any bundle. (A `notFound()`
// or a redirect would still emit the route; this does not.)
const pageExtensions = ["tsx", "ts", "jsx", "js"];
if (hacksPublic) pageExtensions.unshift("hacks.tsx");

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  trailingSlash: false,
  images: { unoptimized: true },
  reactStrictMode: true,
  pageExtensions,
  // Inlined into client code and the layout, so the nav link and the pages
  // switch together with the page files.
  env: {
    NEXT_PUBLIC_HACKS_PUBLIC: hacksPublic ? "1" : "",
    // The nav link (and every other link to /hacks) depends on this, not on
    // hacksPublic: public pages can soak unlisted.
    NEXT_PUBLIC_HACKS_LISTED: hacksListed ? "1" : "",
    // Local preview of the hack pages from the fictional sample under
    // __fixtures__. Needs hacksPublic too, so it can never be on in a deploy
    // build, and scripts/check-out.mjs looks for the sample's values.
    NEXT_PUBLIC_HACKS_FIXTURE: hacksPublic && process.env.AC_HACKS_FIXTURE === "1" ? "1" : "",
  },
};

module.exports = nextConfig;
