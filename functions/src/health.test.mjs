// Health window tests — the share of candidates no model judged.
//
// Usage: node functions/src/health.test.mjs

import assert from "node:assert/strict";
import { unclassifiedInWindow, DEGRADED_ABOVE_FRACTION } from "../lib-modules/health.js";

const now = Date.parse("2026-12-02T18:00:00Z");
const ago = (m) => new Date(now - m * 60_000).toISOString();

// Runs that record the count directly; old and unfinished runs are ignored.
let w = unclassifiedInWindow(
  [
    { finishedAt: ago(10), itemsConsidered: 100, itemsUnclassified: 75 },
    { finishedAt: ago(40), itemsConsidered: 100, itemsUnclassified: 25 },
    { finishedAt: ago(400), itemsConsidered: 100, itemsUnclassified: 100 },
    { startedAt: ago(5), status: "running" },
  ],
  now,
);
assert.deepEqual(w, { considered: 200, unclassified: 100 });

// The December shape, from a run recorded before the field existed: 70
// refused by every model, 30 padding from an empty answer. All unjudged,
// and the endpoint said "running".
w = unclassifiedInWindow(
  [
    {
      finishedAt: ago(20),
      itemsConsidered: 100,
      dropReasons: {
        'all models failed: google/gemma-4-26b-a4b-it:free: OpenRouter 429: {"e': 70,
        "classifier output failed validation: Required": 30,
      },
    },
  ],
  now,
);
assert.deepEqual(w, { considered: 100, unclassified: 100 });
assert.ok(w.unclassified / w.considered > DEGRADED_ABOVE_FRACTION);

// A genuinely quiet window: everything judged, nothing kept. Not a fault.
w = unclassifiedInWindow(
  [{ finishedAt: ago(20), itemsConsidered: 100, itemsUnclassified: 0, dropReasons: { "generic AI news": 100 } }],
  now,
);
assert.deepEqual(w, { considered: 100, unclassified: 0 });

// A run that considered nothing cannot implicate the classifier.
w = unclassifiedInWindow([{ finishedAt: ago(20), itemsConsidered: 0 }], now);
assert.deepEqual(w, { considered: 0, unclassified: 0 });

console.log("health.test: ALL PASS");
