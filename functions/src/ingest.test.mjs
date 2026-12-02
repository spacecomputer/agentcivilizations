// Feed parsing tests.
//
// Usage: node functions/src/ingest.test.mjs

import assert from "node:assert/strict";
import { candidatesFromFeed } from "../lib-modules/ingest.js";

const source = { kind: "rss", id: "google-news-test", name: "Google News (test)", url: "https://news.google.com/rss/search?q=x" };

// A Google News item: the link is Google's, and <source url> is the
// publisher's HOMEPAGE. Until 2026-12-02 that homepage was stored as the
// article's canonicalUrl, for 671 entries.
const gnews = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item>
  <title>Agents breach a test network - Example News</title>
  <link>https://news.google.com/rss/articles/CBMiExampleToken?oc=5</link>
  <pubDate>Tue, 02 Dec 2026 10:00:00 GMT</pubDate>
  <description>An example item.</description>
  <source url="https://www.example-news.com">Example News</source>
</item></channel></rss>`;
const [g] = candidatesFromFeed(source, gnews);
assert.equal(g.url, "https://news.google.com/rss/articles/CBMiExampleToken?oc=5", "the article link is Google's");
assert.equal(g.canonicalDomain, "example-news.com", "the publisher is recorded");
assert.equal(g.canonicalUrl, undefined, "a homepage is not the article's canonical URL");

// An ordinary publisher feed is untouched.
const plain = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item><title>Release 2.0</title><link>https://example.org/blog/release-2</link>
<pubDate>Tue, 02 Dec 2026 10:00:00 GMT</pubDate><description>d</description></item>
</channel></rss>`;
const [p] = candidatesFromFeed({ ...source, id: "plain", url: "https://example.org/feed" }, plain);
assert.equal(p.url, "https://example.org/blog/release-2");
assert.equal(p.canonicalUrl, undefined);
assert.equal(p.canonicalDomain, undefined, "no <source>, nothing inferred");

console.log("ingest.test: ALL PASS");
