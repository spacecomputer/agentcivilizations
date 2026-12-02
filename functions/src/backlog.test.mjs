// Dedupe, ordering, the arXiv gate and the per-source cap.
//
// Usage: node functions/src/backlog.test.mjs

import assert from "node:assert/strict";
import { normalizeUrl, dedupeByUrl, titleDedupe, trigramSet, orderForClassification, sameStoryAs } from "../lib-modules/backlog.js";
import { prefilter } from "../lib-modules/prefilter.js";
import { newestFirst } from "../lib-modules/ingest.js";

const c = (o) => ({ sourceId: "news", sourceName: "n", excerpt: "", publishedAt: "2026-12-02T00:00:00Z", domain: "x", title: "t", url: "https://x/1", ...o });

// URLs: one spelling per article.
assert.equal(
  normalizeUrl("http://WWW.Habr.com/ru/articles/123/?utm_source=rss&utm_medium=feed#comments"),
  "https://habr.com/ru/articles/123",
);
assert.equal(normalizeUrl("https://a.com/p?b=2&a=1"), "https://a.com/p?a=1&b=2");
assert.equal(normalizeUrl("https://a.com/"), "https://a.com/");
assert.equal(normalizeUrl("not a url"), "not a url");
const d = dedupeByUrl([
  c({ url: "https://habr.com/ru/articles/1/?utm_source=a", sourceId: "habr-a" }),
  c({ url: "http://www.habr.com/ru/articles/1/", sourceId: "habr-b" }),
  c({ url: "https://habr.com/ru/articles/2/" }),
]);
assert.deepEqual(d.map((x) => x.sourceId), ["habr-a", "news"], "first spelling survives");

// Titles in any script deduplicate.
assert.ok(trigramSet("Агенты ИИ взломали тестовую сеть").size > 10, "Cyrillic is kept");
assert.ok(trigramSet("智能体协作攻击测试网络").size > 5, "CJK is kept");
const t = titleDedupe([
  c({ title: "Агенты ИИ взломали тестовую сеть", url: "https://a/1" }),
  c({ title: "Агенты ИИ взломали тестовую сеть!", url: "https://b/2" }),
  c({ title: "智能体协作攻击测试网络", url: "https://a/3" }),
  c({ title: "智能体协作攻击测试网络。", url: "https://b/4" }),
  c({ title: "Completely different story", url: "https://a/5" }),
]);
assert.deepEqual(t.map((x) => x.url), ["https://a/1", "https://a/3", "https://a/5"]);

// Order: aged first (oldest first), then tier, arXiv last.
const list = [
  c({ url: "arxiv-1", sourceId: "arxiv-agent-research", sourceTier: "primary" }),
  c({ url: "news-secondary", sourceTier: "secondary" }),
  c({ url: "nvd-primary", sourceId: "nvd-cve", sourceTier: "primary" }),
  c({ url: "aged-agg", sourceTier: "aggregator" }),
  c({ url: "older-aged", sourceTier: "secondary" }),
  c({ url: "aged-arxiv", sourceId: "arxiv-agent-research", sourceTier: "primary" }),
];
const ages = { "aged-agg": 300, "older-aged": 500, "aged-arxiv": 250 };
const o = orderForClassification(list, (x) => ages[x.url] ?? 10, 240).map((x) => x.url);
assert.deepEqual(o, ["older-aged", "aged-agg", "aged-arxiv", "nvd-primary", "news-secondary", "arxiv-1"]);

// The arXiv gate: whole words, arXiv only.
const g = prefilter([
  c({ sourceId: "arxiv-agent-research", title: "Multi-Agent Negotiation under Partial Information", url: "1" }),
  c({ sourceId: "arxiv-agent-research", title: "Spectral density of weight matrices", excerpt: "We study privacy.", url: "2" }),
  c({ sourceId: "arxiv-agent-research", title: "Reagents in chemistry", excerpt: "management of", url: "3" }),
  c({ sourceId: "arxiv-agent-research", title: "Indirect prompt-injection against tool-calling LLMs", url: "4" }),
  c({ sourceId: "news", title: "Weight matrices", url: "5" }),
]);
assert.deepEqual(g.pass.map((x) => x.url), ["1", "4", "5"]);
assert.deepEqual(g.held.map((h) => [h.candidate.url, h.rule]), [["2", "arxiv-lexicon"], ["3", "arxiv-lexicon"]], "'reagents' is not 'agents'");

// Per-source cap keeps the newest.
const many = Array.from({ length: 150 }, (_, i) => ({ publishedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), i }));
many.push({ publishedAt: "garbage", i: -1 });
const capped = newestFirst(many, 100);
assert.equal(capped.length, 100);
assert.equal(capped[0].i, 149);
assert.ok(!capped.some((x) => x.i === -1), "undated sorts last");
assert.equal(newestFirst([{ i: 1 }], 100).length, 1, "short lists untouched");

// The gate reads title and abstract only, and any Unicode dash.
const g2 = prefilter([
  c({ sourceId: "arxiv-agent-research", title: "Red‑teaming frontier models", url: "u1" }),
  c({ sourceId: "arxiv-agent-research", title: "Spectral methods", abstract: "We study prompt\u00a0 injection.", url: "u2" }),
  c({ sourceId: "arxiv-agent-research", title: "Spectral methods", excerpt: "Authors: Ada Agent", abstract: "Matrices.", url: "u3" }),
]);
assert.deepEqual(g2.pass.map((x) => x.url), ["u1", "u2"], "author names do not open the gate");

// Same story across scans.
assert.ok(sameStoryAs("Агенты ИИ взломали тестовую сеть", ["Агенты ИИ взломали тестовую сеть!"]));
assert.ok(!sameStoryAs("Agents breach a network", ["A quarterly earnings report"]));

console.log("backlog.test: ALL PASS");
