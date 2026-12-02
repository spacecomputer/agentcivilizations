// What happens between "fetched" and "put to the classifier", as pure
// functions so the ordering and dedupe can be tested without a database.

import type { Candidate } from "./ingest.js";
import { isArxiv } from "./prefilter.js";

// ---- URLs ------------------------------------------------------------------

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|cmpid|oc)$/i;

/**
 * One spelling per article: lowercase host without "www.", no fragment, no
 * tracking parameters, no trailing slash. "Already seen" used to be keyed by
 * the exact URL string alone, so the same article reached through two feeds
 * with different query strings was two items, and could become two entries.
 */
export function normalizeUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim();
  }
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  if (u.protocol === "http:") u.protocol = "https:";
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  let s = u.toString();
  if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
  return s;
}

/** Keep the first candidate for each normalized URL. Order matters: call after ranking. */
export function dedupeByUrl(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of candidates) {
    const k = normalizeUrl(c.url);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

// ---- titles ----------------------------------------------------------------

// Trigrams over letters and digits in any script. This used to strip every
// character outside [a-z0-9], which reduced a Chinese or Russian title to
// nothing: two feeds carrying the same habr story were never recognised as
// one, and on 2026-12-02 it entered the register twice in a single scan.
export function trigramSet(title: string): Set<string> {
  const s = title
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...s];
  const grams = new Set<string>();
  if (chars.length < 3) return grams;
  for (let i = 0; i < chars.length - 2; i++) grams.add(chars.slice(i, i + 3).join(""));
  return grams;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return inter / (a.size + b.size - inter);
}

// Keep the FIRST occurrence of each near-duplicate cluster — the list is
// already ranked, so the survivor is the best-placed version of the story.
// The others are not discarded: they are left unseen, and come back as the
// survivor once the first has been judged, which is how a second publisher's
// coverage of the same story gets its chance to corroborate it.
export function titleDedupe(candidates: Candidate[], threshold = 0.7): Candidate[] {
  const out: Candidate[] = [];
  const grams: Set<string>[] = [];
  for (const c of candidates) {
    const g = trigramSet(c.title);
    if (grams.some((prev) => jaccard(g, prev) >= threshold)) continue;
    out.push(c);
    grams.push(g);
  }
  return out;
}

/** Whether `title` is a near-duplicate of any of `others`, by the same test titleDedupe uses. */
export function sameStoryAs(title: string, others: string[], threshold = 0.7): boolean {
  const g = trigramSet(title);
  return others.some((o) => jaccard(g, trigramSet(o)) >= threshold);
}

// ---- order -----------------------------------------------------------------

const TIER_RANK: Record<string, number> = {
  primary: 0,
  "primary-trade": 1,
  secondary: 2,
  aggregator: 3,
  "aggregator-drop": 4,
};

/**
 * The order candidates are put to the classifier in, when there are more than
 * a scan can take:
 *   1. anything that has waited PAID_AFTER_MINUTES or more, oldest first —
 *      an item left too long ages out of its feed and is lost unjudged;
 *   2. then by source tier, as before;
 *   3. arXiv last. It was tier "primary", so it took the scarce answered
 *      calls first: 45% of everything judged from mid November, for almost
 *      no entries.
 * Stable within each group.
 */
export function orderForClassification(
  candidates: Candidate[],
  ageMinutes: (c: Candidate) => number,
  agedAfterMinutes: number,
): Candidate[] {
  const keyed = candidates.map((c, i) => {
    const age = ageMinutes(c);
    const aged = age >= agedAfterMinutes;
    return {
      c,
      i,
      aged,
      age,
      arxiv: isArxiv(c),
      tier: TIER_RANK[c.sourceTier ?? "secondary"] ?? 2,
    };
  });
  keyed.sort((a, b) => {
    if (a.aged !== b.aged) return a.aged ? -1 : 1;
    if (a.aged && b.aged && a.age !== b.age) return b.age - a.age;
    if (a.arxiv !== b.arxiv) return a.arxiv ? 1 : -1;
    if (a.tier !== b.tier) return a.tier - b.tier;
    return a.i - b.i;
  });
  return keyed.map((k) => k.c);
}
