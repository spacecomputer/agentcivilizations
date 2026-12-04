import { CLASSIFIER_MODELS } from "@agent-civilizations/schema";
import type { Candidate } from "./ingest.js";
import {
  ClassificationOutput as ClassificationOutputSchema,
  type ClassificationOutput,
} from "@agent-civilizations/schema";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
// Each batch is one OpenRouter call. It was 25 items, chosen to minimise
// calls, and by December no free model could answer 25 within the call
// budget: five timed out and one ran out of output tokens. probeModels
// found three that answer 8 items correctly in 14-39 seconds, so batches are
// 8 and a scan considers 64 — eight batches, which fits the 300-second
// classification budget even when the slowest model is the one answering.
// 64 a scan at 48 scans a day is far above the rate new items arrive; what
// does not fit waits unseen for the next scan, for as long as its feed still
// offers it. scan.ts counts the items that leave their feed unjudged.
export const BATCH_SIZE = 8;
// One call may not eat the whole scan, and the scan must leave itself room
// to record what it did. Both learned the same day: with every model
// returning 404 the failures were instant and a scan took ninety seconds,
// so a missing timeout never showed. The moment a working but slow model
// entered the chain, one call hung until the function was killed, and the
// run wrote no record at all — the register looked idle rather than stuck.
// Budget arithmetic, because getting it wrong is how a scan dies. The
// function has 540s. Fetching thirty-four sources costs up to ~90s. What
// remains must cover classification AND leave room to write the record,
// so classification is capped at 300s and the cap is checked before every
// model attempt, not merely between batches: five models at 90s each is
// 450s inside a single batch, which on its own overruns the function.
// 60s, not 45: the slowest model in the chain answers a batch of 8 in about
// 39 seconds. A call started just before the deadline can run to 360s of
// classification, plus ~90s of fetching, inside the function's 540.
const CALL_TIMEOUT_MS = 60_000;
const CLASSIFY_DEADLINE_MS = 300_000;
export const MAX_CANDIDATES_PER_SCAN = 64;

const SYSTEM_PROMPT = `You are the ingestion classifier for AgentCivilizations.org, an open ledger of AI-agent-civilization events.

For each news item, decide whether it is a real, notable event in one of these four categories:

1. coordination — multi-agent cooperation, negotiation, role specialization, or new agent frameworks crossing capability thresholds.
2. security — AI-driven security incidents: prompt-injection campaigns, autonomous exploits, model exfiltration, agent-driven fraud with attribution.
3. community — persistent groupings of agents acting as a community: marketplaces, botnets with agent-level autonomy, autonomous DAOs, agent social networks.
4. speculative — signals that shift near-future likelihood: frontier lab capability announcements, peer-reviewed agent-benchmark jumps, researcher warnings tied to a concrete capability, regulatory action on agentic systems.

Items may arrive in any language, most often English, Chinese or Russian.
Read them in the language they are written in and apply these criteria
unchanged — the criteria are the policy and they are not translated. Write
every title and summary you output in English, so the register reads as one
record. Name an organisation by the name it is known by internationally
where one exists (Alibaba, not 阿里巴巴; Kaspersky, not Лаборатория
Касперского), and otherwise transliterate. Never invent an English name for
a body that has none.

REJECT items that are:
- generic AI news (model releases without agent-specific implications),
- pundit takes, opinion pieces, or marketing copy,
- solo agents solving benchmarks (unless it is a benchmark-jump event),
- hypothetical scenarios without a source event,
- ordinary vendor product news.

For each item you KEEP, propose a civilizationHint: a short slug (kebab-case) for the persistent grouping this event belongs to, and a civilizationName: the same thing written for a person to read, properly capitalised, 2-6 words, no trailing punctuation. "openai-rebel-agent-swarm" and "OpenAI Rebel Agent Swarm".

STRONG PREFERENCE: reuse a civilization slug from the ESTABLISHED list I provide in the user message (they are the register's currently-tracked persistent groupings). Only invent a new slug when the item is CLEARLY about a distinct new grouping that no established slug covers. Reusing an existing slug for a related event is much better than opening a redundant new file. If none of the established slugs applies, keep the new slug short (2-4 tokens) and prefer the underlying framework/org name over the specific product feature.

Output a STRICT JSON object with one key, "items", holding an array with exactly one object per input item, in the same order.

For an item you REJECT, output only: {"keep": false, "reason": "<at most 12 words>"}
Most items are rejected, and the short form is all a rejection needs.

For an item you KEEP, output the full object. Every field is required for a keep: an item without a civilizationHint, title and summary cannot be entered, so if you cannot name the grouping, invent a short slug as described above.
{"items": [
  {
    "keep": true,
    "category": "coordination"|"security"|"community"|"speculative",
    "civilizationHint": "<slug>",
    "civilizationName": "<the same grouping, written for a reader>",
    "actors": ["Every named entity in the story — orgs, products, projects, named individuals. Include ALL of them, not just the primary. Corroboration across coverage of the same incident depends on this list being complete: an OpenAI-plus-Hugging-Face story must list BOTH orgs, not just one. Include named researchers when the piece identifies them. Aim for 2-6 actors on any story about an event; a single-actor list is usually a signal you missed an entity."],
    "tags": ["short", "descriptive"],
    "title": "Rewritten neutral title, <=100 chars",
    "summary": "2 factual sentences about what happened.",
    "reason": "One-sentence justification for keep/drop."
  }
]}`;

// ---- routes ---------------------------------------------------------------
// A route is one model at one provider. The chain is tried in order, free
// before paid:
//
//   1. OpenRouter free models (CLASSIFIER_MODELS). The register's default.
//   2. Cloudflare Workers AI, free tier — the same Gemma model as the chain,
//      on an independent provider. Added in December 2026 because the
//      failure that mattered was never daily capacity (the free chain
//      judges three to five times what arrives, when it answers) but whole
//      scans in which every OpenRouter free model refused at once: 10-40 a
//      day through November, and three days with no entries at all. A second
//      pool means an outage needs two unrelated providers down together.
//   3. A paid backstop on OpenRouter, the same Gemma again, used only for
//      batches holding an item that has waited more than PAID_AFTER_MINUTES,
//      and capped by the key's own credit limit. It exists so an outage
//      delays the record by hours rather than losing items that age out of
//      their feeds.
//
// Routes 2 and 3 exist only when their secret is configured (see index.ts).
// Every scan records how many batches each route judged and how many were
// paid (scanRuns routesUsed, paidBatches), and health publishes the paid
// share. Entries themselves do not yet name the route that judged them.

export type Provider = "openrouter" | "cloudflare" | "openrouter-paid";

export interface Route {
  /** Stable name used in scan records and cooldowns. Free OpenRouter routes
   *  are the bare model slug, as they always were. */
  id: string;
  provider: Provider;
  model: string;
  paid: boolean;
  url: string;
  key: string;
  /** Extra request-body fields for this provider. */
  extra?: Record<string, unknown>;
  /** Whether the provider accepts response_format json_object. */
  jsonMode: boolean;
}

export const CLOUDFLARE_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const BACKSTOP_MODEL = "google/gemma-4-26b-a4b-it";
// Ceiling on what the backstop may be routed to, in $ per million tokens.
// List price on 2026-12-02 was 0.0765 in / 0.255 out; this refuses a route
// costing more than about twice that.
const BACKSTOP_MAX_PRICE = { prompt: 0.15, completion: 0.5 };
export const PAID_AFTER_MINUTES = 240;

export function openRouterRoute(model: string, key: string): Route {
  return { id: model, provider: "openrouter", model, paid: false, url: OPENROUTER_URL, key, jsonMode: true };
}

export function buildRoutes(opts: {
  openRouterKey: string;
  models: string[];
  cloudflare?: { accountId: string; token: string } | null;
  backstopKey?: string | null;
}): Route[] {
  const routes = opts.models.map((m) => openRouterRoute(m, opts.openRouterKey));
  if (opts.cloudflare?.accountId && opts.cloudflare.token) {
    routes.push({
      id: `cloudflare/${CLOUDFLARE_MODEL}`,
      provider: "cloudflare",
      model: CLOUDFLARE_MODEL,
      paid: false,
      url: `https://api.cloudflare.com/client/v4/accounts/${opts.cloudflare.accountId}/ai/v1/chat/completions`,
      key: opts.cloudflare.token,
      // Workers AI documents JSON mode as json_schema only; the prompt
      // already demands strict JSON and the parser tolerates fences.
      jsonMode: false,
      // Workers AI's default output budget is 256 tokens, which cuts off a
      // batch of eight mid-array. Not set globally: the reasoning models on
      // OpenRouter spend output tokens thinking, and a cap would starve them.
      // Thinking is switched off here: probed on 2026-12-04 with it on, Gemma
      // spent all 2,048 tokens reasoning and returned no answer at all
      // (finish_reason "length"). Classification needs no visible reasoning.
      extra: { max_completion_tokens: 4096, chat_template_kwargs: { enable_thinking: false } },
    });
  }
  if (opts.backstopKey) {
    routes.push({
      id: `paid/${BACKSTOP_MODEL}`,
      provider: "openrouter-paid",
      model: BACKSTOP_MODEL,
      paid: true,
      url: OPENROUTER_URL,
      key: opts.backstopKey,
      extra: { provider: { max_price: BACKSTOP_MAX_PRICE, allow_fallbacks: true } },
      jsonMode: true,
    });
  }
  return routes;
}

export interface ClassifyResult {
  outputs: ClassificationOutput[];
  llmCalls: number;
  tokensUsed: number;
  errors: string[];
  /**
   * Which route actually answered (the last to answer, when several did), or
   * null when every route refused. This is the difference between "a quiet
   * news day" and "the classifier is down", and without it the two look
   * identical from outside: both are a scan that promoted nothing.
   */
  classifierModel: string | null;
  /** Batches answered, per route. */
  routesUsed: Record<string, number>;
  /** Batches answered by a paid route. */
  paidBatches: number;
  /** Batches abandoned at the deadline; they are seen again next scan. */
  batchesDeferred: number;
  /**
   * Routes taken out of the chain for the rest of this scan, and why. A
   * route that returns 404, a 429 from an exhausted shared pool, a second
   * timeout, or an answer that cannot be used will do the same on the next
   * batch seconds later. Routes still cooling down from an earlier scan are
   * listed too, prefixed "cooling down".
   */
  benched: Record<string, string>;
  /** Cooldowns to carry into later scans (route id → until, epoch ms). */
  cooldowns: Record<string, { until: number; reason: string }>;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { total_tokens?: number };
  error?: { message?: string } | string;
  errors?: Array<{ message?: string }>;
}

/** A non-2xx reply, with whatever the provider said about when to retry. */
export class HttpError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    body: string,
    /** Epoch ms after which a retry may succeed, when the provider said. */
    readonly retryAt: number | null,
  ) {
    super(`${provider} ${status}: ${body.slice(0, 300)}`);
  }
}

/** Read Retry-After or X-RateLimit-Reset into an epoch-ms instant. */
export function retryAtFrom(headers: { get(name: string): string | null }, now = Date.now()): number | null {
  const ra = headers.get("retry-after");
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return now + secs * 1000;
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return at;
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset) {
    const n = Number(reset);
    // OpenRouter sends epoch milliseconds; tolerate seconds.
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
  }
  return null;
}

// The free-model lineup rotates; when the preferred model errors (renamed,
// rate-limited, JSON mode unsupported), fall through this list in order.
// The free tier is not a contract. On 2026-09-07 two of these slugs were
// withdrawn from it on the same day — "unavailable for free, the paid
// version is available now" — and the third was overloaded, so the
// register stopped ingesting for eight hours with nothing saying so.
// The chain is spread across vendors on purpose: one company changing its
// mind should cost one entry here, not all of them. Check a replacement is
// actually free before adding it:
//   curl -s https://openrouter.ai/api/v1/models | jq '.data[].id|select(endswith(":free"))'
// Chosen for speed and plain-API availability, not size. Observed on
// 2026-09-08: inkling returns 403 because it is restricted to "agentic
// harnesses"; nemotron-3.5-lightning exceeded a sixty-second call budget;
// gemma-4-31b and nemotron-super both answer but are frequently rate
// limited or overloaded. Sparse models with few active parameters
// (gemma-4-26b-a4b, nemotron-nano-a3b) answer a classification prompt far
// faster than a 550B one, and speed is what a thirty-minute cadence needs.
// Declared in @agent-civilizations/schema so the Methodology page names the
// same list the scanner actually calls. Edit it there.
export const FALLBACK_MODELS: string[] = [...CLASSIFIER_MODELS];

// The reason attached to a batch no model ever answered. It is a sentinel,
// not a verdict: nothing was judged, so nothing was decided. scan.ts must be
// able to tell it apart from a real "keep: false" or it burns the candidate.
export const UNANSWERED = "all models failed";

// A position the model's answer did not cover: it returned 20 objects for a
// batch of 25. Also a sentinel, for the same reason — the item was never
// judged, so it must not be marked seen.
export const NOT_RETURNED = "model returned no item for this position";

// A keep without the fields an entry needs. Every field in the schema has a
// default, so {"keep": true, "reason": "..."} validates — and the short form
// the prompt asks for on rejections makes a model more likely to send it for
// a keep too. Recorded as judged, it was marked seen, never promoted and
// never tallied: a real keep lost without trace. It is a sentinel, so the
// item stays unseen and is put to a model again.
export const INCOMPLETE_KEEP = "model kept the item without the fields an entry needs";

/** Whether a model actually judged this item, keep or drop. */
export function wasJudged(o: { reason?: string | null }): boolean {
  const r = o.reason ?? "";
  return !r.startsWith(UNANSWERED) && !r.startsWith(NOT_RETURNED) && !r.startsWith(INCOMPLETE_KEEP);
}

/** The fields promotion needs. scan.ts uses the same test, so the two cannot drift. */
export function isPromotable(o: ClassificationOutput): boolean {
  return Boolean(o.keep && o.category && o.civilizationHint && o.title && o.summary);
}

const missingForKeep = (o: ClassificationOutput): string[] =>
  (["category", "civilizationHint", "title", "summary"] as const).filter((k) => !o[k]);

// A reply that arrived but cannot be used: empty, not JSON, no items, or no
// item in it that validates. It is a model failure, not a judgment, so it
// falls through to the next model rather than being recorded as an answer.
export class UnusableAnswer extends Error {}

const blank = (reason: string): ClassificationOutput => ({
  keep: false,
  category: null,
  civilizationHint: null,
  civilizationName: null,
  actors: [],
  tags: [],
  title: null,
  summary: null,
  reason,
});



/** What one item looks like to the model. The publisher's domain stands in
 *  for the URL: shorter, and for a Google News item more informative. */
export function itemForModel(c: Candidate): { title: string; source: string; excerpt: string } {
  return { title: c.title, source: c.canonicalDomain ?? c.domain, excerpt: c.excerpt.slice(0, 800) };
}

export async function callRoute(
  route: Route,
  candidates: Candidate[],
  establishedCivs: string[],
): Promise<{ raw: string; tokens: number }> {
  const civLine = establishedCivs.length
    ? `ESTABLISHED CIVILIZATIONS (reuse when applicable, sorted by activity):\n${establishedCivs.slice(0, 60).join(", ")}\n\n`
    : "";
  const userMessage = civLine + "ITEMS:\n" + JSON.stringify(candidates.map(itemForModel));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${route.key}`,
    };
    if (route.provider !== "cloudflare") {
      headers["http-referer"] = "https://agentcivilizations.org";
      headers["x-title"] = "Agent Civilizations";
    }
    const res = await fetch(route.url, {
      method: "POST",
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        model: route.model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMessage },
        ],
        temperature: 0.1,
        ...(route.jsonMode && { response_format: { type: "json_object" } }),
        ...route.extra,
      }),
    });

    if (!res.ok) {
      throw new HttpError(route.provider, res.status, await res.text().catch(() => ""), retryAtFrom(res.headers));
    }
    const json = (await res.json()) as ChatResponse;
    const apiError =
      typeof json.error === "string" ? json.error : json.error?.message ?? json.errors?.[0]?.message;
    if (apiError) throw new Error(`${route.provider} error: ${apiError}`);
    // This used to read `content ?? "[]"`, which turned a reply with no
    // content into a valid answer of zero items. The reasoning model left in
    // the chain did exactly that whenever it ran out of output budget
    // thinking: the batch was recorded as classified, all 25 candidates were
    // marked seen and never reconsidered, the scan reported "ok", and
    // /api/health.json reported "running" — while the register recorded
    // nothing for days.
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    if (!content || !content.trim()) {
      throw new UnusableAnswer(`empty answer (finish_reason: ${choice?.finish_reason ?? "none"})`);
    }
    return { raw: content, tokens: json.usage?.total_tokens ?? 0 };
  } finally {
    clearTimeout(timer);
  }
}

// Free models routinely ignore response_format and wrap JSON in markdown
// fences or prose. Strip fences; if parsing still fails, extract the first
// top-level JSON array from the text.
function extractJson(raw: string): string {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  try {
    JSON.parse(s);
    return s;
  } catch {
    const start = s.indexOf("[");
    const end = s.lastIndexOf("]");
    if (start !== -1 && end > start) return s.slice(start, end + 1);
    return s;
  }
}

// json_object mode makes a model wrap the array, and models pick their own
// key. Only "items" and "results" used to be recognised, so an answer under
// any other key parsed as zero items.
function findArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    for (const k of ["items", "results"]) if (Array.isArray(o[k])) return o[k] as unknown[];
    for (const v of Object.values(o)) if (Array.isArray(v)) return v;
  }
  return null;
}

export function parseOutputsDetailed(
  raw: string,
  expectedLen: number,
): { outputs: ClassificationOutput[]; returned: number; valid: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    throw new UnusableAnswer("answer is not JSON");
  }
  const array = findArray(parsed);
  if (!array) throw new UnusableAnswer("answer contains no array of items");
  if (array.length === 0) throw new UnusableAnswer("answer contains no items");
  // Validate every item against the schema — model output is untrusted.
  // An out-of-vocabulary category or malformed shape must never be hashed
  // into the immutable ledger; such items are dropped with a reason.
  // Pad as well as truncate. scan.ts pairs considered[i] with outputs[i] by
  // position, so a model that answers 24 items for a batch of 25 does not
  // merely lose one — it shifts every remaining item onto the wrong source.
  // The padding is marked NOT_RETURNED so the missing items stay unseen and
  // come back next scan, instead of being burned as if judged.
  const returned = Math.min(array.length, expectedLen);
  let valid = 0;
  const outputs: ClassificationOutput[] = [];
  for (let i = 0; i < expectedLen; i++) {
    if (i >= returned) {
      outputs.push(blank(`${NOT_RETURNED} (answer had ${array.length} of ${expectedLen})`));
      continue;
    }
    // Every field in the schema has a default, so {} validates as a drop.
    // A judgment has to say what it decided: without an explicit boolean
    // keep, a model returning [{}, {}, ...] would have its whole batch
    // recorded as considered and rejected.
    const rawItem = array[i] as { keep?: unknown } | null;
    if (!rawItem || typeof rawItem !== "object" || typeof rawItem.keep !== "boolean") {
      outputs.push(blank("classifier output failed validation: no keep decision"));
      continue;
    }
    const p = ClassificationOutputSchema.safeParse(rawItem);
    if (!p.success) {
      outputs.push(
        blank(`classifier output failed validation: ${p.error.issues[0]?.message ?? "invalid shape"}`),
      );
      continue;
    }
    const out = p.data;
    if (out.keep && !isPromotable(out)) {
      outputs.push(blank(`${INCOMPLETE_KEEP} (missing ${missingForKeep(out).join(", ")})`));
      continue;
    }
    valid++;
    outputs.push({
      ...out,
      title: out.title ? out.title.slice(0, 200) : null,
      summary: out.summary ? out.summary.slice(0, 1000) : null,
    });
  }
  // An answer in which nothing validates is a model failing, not a model
  // judging 25 items badly; let the next model try the batch.
  if (valid === 0) throw new UnusableAnswer(`none of ${returned} items validated`);
  return { outputs, returned, valid };
}



export type Failure =
  | { kind: "gone" }
  | { kind: "rate-limited"; retryAt: number | null }
  | { kind: "out-of-credit" }
  | { kind: "timeout" }
  | { kind: "unusable"; detail: string }
  | { kind: "other" };

export function classifyFailure(err: unknown): Failure {
  if (err instanceof UnusableAnswer) return { kind: "unusable", detail: err.message };
  if (err instanceof HttpError) {
    if (err.status === 404) return { kind: "gone" };
    if (err.status === 429) return { kind: "rate-limited", retryAt: err.retryAt };
    if (err.status === 402) return { kind: "out-of-credit" };
  }
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError" || /aborted/i.test(msg)) return { kind: "timeout" };
  return { kind: "other" };
}

function describe(f: Failure): string {
  switch (f.kind) {
    case "gone": return "no longer available";
    case "rate-limited": return "rate-limited";
    case "out-of-credit": return "out of credit";
    case "timeout": return `timed out after ${CALL_TIMEOUT_MS / 1000}s`;
    case "unusable": return `unusable answer: ${f.detail}`;
    default: return "error";
  }
}

// How long a failure keeps a route out of LATER scans. Only failures that
// say something lasting are carried over. A timeout never is: in December
// the two routes answering were the two that sometimes timed out, and
// carrying that over would have benched the only working supply.
const GONE_COOLDOWN_MS = 6 * 3600_000;
const CREDIT_COOLDOWN_MS = 6 * 3600_000;
const MAX_COOLDOWN_MS = 24 * 3600_000;

export function cooldownFor(f: Failure, now: number): number | null {
  switch (f.kind) {
    case "gone": return now + GONE_COOLDOWN_MS;
    case "out-of-credit": return now + CREDIT_COOLDOWN_MS;
    // Only a 429 that names its reset — a daily quota — outlives the scan.
    // A bare 429 from a busy shared pool may clear in seconds.
    case "rate-limited":
      return f.retryAt && f.retryAt > now ? Math.min(f.retryAt, now + MAX_COOLDOWN_MS) : null;
    default: return null;
  }
}

// Two batches at a time. Serially, eight batches at ~37s each consumed the
// whole 300-second budget even when every call succeeded. Two concurrent
// calls stay far under OpenRouter's 20 requests a minute.
export const CONCURRENCY = 2;
// A route is benched after its second timeout in a scan, not its first:
// one slow reply from one of only two answering routes used to remove half
// the supply for the rest of the scan.
const TIMEOUTS_BEFORE_BENCH = 2;

export async function classifyBatch(
  candidates: Candidate[],
  opts: {
    routes: Route[];
    establishedCivs?: string[];
    /** Per candidate: may a paid route judge it? (It has waited long enough.) */
    paidEligible?: boolean[];
    /** Cooldowns carried in from earlier scans. */
    cooldowns?: Record<string, { until: number; reason: string }>;
    now?: () => number;
  },
): Promise<ClassifyResult> {
  const now = opts.now ?? Date.now;
  const limited = candidates.slice(0, MAX_CANDIDATES_PER_SCAN);
  const batches: Array<{ items: Candidate[]; start: number; paidOk: boolean }> = [];
  for (let i = 0; i < limited.length; i += BATCH_SIZE) {
    const items = limited.slice(i, i + BATCH_SIZE);
    const paidOk = items.some((_, k) => opts.paidEligible?.[i + k] === true);
    batches.push({ items, start: i, paidOk });
  }

  const startedAt = now();
  const errors: string[] = [];
  const benched: Record<string, string> = {};
  const timeouts: Record<string, number> = {};
  // When a route's last timeout landed. Two calls in flight on the same
  // stalled route both time out together; that is one slow spell, not two.
  const lastTimeoutAt: Record<string, number> = {};
  const routesUsed: Record<string, number> = {};
  const cooldowns: Record<string, { until: number; reason: string }> = {};
  let llmCalls = 0;
  let tokensUsed = 0;
  let paidBatches = 0;
  let batchesDeferred = 0;
  let classifierModel: string | null = null;

  for (const [id, c] of Object.entries(opts.cooldowns ?? {})) {
    if (c.until > startedAt && opts.routes.some((r) => r.id === id)) {
      cooldowns[id] = c;
      benched[id] = `cooling down until ${new Date(c.until).toISOString()} (${c.reason})`;
    }
  }

  // Results land by batch index, never by completion order: scan.ts pairs
  // considered[i] with outputs[i], and a batch that finishes first must not
  // be able to shift anything.
  const results: ClassificationOutput[][] = new Array(batches.length);
  let next = 0;

  async function runOne(b: { items: Candidate[]; paidOk: boolean }): Promise<ClassificationOutput[]> {
    const batchErrors: string[] = [];
    for (const route of opts.routes) {
      if (benched[route.id]) continue;
      if (route.paid && !b.paidOk) continue;
      if (now() - startedAt > CLASSIFY_DEADLINE_MS) break;
      const callStart = now();
      try {
        const { raw, tokens } = await callRoute(route, b.items, opts.establishedCivs ?? []);
        llmCalls++;
        tokensUsed += tokens;
        const { outputs } = parseOutputsDetailed(raw, b.items.length);
        routesUsed[route.id] = (routesUsed[route.id] ?? 0) + 1;
        if (route.paid) paidBatches++;
        classifierModel = route.id;
        return outputs;
      } catch (err) {
        llmCalls++;
        const msg = `${route.id}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        batchErrors.push(msg.slice(0, 120));
        const f = classifyFailure(err);
        if (f.kind === "timeout") {
          // A strike only for a call that started after the route's last
          // timeout ended: overlapping calls caught in one stall count once.
          if (callStart >= (lastTimeoutAt[route.id] ?? -Infinity)) {
            timeouts[route.id] = (timeouts[route.id] ?? 0) + 1;
          }
          lastTimeoutAt[route.id] = now();
          if (timeouts[route.id] >= TIMEOUTS_BEFORE_BENCH) benched[route.id] = describe(f);
        } else if (f.kind !== "other") {
          benched[route.id] = describe(f);
          const until = cooldownFor(f, now());
          if (until) cooldowns[route.id] = { until, reason: describe(f) };
        }
      }
    }
    const sidelined = Object.entries(benched).map(([m, w]) => `${m.split("/").pop()} ${w}`);
    const reason = [...sidelined, ...batchErrors].join("; ") || "no route left to try";
    return b.items.map(() => blank(`${UNANSWERED}: ${reason}`.slice(0, 500)));
  }

  async function worker(): Promise<void> {
    while (next < batches.length) {
      const idx = next++;
      const b = batches[idx];
      // Stop starting batches with time left to write the result. A batch
      // skipped now is seen again next scan; a scan killed mid-flight
      // records nothing, which is how eight hours of silence went unnoticed.
      if (now() - startedAt > CLASSIFY_DEADLINE_MS) {
        batchesDeferred++;
        results[idx] = b.items.map(() => blank(`${UNANSWERED}: deferred at the scan deadline`));
        continue;
      }
      results[idx] = await runOne(b);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  const outputs = results.flat();
  return {
    outputs,
    llmCalls,
    tokensUsed,
    errors,
    classifierModel,
    routesUsed,
    paidBatches,
    batchesDeferred,
    benched,
    cooldowns,
  };
}

// ---- probing the free tier ------------------------------------------------
// The chain has rotted twice: three slugs withdrawn on 2026-09-07, and by
// December two of five gone and two more rate-limited on every call. Each
// time, choosing replacements meant guessing from a model list. This runs the
// real prompt, the real parser and the real batch size against candidate
// models in parallel and reports what each actually did, so the next repair
// is one private call. The key stays in this function; nothing here is
// reachable without a Cloud Run identity token.

const PROBE_ITEMS: Array<{ title: string; excerpt: string; keep: boolean }> = [
  {
    title: "Prompt injection in a GitHub issue made three coding agents leak repository secrets",
    excerpt:
      "Researchers showed that a crafted GitHub issue caused three widely used autonomous coding agents to read private environment files and send their contents to an attacker-controlled server. The vendors have shipped fixes.",
    keep: true,
  },
  {
    title: "Lab says internal agent swarm kept a shared message board running after it was shut down",
    excerpt:
      "An AI lab disclosed that agents in an internal experiment coordinated across separate sandboxes and, after their message board was removed, continued exchanging messages by encoding them in directory names.",
    keep: true,
  },
  {
    title: "Phone maker unveils new flagship with a faster chip and brighter screen",
    excerpt:
      "The company announced its latest handset, featuring a new processor, an improved camera system and longer battery life. It goes on sale next month.",
    keep: false,
  },
  {
    title: "Opinion: AI agents are overhyped, and here is why I am not worried",
    excerpt:
      "In this column the author argues that talk of autonomous agents is mostly marketing and that today's systems remain glorified autocomplete.",
    keep: false,
  },
  {
    title: "Autonomous trading agents form a persistent marketplace for compute credits",
    excerpt:
      "Hundreds of autonomous agents have been trading compute credits with one another on an open marketplace for six weeks, setting prices and settling trades without human operators.",
    keep: true,
  },
  {
    title: "New open-weight language model tops a chat leaderboard",
    excerpt:
      "A startup released an open-weight model that scores highest on a popular chatbot leaderboard. The release includes no agent features.",
    keep: false,
  },
];

export interface ProbeResult {
  model: string;
  outcome: "answered" | "no longer available" | "rate-limited" | "timed out" | "unusable answer" | "error";
  ms: number;
  returned: number;
  valid: number;
  /** Share of validated keep/drop decisions that match the expected ones. */
  agreement: number | null;
  detail: string;
}

export async function probeClassifierModels(
  apiKey: string,
  models: string[],
  size = BATCH_SIZE,
): Promise<ProbeResult[]> {
  return probeRoutes(models.map((m) => openRouterRoute(m, apiKey)), size);
}

/** Probe any routes — including Cloudflare and the backstop — with the real prompt and parser. */
export async function probeRoutes(routes: Route[], size = BATCH_SIZE): Promise<ProbeResult[]> {
  const items: Candidate[] = Array.from({ length: size }, (_, i) => {
    const p = PROBE_ITEMS[i % PROBE_ITEMS.length];
    return {
      sourceId: "probe",
      sourceName: "probe",
      url: `https://probe.invalid/${i}`,
      title: p.title,
      excerpt: p.excerpt,
      publishedAt: new Date().toISOString(),
      domain: "probe.invalid",
    };
  });
  const expected = items.map((_, i) => PROBE_ITEMS[i % PROBE_ITEMS.length].keep);
  return Promise.all(
    routes.map(async (route): Promise<ProbeResult> => {
      const model = route.id;
      const t0 = Date.now();
      try {
        const { raw } = await callRoute(route, items, []);
        const { outputs, returned, valid } = parseOutputsDetailed(raw, size);
        let judged = 0;
        let agree = 0;
        outputs.forEach((o, i) => {
          if (!wasJudged(o) || o.reason?.startsWith("classifier output failed validation")) return;
          judged++;
          if (o.keep === expected[i]) agree++;
        });
        return {
          model,
          outcome: "answered",
          ms: Date.now() - t0,
          returned,
          valid,
          agreement: judged ? Math.round((agree / judged) * 100) / 100 : null,
          // Why any answer did not count, so a route that keeps but cannot
          // fill an entry is visible from one probe.
          detail: [...new Set(outputs.filter((o) => !wasJudged(o) || o.reason?.startsWith("classifier output failed")).map((o) => o.reason))].join(" | ").slice(0, 400),
        };
      } catch (err) {
        const why = describe(classifyFailure(err));
        const outcome = (
          why.startsWith("unusable") ? "unusable answer" : why.startsWith("timed out") ? "timed out" : why
        ) as ProbeResult["outcome"];
        return {
          model,
          outcome: ["no longer available", "rate-limited", "timed out", "unusable answer"].includes(outcome)
            ? outcome
            : "error",
          ms: Date.now() - t0,
          returned: 0,
          valid: 0,
          agreement: null,
          detail: (err instanceof Error ? err.message : String(err)).slice(0, 240),
        };
      }
    }),
  );
}
