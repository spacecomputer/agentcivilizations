// What the deploy guard looks for in apps/web/out, kept in its own module so
// a test can drive it without a build or a network.
//
// Two questions:
//  1. Is any trace of the hack-ledger pages in the output while they are
//     switched off? (a file or folder named hacks*, or a "/hacks" route
//     string in any non-binary file)
//  2. Does any REVEALED value (a title, name, quotation or URL that the
//     ledger keeps behind a deletable reveal) appear in any static file?
//     Withdrawal only works if the text was never baked into the site.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname } from "node:path";

/**
 * Strings shorter than this are not searched for. Real organisations have
 * three-letter names, and the real set is small, so false positives from short
 * needles are accepted.
 */
export const MIN_VALUE_LENGTH = 3;

/** Binary files (a PNG, a font) are searched too, but only for needles this long, to keep chance matches out. */
export const MIN_BINARY_NEEDLE = 6;

const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".pdf", ".mp4", ".webm", ".zip", ".gz", ".br",
]);

/** Files that must not exist under a hacks route at all: text drawn into them cannot be searched for. */
const ASSET_EXT = new Set([".png", ".ico", ".woff2", ".svg", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".woff", ".ttf", ".otf"]);

/** Every string leaf of a JSON value (object keys are not values). */
export function collectStrings(value, min = MIN_VALUE_LENGTH, out = new Set()) {
  if (typeof value === "string") {
    const v = value.normalize("NFC");
    if (v.length >= min) out.add(v);
  } else if (Array.isArray(value)) {
    for (const x of value) collectStrings(x, min, out);
  } else if (value && typeof value === "object") {
    for (const x of Object.values(value)) collectStrings(x, min, out);
  }
  return out;
}

const htmlEscape = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
// Numeric entity forms of the same characters.
const numericDec = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const numericHex = (s) => s.replace(/[&<>"']/g, (c) => `&#x${c.charCodeAt(0).toString(16)};`);
// What JSON.stringify does not do but Next's RSC payload does: \u0026 \u003c \u003e.
const jsonSafe = (s) => s.replace(/[&<>]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const unicodeEscape = (s) => s.replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
const slugOf = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** Case, Unicode form and whitespace folded: what both sides of a comparison go through. */
export const norm = (s) => s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/** The ways a value can be spelled once a bundler or React has had it. */
export function spellings(value) {
  const json = JSON.stringify(value).slice(1, -1);
  const json2 = JSON.stringify(json).slice(1, -1); // a JSON string inside a JS string, as in an inline RSC chunk
  return [
    ...new Set([
      // the first six keep their order: tests index into them
      value,
      json,
      htmlEscape(value),
      htmlEscape(json),
      unicodeEscape(json),
      encodeURIComponent(value),
      numericDec(value),
      numericHex(value),
      jsonSafe(json),
      jsonSafe(unicodeEscape(json)),
      json2,
      encodeURIComponent(value).replace(/%20/g, "+"),
      slugOf(value),
    ]),
  ].filter((s) => s.length >= MIN_VALUE_LENGTH);
}

const SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "ac", "edu", "ne", "or", "go"]);

/**
 * For a URL value: its host and registrable domain, since a page may show
 * only those (HackDetail's hostOf does). Not a public-suffix list: a
 * two-label ccTLD guess is enough because false positives are acceptable.
 */
export function derivedFromUrl(value) {
  const v = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v) && !/^www\./i.test(v)) return [];
  let host;
  try {
    host = new URL(/^www\./i.test(v) ? `https://${v}` : v).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!host || /^[\d.:[\]]+$/.test(host)) return [];
  const bare = host.replace(/^www\./, "");
  const labels = bare.split(".");
  let n = 2;
  if (labels.length >= 3 && labels[labels.length - 1].length === 2 && SECOND_LEVELS.has(labels[labels.length - 2])) n = 3;
  const registrable = labels.slice(-n).join(".");
  // example.com / example.org / example.gov are the reserved placeholder domains: the site's own pages
  // mention them, and a real subject is never one. Their subdomains (agency.example.gov) are still searched.
  const reserved = (h) => /^example\.[a-z]{2,}$/.test(h);
  return [...new Set([host, bare, registrable])].filter((h) => h.length >= MIN_VALUE_LENGTH && !reserved(h));
}

/** Every needle for one value: its own spellings, plus those of a URL's host and domain. */
function needleForms(value) {
  const forms = new Set();
  for (const f of spellings(value)) forms.add(norm(f));
  for (const d of derivedFromUrl(value)) for (const f of spellings(d)) forms.add(norm(f));
  return [...forms].filter((f) => f.length >= MIN_VALUE_LENGTH);
}

/** A value for a log: enough to find it, not enough to republish it. */
export const masked = (v) => `"${v.slice(0, 2)}…" (${v.length} characters)`;

export function* walk(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else yield p;
  }
}

/** The text of a file in the forms a leak could take: raw, with literal \\n \\t escapes as spaces, and without React's <!-- --> joints. */
function haystacks(text) {
  const a = norm(text);
  const b = norm(text.replace(/\\[nrt]/g, " "));
  const c = norm(text.replace(/<!--\s*-->/g, ""));
  return [...new Set([a, b, c])];
}

/** Revealed values found in the output: [{ file, value }]. Every file is searched, text or not. */
export function scanForValues(outDir, values) {
  const found = [];
  const needles = [...values].map((v) => ({ v, forms: needleForms(v) }));
  if (needles.length === 0) return found;
  for (const file of walk(outDir)) {
    const binary = BINARY_EXT.has(extname(file).toLowerCase());
    const hay = haystacks(readFileSync(file, "utf8"));
    for (const { v, forms } of needles) {
      const usable = binary ? forms.filter((f) => f.length >= MIN_BINARY_NEEDLE) : forms;
      if (usable.some((f) => hay.some((h) => h.includes(f)))) found.push({ file: relative(outDir, file), value: v });
    }
  }
  return found;
}

/** Images, icons, fonts and SVGs under any hacks* path: [{ file, why }]. None may exist. */
export function findHacksAssets(outDir) {
  const out = [];
  for (const file of walk(outDir)) {
    const rel = relative(outDir, file);
    if (/(^|\/)hacks[^/]*(\/|$)/.test(rel) && ASSET_EXT.has(extname(file).toLowerCase())) {
      out.push({ file: rel, why: "an image, icon, font or SVG under a hacks route (text drawn into it cannot be searched for)" });
    }
  }
  return out;
}

/** Traces of the hack-ledger pages: [{ file, why }]. */
export function findHacksTraces(outDir) {
  const traces = [];
  for (const file of walk(outDir)) {
    const rel = relative(outDir, file);
    if (/(^|\/)hacks([./]|$)/.test(rel)) traces.push({ file: rel, why: "a file or folder named hacks" });
    if (BINARY_EXT.has(extname(file).toLowerCase())) continue;
    if (/\/hacks(?![A-Za-z0-9_-])/.test(readFileSync(file, "utf8"))) traces.push({ file: rel, why: "mentions a /hacks route" });
  }
  return traces;
}
