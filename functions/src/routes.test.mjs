// Classification routing: concurrency, benching, cooldowns, the paid gate.
// fetch is replaced with a scripted fake; nothing leaves the machine.
//
// Usage: node functions/src/routes.test.mjs

import assert from "node:assert/strict";
import {
  buildRoutes,
  classifyBatch,
  cooldownFor,
  classifyFailure,
  HttpError,
  retryAtFrom,
  wasJudged,
  parseOutputsDetailed,
  BATCH_SIZE,
} from "../lib-modules/classify.js";

const cand = (i) => ({
  sourceId: "s",
  sourceName: "s",
  url: `https://example.org/${i}`,
  title: `item ${i}`,
  excerpt: `excerpt ${i}`,
  publishedAt: "2026-12-02T00:00:00Z",
  domain: "example.org",
});
const items = (n) => Array.from({ length: n }, (_, i) => cand(i));

// A drop that echoes which item it judged, so pairing can be checked.
const answerFor = (body) => {
  const msg = JSON.parse(body).messages[1].content;
  const list = JSON.parse(msg.slice(msg.indexOf("ITEMS:\n") + 7));
  return JSON.stringify({ items: list.map((x) => ({ keep: false, reason: `judged ${x.title}` })) });
};
const ok = (body, extra = {}) =>
  new Response(JSON.stringify({ choices: [{ message: { content: answerFor(body) } }], usage: { total_tokens: 100 }, ...extra }), { status: 200 });
const abort = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withFetch(script, fn) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = init.body;
    const model = JSON.parse(body).model;
    calls.push({ url, model });
    return script({ url, model, body, n: calls.length });
  };
  return fn(calls).finally(() => (globalThis.fetch = real));
}

const free = buildRoutes({ openRouterKey: "k", models: ["a:free", "b:free"] });

// 1. Out-of-order completion never shifts a pairing.
await withFetch(
  async ({ body }) => {
    // Earlier batches answer slower than later ones.
    const first = JSON.parse(JSON.parse(body).messages[1].content.split("ITEMS:\n")[1])[0].title;
    const n = Number(first.split(" ")[1]);
    await sleep(n === 0 ? 60 : 5);
    return ok(body);
  },
  async () => {
    const list = items(BATCH_SIZE * 3);
    const r = await classifyBatch(list, { routes: free });
    assert.equal(r.outputs.length, list.length);
    r.outputs.forEach((o, i) => assert.equal(o.reason, `judged item ${i}`, `position ${i}`));
    assert.equal(r.routesUsed["a:free"], 3);
  },
);

// 2. One timeout does not bench a route; a second does.
await withFetch(
  async ({ model, n, body }) => {
    if (model === "a:free" && n <= 2) throw abort();
    return ok(body);
  },
  async (calls) => {
    // One batch at a time to make the sequence deterministic.
    const r = await classifyBatch(items(BATCH_SIZE), { routes: free });
    assert.equal(r.benched["a:free"], undefined, "first timeout only strikes");
    assert.equal(r.classifierModel, "b:free");
    const r2 = await classifyBatch(items(BATCH_SIZE * 2), { routes: free });
    // strikes are per scan, so a:free times out once (call 2), answers after
    assert.ok(r2.outputs.every(wasJudged));
    assert.ok(calls.length >= 3);
  },
);
await withFetch(
  async ({ model, body }) => (model === "a:free" ? Promise.reject(abort()) : ok(body)),
  async () => {
    const r = await classifyBatch(items(BATCH_SIZE * 4), { routes: free });
    assert.match(r.benched["a:free"], /timed out/, "second timeout benches");
    assert.ok(r.outputs.every(wasJudged));
  },
);

// 3. A 429 that names its reset carries a cooldown; a bare 429 does not.
{
  const now = Date.parse("2026-12-02T21:00:00Z");
  const reset = new HttpError("openrouter", 429, "quota", now + 3600_000);
  assert.equal(cooldownFor(classifyFailure(reset), now), now + 3600_000);
  assert.equal(cooldownFor(classifyFailure(new HttpError("openrouter", 429, "busy", null)), now), null);
  assert.equal(cooldownFor(classifyFailure(abort()), now), null, "timeouts never outlive the scan");
  assert.ok(cooldownFor(classifyFailure(new HttpError("openrouter", 404, "gone", null)), now) > now);
  const h = new Headers({ "x-ratelimit-reset": String(now + 5000) });
  assert.equal(retryAtFrom(h, now), now + 5000);
  assert.equal(retryAtFrom(new Headers({ "retry-after": "30" }), now), now + 30_000);
}
await withFetch(
  async ({ model, body }) =>
    model === "a:free"
      ? new Response("daily limit", { status: 429, headers: { "x-ratelimit-reset": String(Date.now() + 3600_000) } })
      : ok(body),
  async () => {
    const r = await classifyBatch(items(BATCH_SIZE * 2), { routes: free });
    assert.ok(r.cooldowns["a:free"]?.until > Date.now(), "cooldown recorded");
    assert.equal(r.benched["a:free"], "rate-limited");
  },
);

// 4. A cooldown carried in skips the route without a call.
await withFetch(
  async ({ body }) => ok(body),
  async (calls) => {
    const r = await classifyBatch(items(BATCH_SIZE), {
      routes: free,
      cooldowns: { "a:free": { until: Date.now() + 60_000, reason: "rate-limited" } },
    });
    assert.ok(calls.every((c) => c.model === "b:free"));
    assert.match(r.benched["a:free"], /^cooling down/);
  },
);

// 5. The paid route answers only batches holding an aged item.
const withPaid = buildRoutes({ openRouterKey: "k", models: ["a:free"], backstopKey: "paid-key" });
assert.equal(withPaid.at(-1).paid, true);
await withFetch(
  async ({ model, body }) => (model === "a:free" ? new Response("busy", { status: 429 }) : ok(body)),
  async (calls) => {
    const list = items(BATCH_SIZE * 2);
    const eligible = list.map((_, i) => i === BATCH_SIZE + 3); // only the second batch
    const r = await classifyBatch(list, { routes: withPaid, paidEligible: eligible });
    assert.equal(r.paidBatches, 1);
    assert.ok(r.outputs.slice(0, BATCH_SIZE).every((o) => !wasJudged(o)), "young batch stays unjudged");
    assert.ok(r.outputs.slice(BATCH_SIZE).every(wasJudged), "aged batch judged by paid");
    assert.equal(calls.filter((c) => c.model === "google/gemma-4-26b-a4b-it").length, 1);
  },
);

// 6. Cloudflare route: its own URL, no json_object mode.
{
  const r = buildRoutes({ openRouterKey: "k", models: [], cloudflare: { accountId: "acct", token: "t" } });
  assert.equal(r.length, 1);
  assert.match(r[0].url, /accounts\/acct\/ai\/v1\/chat\/completions$/);
  assert.equal(r[0].jsonMode, false);
  assert.equal(r[0].paid, false);
}

// 7. The deadline defers what is left as unjudged, preserving length.
await withFetch(
  async ({ body }) => ok(body),
  async () => {
    let t = 0;
    const r = await classifyBatch(items(BATCH_SIZE * 4), { routes: free, now: () => (t += 200_000) });
    assert.equal(r.outputs.length, BATCH_SIZE * 4);
    assert.ok(r.batchesDeferred > 0);
    assert.ok(r.outputs.some((o) => !wasJudged(o)));
  },
);

// 8. The compact rejection form validates as a judgment.
{
  const { outputs, valid } = parseOutputsDetailed(
    JSON.stringify({ items: [{ keep: false, reason: "vendor news" }, { keep: false, reason: "opinion" }] }),
    2,
  );
  assert.equal(valid, 2);
  assert.ok(outputs.every(wasJudged));
  assert.equal(outputs[0].reason, "vendor news");
}

// 9. Two calls caught in one stall are one strike, not two.
await withFetch(
  async ({ model, n, body }) => {
    if (model === "a:free" && n <= 2) {
      await sleep(20);
      throw abort();
    }
    return ok(body);
  },
  async () => {
    const r = await classifyBatch(items(BATCH_SIZE * 6), { routes: free });
    assert.equal(r.benched["a:free"], undefined, "one shared stall does not bench");
    assert.ok((r.routesUsed["a:free"] ?? 0) > 0, "a:free answers after the stall");
  },
);

// 10. A keep without the fields an entry needs is not a judgment.
{
  const { outputs, valid } = parseOutputsDetailed(
    JSON.stringify({ items: [{ keep: true, reason: "agent swarm marketplace" }, { keep: false, reason: "no" }] }),
    2,
  );
  assert.equal(valid, 1);
  assert.equal(wasJudged(outputs[0]), false, "incomplete keep stays unseen");
  assert.match(outputs[0].reason, /missing category, civilizationHint, title, summary/);
  assert.throws(() => parseOutputsDetailed(JSON.stringify({ items: [{ keep: true }] }), 1), /none of 1 items validated/);
}

// 11. The Cloudflare route carries an output budget; OpenRouter routes do not.
{
  const [cf] = buildRoutes({ openRouterKey: "k", models: [], cloudflare: { accountId: "a", token: "t" } });
  assert.equal(cf.extra.max_completion_tokens, 4096);
  assert.equal(cf.extra.chat_template_kwargs.enable_thinking, false);
  assert.equal(free[0].extra, undefined);
}

console.log("routes.test: ALL PASS");
