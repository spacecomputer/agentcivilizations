// Corroboration tests — the load-bearing rule.
//
// CONFIRMED = corroborated by independent sources reporting the same event.
// Each case below is either part of the independence test, or one of the
// ways the old rule confirmed entries that nothing had corroborated.
//
// Usage: node functions/src/corroborate.test.mjs

import assert from "node:assert/strict";
import {
  corroborates,
  independentSources,
  sameEvent,
  corroborationContext,
  registrableDomain,
  contentSimilarity,
  eventDomains,
  normalizeActor,
  MIN_CONTENT_SIMILARITY,
} from "../lib-modules/hashchain.js";

const ev = (id, sources, extra = {}) => ({
  id,
  civilizationId: "test-civ",
  title: "x",
  summary: "y",
  occurredAt: "2026-01-01T00:00:00Z",
  recordedAt: "2026-01-01T00:00:00Z",
  category: "coordination",
  confidence: "candidate",
  sources,
  actors: [],
  tags: [],
  retracts: [],
  prevHash: null,
  seq: 0,
  contentHash: `hash-${id}`,
  ...extra,
});
const src = (opts) => ({
  url: "https://example.com/x",
  domain: "example.com",
  title: "t",
  fetchedAt: "2026-01-01T00:00:00Z",
  rawExcerpt: "",
  ...opts,
});

// ---- independence ---------------------------------------------------------

{
  const a = ev("a", [src({ canonicalDomain: "arxiv.org", sourceTier: "primary" })]);
  const b = ev("b", [src({ canonicalDomain: "krebsonsecurity.com", sourceTier: "primary-trade" })]);
  assert.equal(independentSources(a, b), true, "different publishers, no identifier");
  assert.equal(independentSources(b, a), true, "symmetric");
}
{
  const fp = { arxivId: "2401.99999" };
  const a = ev("a", [src({ canonicalDomain: "arxiv.org", fingerprints: fp })]);
  const b = ev("b", [src({ canonicalDomain: "theregister.com", fingerprints: fp })]);
  assert.equal(independentSources(a, b), false, "a shared identifier is one report, even across publishers");
}
{
  const a = ev("a", [src({ canonicalDomain: "krebsonsecurity.com", sourceTier: "primary-trade" })]);
  const b = ev("b", [src({ canonicalDomain: "news.google.com", sourceTier: "aggregator-drop" })]);
  assert.equal(independentSources(a, b), false, "aggregator-drop peers are ignored");
}
{
  const a = ev("a", [src({ canonicalDomain: "arxiv.org" })]);
  const b = ev("b", [src({ canonicalDomain: "arxiv.org" })]);
  assert.equal(independentSources(a, b), false, "one publisher is not two sources");
}
{
  // One publisher on two subdomains — the pair found in the register on
  // 2026-12-02, counted as independent under the old canonical-domain test.
  const a = ev("a", [src({ canonicalDomain: "emwap.eastmoney.com" })]);
  const b = ev("b", [src({ canonicalDomain: "wap.eastmoney.com" })]);
  assert.equal(independentSources(a, b), false, "subdomains of one publisher");
  assert.equal(registrableDomain("emwap.eastmoney.com"), "eastmoney.com");
  assert.equal(registrableDomain("finance.sina.com.cn"), "sina.com.cn");
  assert.equal(registrableDomain("news.bbc.co.uk"), "bbc.co.uk");
  assert.equal(registrableDomain("arxiv.org"), "arxiv.org");
}
{
  // Two items from one aggregator. The old cross-file rule let these confirm
  // each other on two shared actors; nothing shows they are independent.
  const a = ev("a", [src({ url: "https://news.google.com/rss/articles/A", canonicalDomain: "news.google.com" })]);
  const b = ev("b", [src({ url: "https://news.google.com/rss/articles/B", canonicalDomain: "news.google.com" })]);
  assert.equal(independentSources(a, b), false, "same aggregator, distinct URLs");
}
{
  const state = (d) => src({ canonicalDomain: d, sourceTier: "state-affiliated" });
  assert.equal(independentSources(ev("a", [state("xinhuanet.com")]), ev("b", [state("chinadaily.com.cn")])), false, "two state outlets");
  assert.equal(independentSources(ev("a", [state("xinhuanet.com")]), ev("b", [src({ canonicalDomain: "reuters.com" })])), true, "state + independent");
}
{
  const a = ev("a", []);
  const b = ev("b", [src({ canonicalDomain: "arxiv.org" })]);
  assert.equal(independentSources(a, b), false, "no sources, no corroboration");
}
{
  const e = ev("e", [
    src({ canonicalDomain: "arxiv.org", sourceTier: "primary" }),
    src({ canonicalDomain: "news.google.com", sourceTier: "aggregator-drop" }),
  ]);
  assert.deepEqual(eventDomains(e).map((d) => d.canonical), ["arxiv.org"], "aggregator-drop stripped");
}

// ---- same event ---------------------------------------------------------

assert.equal(normalizeActor("OpenAI project"), "openai");
assert.equal(normalizeActor("Hugging Face"), "hugging face");
assert.equal(normalizeActor("Anthropic Labs"), "anthropic");

// A register in which Anthropic and Claude are everywhere, as they are.
const background = Array.from({ length: 400 }, (_, i) => ({
  actors: i % 2 ? ["Anthropic", "Claude"] : ["OpenAI", `Lab ${i}`],
}));

// Two reports of one launch, from two publishers.
const duetA = ev("duetA", [src({ canonicalDomain: "9to5google.com" })], {
  title: "Anthropic Launches Claude Duet Proactive AI Agent",
  summary: "Anthropic released Claude Duet, an always-on personal agent that watches calendars and inboxes and acts before being asked.",
  actors: ["Anthropic", "Claude", "Claude Duet"],
});
const duetB = ev("duetB", [src({ canonicalDomain: "courthousenews.com" })], {
  title: "Anthropic Unveils Claude Duet Personal AI Agent",
  summary: "Claude Duet is a proactive personal agent from Anthropic that monitors calendars and inboxes and takes actions on its own.",
  actors: ["Anthropic", "Claude Duet"],
  civilizationId: "another-file",
});
const ctx = corroborationContext([...background, duetA, duetB]);
assert.ok(contentSimilarity(duetA, duetB) >= MIN_CONTENT_SIMILARITY, "the two reports overlap in wording");
assert.equal(sameEvent(duetA, duetB, ctx), true, "distinctive actor + overlapping wording");
assert.equal(corroborates(duetA, duetB, ctx), true, "independent and the same event, across files");

// Two unrelated Anthropic stories sharing only the ubiquitous pair. Under
// the old cross-file rule, "Anthropic + Claude" was two shared actors.
const lawsuit = ev("lawsuit", [src({ canonicalDomain: "reuters.com" })], {
  title: "Music publishers sue Anthropic over song lyrics in training data",
  summary: "A group of music publishers filed suit in federal court alleging Claude reproduces copyrighted lyrics.",
  actors: ["Anthropic", "Claude", "Music publishers"],
});
const ctx2 = corroborationContext([...background, duetA, lawsuit]);
assert.equal(corroborates(duetA, lawsuit, ctx2), false, "ubiquitous actors do not make one event");

// The pair that exposed the old within-file rule: a benchmark paper
// "confirmed" by a model announcement because both were filed together.
const foresight = ev("foresight", [src({ canonicalDomain: "arxiv.org" })], {
  title: "FORESIGHT-9 benchmark introduced for prospective evaluation of adaptive agents",
  summary: "Researchers propose FORESIGHT-9, a benchmark that scores agents on predictions resolved after submission.",
  actors: ["FORESIGHT-9 authors"],
  civilizationId: "foresight-9",
});
const gpt = ev("gpt", [src({ canonicalDomain: "openai.com" })], {
  title: "OpenAI previews GPT-5.6 Sol with stronger coding and science",
  summary: "OpenAI previewed GPT-5.6 Sol, reporting gains on coding and scientific reasoning evaluations.",
  actors: ["OpenAI"],
  civilizationId: "foresight-9",
});
const ctx3 = corroborationContext([...background, foresight, gpt]);
assert.equal(independentSources(foresight, gpt), true, "they are independent sources");
assert.equal(corroborates(foresight, gpt, ctx3), false, "but not the same event — the file is not evidence");

// A distinctive actor in common is not enough on its own: the astra case,
// where one product name appeared in an unrelated story.
const astra = ev("astra", [src({ canonicalDomain: "techcrunch.com" })], {
  title: "OpenAI previews Astra model with strong offensive security results",
  summary: "OpenAI's Astra preview found and exploited vulnerabilities in a controlled range faster than human teams.",
  actors: ["OpenAI", "Astra"],
});
const gemini = ev("gemini", [src({ canonicalDomain: "qbitai.com" })], {
  title: "Google releases Gemini 4 at half the price",
  summary: "Google cut prices for Gemini 4 and published comparisons against Astra and Claude on reasoning tasks.",
  actors: ["Google", "Gemini 4", "Astra"],
});
const ctx4 = corroborationContext([...background, astra, gemini]);
assert.equal(corroborates(astra, gemini, ctx4), false, "a shared name in different stories");

console.log("corroborate.test: ALL PASS");
