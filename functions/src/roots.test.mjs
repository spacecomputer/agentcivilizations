// Sealing guards. These reject before any database call, so no emulator is needed.
// Usage: node functions/src/roots.test.mjs
import assert from "node:assert/strict";
import { computeDailyRoot } from "../lib-modules/hashchain.js";

const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
for (const bad of [today, tomorrow, "2026-13-01x", "", "yesterday", "2026-1-1"]) {
  await assert.rejects(() => computeDailyRoot(bad), /refusing to seal/, `rejects "${bad}"`);
}
console.log("roots.test: ALL PASS");
