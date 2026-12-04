// Daily counts behind the homepage activity strip.
// Usage: node functions/src/figures.test.mjs
import assert from "node:assert/strict";
import { dailyCounts, DAILY_DAYS } from "../lib-modules/reference.js";

const now = new Date("2026-12-04T18:00:00Z");
const ev = (recordedAt, category) => ({ recordedAt, category });
const d = dailyCounts(
  [
    ev("2026-12-04T01:00:00Z", "security"),
    ev("2026-12-04T23:59:00Z", "security"),
    ev("2026-12-03T12:00:00Z", "coordination"),
    ev("2026-09-06T12:00:00Z", "community"), // day 90 back: in the window
    ev("2026-09-05T12:00:00Z", "community"), // outside the window
  ],
  now,
);
assert.equal(d.length, DAILY_DAYS);
assert.equal(d.at(-1).day, "2026-12-04");
assert.equal(d.at(-1).security, 2);
assert.equal(d.at(-2).coordination, 1);
assert.equal(d[0].day, "2026-09-06");
assert.equal(d[0].community, 1);
assert.equal(d.reduce((s, x) => s + x.community, 0), 1, "older than the window is not counted");
console.log("figures.test: ALL PASS");
