// arXiv adapter tests: the Query API and the RSS fallback must produce the
// same candidate for the same paper, down to the URL, because "already
// seen" is keyed by the exact URL.
//
// Usage: node functions/src/arxiv.test.mjs

import assert from "node:assert/strict";
import { parseArxivApi, parseArxivRss } from "../lib-modules/sources/arxiv.js";

const api = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2612.02456v1</id>
    <updated>2026-12-01T18:59:57Z</updated>
    <published>2026-12-01T18:59:57Z</published>
    <title>Agents That
      Negotiate</title>
    <summary>  We study agents. </summary>
    <author><name>Ada Example</name></author>
    <author><name>Bo Example</name></author>
    <arxiv:doi>10.1000/XYZ</arxiv:doi>
    <link href="https://arxiv.org/abs/2612.02456v1" rel="alternate" type="text/html"/>
    <arxiv:primary_category term="cs.MA"/>
  </entry>
</feed>`;

const rss = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>oai:arXiv.org:2612.00004v1</id>
    <title>An Older Submission</title>
    <summary>arXiv:2612.00004v1 Announce Type: new
Abstract: Older.</summary>
    <published>2026-12-02T00:00:00-05:00</published>
    <arxiv:announce_type>new</arxiv:announce_type>
    <dc:creator>Cy Example</dc:creator>
  </entry>
  <entry>
    <id>oai:arXiv.org:2612.02456v1</id>
    <title>Agents That Negotiate</title>
    <summary>arXiv:2612.02456v1 Announce Type: cross
Abstract: We study agents.</summary>
    <published>2026-12-02T00:00:00-05:00</published>
    <arxiv:announce_type>cross</arxiv:announce_type>
    <dc:creator>Ada Example, Bo Example</dc:creator>
  </entry>
  <entry>
    <id>oai:arXiv.org:2401.11111v3</id>
    <title>A Revision Of An Old Paper</title>
    <summary>arXiv:2401.11111v3 Announce Type: replace
Abstract: Old.</summary>
    <published>2026-12-02T00:00:00-05:00</published>
    <arxiv:announce_type>replace</arxiv:announce_type>
    <dc:creator>Di Example</dc:creator>
  </entry>
</feed>`;

const [a] = parseArxivApi(api, "arxiv", "arXiv");
assert.equal(a.url, "https://arxiv.org/abs/2612.02456v1");
assert.equal(a.title, "Agents That Negotiate");
assert.deepEqual(a.fingerprints, { arxivId: "2612.02456", doi: "10.1000/xyz" });
assert.match(a.excerpt, /^\[cs\.MA\] Agents That Negotiate — Authors: Ada Example, Bo Example — We study agents\.$/);

const r = parseArxivRss(rss, "arxiv", "arXiv", 100);
assert.equal(r.length, 2, "revisions of older papers are left out");
assert.equal(r[0].url, a.url, "same paper, same URL from either path");
assert.equal(r[0].fingerprints.arxivId, "2612.02456");
assert.equal(r[0].excerpt, "Agents That Negotiate — Authors: Ada Example, Bo Example — We study agents.", "the announce preamble is stripped");
assert.equal(r[1].url, "https://arxiv.org/abs/2612.00004v1", "newest first");
assert.equal(parseArxivRss(rss, "arxiv", "arXiv", 1).length, 1, "capped like the API");

console.log("arxiv.test: ALL PASS");
