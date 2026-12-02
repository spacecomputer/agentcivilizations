// Classifier answer handling — each case is a way the register stopped
// recording without saying so.
//
// Usage: node functions/src/classify.test.mjs

import assert from "node:assert/strict";
import {
  parseOutputsDetailed,
  wasJudged,
  UnusableAnswer,
  NOT_RETURNED,
  UNANSWERED,
} from "../lib-modules/classify.js";

const item = (keep) => ({
  keep,
  category: keep ? "security" : null,
  civilizationHint: keep ? "test-file" : null,
  civilizationName: keep ? "Test File" : null,
  actors: keep ? ["A", "B"] : [],
  tags: [],
  title: keep ? "A title" : null,
  summary: keep ? "Two sentences. About it." : null,
  reason: keep ? "in scope" : "generic news",
});

// An empty reply is a model failing, not a model answering with zero items.
// `content ?? "[]"` once made it the latter, and 25 candidates per batch
// were marked seen without being judged.
for (const raw of ["", "   ", "not json", "[]", '{"items": []}', '{"note": "nothing here"}']) {
  assert.throws(() => parseOutputsDetailed(raw, 3), UnusableAnswer, `should reject ${JSON.stringify(raw)}`);
}

// json_object mode makes models wrap the array under keys of their choosing.
const three = [item(true), item(false), item(false)];
for (const raw of [
  JSON.stringify(three),
  JSON.stringify({ items: three }),
  JSON.stringify({ classifications: three }),
  "```json\n" + JSON.stringify({ items: three }) + "\n```",
]) {
  const r = parseOutputsDetailed(raw, 3);
  assert.equal(r.returned, 3);
  assert.equal(r.valid, 3);
  assert.ok(r.outputs.every(wasJudged));
  assert.equal(r.outputs[0].keep, true);
}

// A short answer leaves the uncovered positions unjudged, so they stay
// unseen and come back next scan. They used to be burned.
const short = parseOutputsDetailed(JSON.stringify({ items: [item(true), item(false)] }), 5);
assert.equal(short.outputs.length, 5);
assert.equal(short.returned, 2);
assert.deepEqual(short.outputs.map(wasJudged), [true, true, false, false, false]);
assert.ok(short.outputs[4].reason.startsWith(NOT_RETURNED));

// Nothing usable in the answer: hand the batch to the next model.
assert.throws(() => parseOutputsDetailed(JSON.stringify({ items: [{}, {}] }), 2), UnusableAnswer);
assert.throws(() => parseOutputsDetailed(JSON.stringify({ items: ["yes", "no"] }), 2), UnusableAnswer);
assert.throws(
  () => parseOutputsDetailed(JSON.stringify({ items: [{ keep: true, category: "nonsense" }] }), 1),
  UnusableAnswer,
);

// One malformed item among real judgments is recorded as a judged drop,
// not a gap — retrying it forever would cost a slot every scan.
const mixed = parseOutputsDetailed(JSON.stringify({ items: [item(true), { keep: true, category: "nonsense" }] }), 2);
assert.equal(mixed.valid, 1);
assert.ok(wasJudged(mixed.outputs[1]));
assert.ok(mixed.outputs[1].reason.startsWith("classifier output failed validation"));

// The sentinels.
assert.equal(wasJudged({ reason: `${UNANSWERED}: gemma rate-limited` }), false);
assert.equal(wasJudged({ reason: `${NOT_RETURNED} (answer had 0 of 25)` }), false);
assert.equal(wasJudged({ reason: "duplicate coverage" }), true);
assert.equal(wasJudged({ reason: null }), true);

console.log("classify.test: ALL PASS");
