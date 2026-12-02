import { XMLParser } from "fast-xml-parser";
import type { Candidate } from "./types.js";

// arXiv Query API — structured Atom with namespaced fields.
// See https://info.arxiv.org/help/api/user-manual.html
//
// We ask for the newest submissions in the target categories and hydrate
// every candidate with a real arxivId, DOI (when the author supplied one),
// and full author list — exactly the join keys the corroboration predicate
// needs. Compared to the RSS scrape this replaces:
// - the arxivId comes from <id>http://arxiv.org/abs/XXXX.YYYYY (canonical,
//   not a fuzzy regex match against a URL that might be a PDF variant),
// - the "domain" is arxiv.org (not export.arxiv.org — canonical from the
//   start, which composes with the tier map without needing the collapse),
// - the sourceTier is set explicitly to "primary".

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  removeNSPrefix: false, // KEEP arxiv:doi, arxiv:primary_category
});

interface ArxivEntry {
  id?: string;
  title?: string;
  summary?: string;
  updated?: string;
  published?: string;
  author?: unknown; // string | { name: string } | array of either
  "arxiv:doi"?: string;
  "arxiv:primary_category"?: { "@_term"?: string };
  link?: unknown;
}

function normalizeAuthors(a: unknown): string[] {
  if (!a) return [];
  const arr = Array.isArray(a) ? a : [a];
  return arr
    .map((x) => {
      if (typeof x === "string") return x;
      if (typeof x === "object" && x !== null) {
        const name = (x as { name?: unknown }).name;
        if (typeof name === "string") return name;
      }
      return "";
    })
    .filter(Boolean);
}

function pickAlternateLink(link: unknown): string {
  const links = Array.isArray(link) ? link : [link];
  for (const l of links) {
    if (typeof l === "string") return l;
    const rel = (l as { "@_rel"?: string })?.["@_rel"];
    const href = (l as { "@_href"?: string })?.["@_href"];
    if (rel === "alternate" && href) return href;
  }
  // fallback: first href we can find
  for (const l of links) {
    const href = (l as { "@_href"?: string })?.["@_href"];
    if (href) return href;
  }
  return "";
}

function stripWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// Why there are two paths.
//
// From Cloud Run the Query API answered 403 to about four scans in ten
// (36 of 94 over two days in December), unevenly by hour, while the same
// request from anywhere else succeeded. That is the pattern of some shared
// cloud egress addresses being refused, not of a malformed request, and
// nothing in the request can fix it. rss.arxiv.org is arXiv's separate
// service for exactly this kind of polling and carries the same papers, so
// it is the fallback. Both paths emit the identical link,
// https://arxiv.org/abs/<id>v<n>, because "already seen" is keyed by the
// exact URL: a paper reached through the other door must not look new.

const API_TIMEOUT_MS = 15_000;
const RSS_TIMEOUT_MS = 20_000;
const UA = "agent-civilizations/0.1 (+https://agentcivilizations.org)";

async function get(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, signal: controller.signal });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      throw new Error(`HTTP ${res.status} (server: ${res.headers.get("server") ?? "?"}) ${body}`.trim());
    }
    return await res.text();
  } catch (err) {
    if ((err as Error).name === "AbortError") throw new Error(`timed out after ${timeoutMs / 1000}s`);
    throw err;
  } finally {
    clearTimeout(t);
  }
}

interface Paper {
  /** With version, e.g. 2612.02456v1. */
  versionedId: string;
  title: string;
  summary: string;
  publishedAt: string;
  authors: string[];
  primaryCat?: string;
  doi?: string;
}

function toCandidate(sourceId: string, sourceName: string, p: Paper): Candidate | null {
  const arxivId = p.versionedId.replace(/v\d+$/, "").toLowerCase();
  if (!arxivId) return null;
  const link = `https://arxiv.org/abs/${p.versionedId}`;
  // The excerpt carries the author list and, where known, the primary
  // category: it helps the classifier tell an autonomous-agents paper from
  // an ML-theory paper with agentic keywords.
  const excerpt = [
    p.primaryCat ? `[${p.primaryCat}] ${p.title}` : p.title,
    p.authors.length ? `Authors: ${p.authors.slice(0, 8).join(", ")}` : "",
    p.summary,
  ]
    .filter(Boolean)
    .join(" — ");
  return {
    sourceId,
    sourceName,
    url: link,
    title: p.title,
    excerpt: excerpt.slice(0, 2000),
    publishedAt: p.publishedAt,
    domain: "arxiv.org",
    canonicalUrl: link,
    canonicalDomain: "arxiv.org",
    sourceTier: "primary",
    abstract: p.summary,
    fingerprints: { arxivId, ...(p.doi ? { doi: p.doi } : {}) },
  };
}

const asArray = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

/** Query API response → candidates. Pure, for tests. */
export function parseArxivApi(xml: string, sourceId: string, sourceName: string): Candidate[] {
  const entries = asArray<ArxivEntry>(parser.parse(xml)?.feed?.entry);
  const out: Candidate[] = [];
  for (const entry of entries) {
    const m = typeof entry.id === "string" ? entry.id.match(/abs\/([^/\s]+)$/) : null;
    if (!m) continue;
    const c = toCandidate(sourceId, sourceName, {
      versionedId: m[1],
      title: stripWs(String(entry.title ?? "")),
      summary: stripWs(String(entry.summary ?? "")).slice(0, 2000),
      publishedAt: String(entry.updated ?? entry.published ?? new Date().toISOString()),
      authors: normalizeAuthors(entry.author),
      primaryCat: (entry["arxiv:primary_category"] as { "@_term"?: string } | undefined)?.["@_term"],
      doi: typeof entry["arxiv:doi"] === "string" ? entry["arxiv:doi"].toLowerCase() : undefined,
    });
    if (c) out.push(c);
  }
  return out;
}

interface RssEntry {
  id?: string;
  title?: string;
  summary?: string;
  published?: string;
  "arxiv:announce_type"?: string;
  "dc:creator"?: string;
}

/**
 * rss.arxiv.org Atom → candidates, matching what the Query API would have
 * returned: new submissions and cross-lists only (a "replace" is a revision
 * of an older paper), newest first, at most maxResults. Pure, for tests.
 */
export function parseArxivRss(
  xml: string,
  sourceId: string,
  sourceName: string,
  maxResults: number,
): Candidate[] {
  const entries = asArray<RssEntry>(parser.parse(xml)?.feed?.entry);
  const papers: Paper[] = [];
  for (const e of entries) {
    const type = String(e["arxiv:announce_type"] ?? "").trim();
    if (type !== "new" && type !== "cross") continue;
    const m = typeof e.id === "string" ? e.id.match(/^oai:arXiv\.org:(.+)$/) : null;
    if (!m) continue;
    papers.push({
      versionedId: m[1].trim(),
      title: stripWs(String(e.title ?? "")),
      // "arXiv:2612.00012v1 Announce Type: new Abstract: ..." → the abstract.
      summary: stripWs(String(e.summary ?? "")).replace(/^arXiv:\S+\s+Announce Type:\s*\S+\s*(Abstract:\s*)?/i, "").slice(0, 2000),
      publishedAt: String(e.published ?? new Date().toISOString()),
      authors: String(e["dc:creator"] ?? "").split(/,\s*/).map((a) => a.trim()).filter(Boolean),
      // The feed lists categories without marking the primary one; leave it
      // out rather than guess.
    });
  }
  papers.sort((a, b) => (a.versionedId < b.versionedId ? 1 : a.versionedId > b.versionedId ? -1 : 0));
  const out: Candidate[] = [];
  for (const p of papers.slice(0, maxResults)) {
    const c = toCandidate(sourceId, sourceName, p);
    if (c) out.push(c);
  }
  return out;
}

export async function fetchArxiv(
  sourceId: string,
  sourceName: string,
  categories: string[],
  maxResults = 100,
): Promise<Candidate[]> {
  const q = categories.map((c) => `cat:${c}`).join("+OR+");
  const api = `https://export.arxiv.org/api/query?search_query=${q}&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`;
  let apiError: string;
  try {
    return parseArxivApi(await get(api, API_TIMEOUT_MS), sourceId, sourceName);
  } catch (err) {
    apiError = (err as Error).message;
  }
  const rss = `https://rss.arxiv.org/atom/${categories.join("+")}`;
  try {
    const out = parseArxivRss(await get(rss, RSS_TIMEOUT_MS), sourceId, sourceName, maxResults);
    console.warn(`[${sourceId}] Query API failed (${apiError}); served ${out.length} papers from rss.arxiv.org`);
    return out;
  } catch (err) {
    throw new Error(`${sourceId}: Query API ${apiError}; RSS ${(err as Error).message}`);
  }
}
