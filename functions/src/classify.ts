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
// does not fit is deferred unseen, never dropped.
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

Output a STRICT JSON object with one key, "items", holding an array with one object per input item, in the same order:
{"items": [
  {
    "keep": true|false,
    "category": "coordination"|"security"|"community"|"speculative"|null,
    "civilizationHint": "<slug>"|null,
    "civilizationName": "<the same grouping, written for a reader>"|null,
    "actors": ["Every named entity in the story — orgs, products, projects, named individuals. Include ALL of them, not just the primary. Corroboration across coverage of the same incident depends on this list being complete: an OpenAI-plus-Hugging-Face story must list BOTH orgs, not just one. Include named researchers when the piece identifies them. Aim for 2-6 actors on any story about an event; a single-actor list is usually a signal you missed an entity."],
    "tags": ["short", "descriptive"],
    "title": "Rewritten neutral title, <=100 chars"|null,
    "summary": "2 factual sentences about what happened."|null,
    "reason": "One-sentence justification for keep/drop."
  }
]}`;

export interface ClassifyResult {
  outputs: ClassificationOutput[];
  llmCalls: number;
  tokensUsed: number;
  errors: string[];
  /**
   * Which model actually answered, or null when every model in the chain
   * refused. This is the difference between "a quiet news day" and "the
   * classifier is down", and without it the two look identical from
   * outside: both are a scan that promoted nothing.
   */
  classifierModel: string | null;
  /** Batches abandoned at the deadline; they are seen again next scan. */
  batchesDeferred: number;
  /**
   * Models taken out of the chain for the rest of this scan, and why. A
   * model that returns 404, a 429 from an exhausted shared pool, a timeout,
   * or an answer that cannot be used will do the same on the next batch a
   * few seconds later. Retrying it cost one call per batch for nothing, and
   * a timeout cost 45 of the 300 seconds the scan has — by December four
   * batches times five models was twenty calls a scan, nearly all wasted.
   */
  benched: Record<string, string>;
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { total_tokens?: number };
  error?: { message?: string };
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

/** Whether a model actually judged this item, keep or drop. */
export function wasJudged(o: { reason?: string | null }): boolean {
  const r = o.reason ?? "";
  return !r.startsWith(UNANSWERED) && !r.startsWith(NOT_RETURNED);
}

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

async function callOpenRouter(
  candidates: Candidate[],
  apiKey: string,
  model: string,
  establishedCivs: string[],
): Promise<{ raw: string; tokens: number }> {
  const civLine = establishedCivs.length
    ? `ESTABLISHED CIVILIZATIONS (reuse when applicable, sorted by activity):\n${establishedCivs.slice(0, 60).join(", ")}\n\n`
    : "";
  const userMessage =
    civLine +
    "ITEMS:\n" +
    JSON.stringify(
      candidates.map((c) => ({ title: c.title, url: c.url, excerpt: c.excerpt.slice(0, 800) })),
    );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        "http-referer": "https://agentcivilizations.org",
        "x-title": "Agent Civilizations",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMessage },
        ],
        temperature: 0.1,
        response_format: { type: "json_object" },
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenRouter ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as OpenRouterResponse;
    if (json.error) throw new Error(`OpenRouter error: ${json.error.message}`);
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
    valid++;
    const out = p.data;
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

function benchReason(err: unknown): string | null {
  if (err instanceof UnusableAnswer) return `unusable answer: ${err.message}`;
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (/OpenRouter 404/.test(msg)) return "no longer available";
  if (/OpenRouter 429/.test(msg)) return "rate-limited";
  if (name === "AbortError" || /aborted/i.test(msg)) return `timed out after ${CALL_TIMEOUT_MS / 1000}s`;
  return null;
}

export async function classifyBatch(
  candidates: Candidate[],
  opts: { apiKey: string; models: string[]; establishedCivs?: string[] },
): Promise<ClassifyResult> {
  const limited = candidates.slice(0, MAX_CANDIDATES_PER_SCAN);
  const batches: Candidate[][] = [];
  for (let i = 0; i < limited.length; i += BATCH_SIZE) {
    batches.push(limited.slice(i, i + BATCH_SIZE));
  }

  let llmCalls = 0;
  let tokensUsed = 0;
  const outputs: ClassificationOutput[] = [];
  const startedAt = Date.now();
  let classifierModel: string | null = null;
  let batchesDeferred = 0;
  const errors: string[] = [];

  const benched: Record<string, string> = {};

  for (const batch of batches) {
    // Stop starting batches with time left to write the result. A batch
    // skipped now is seen again next scan; a scan killed mid-flight
    // records nothing, which is how eight hours of silence went unnoticed.
    if (Date.now() - startedAt > CLASSIFY_DEADLINE_MS) {
      batchesDeferred++;
      continue;
    }
    let done = false;
    const batchErrors: string[] = [];
    for (const model of opts.models) {
      if (benched[model]) continue;
      // Also here: the chain is only a fallback if trying all of it still
      // fits inside the budget.
      if (Date.now() - startedAt > CLASSIFY_DEADLINE_MS) break;
      try {
        const { raw, tokens } = await callOpenRouter(
          batch,
          opts.apiKey,
          model,
          opts.establishedCivs ?? [],
        );
        llmCalls++;
        tokensUsed += tokens;
        outputs.push(...parseOutputsDetailed(raw, batch.length).outputs);
        classifierModel = model;
        done = true;
        break;
      } catch (err) {
        llmCalls++;
        const msg = `${model}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        batchErrors.push(msg.slice(0, 120));
        const why = benchReason(err);
        if (why) benched[model] = why;
      }
    }
    if (!done) {
      const sidelined = Object.entries(benched).map(([m, w]) => `${m.split("/").pop()} ${w}`);
      const reason = [...sidelined, ...batchErrors].join("; ") || "no model left to try";
      for (let i = 0; i < batch.length; i++) {
        outputs.push(blank(`${UNANSWERED}: ${reason}`.slice(0, 500)));
      }
    }
  }

  return { outputs, llmCalls, tokensUsed, errors, classifierModel, batchesDeferred, benched };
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
    models.map(async (model): Promise<ProbeResult> => {
      const t0 = Date.now();
      try {
        const { raw } = await callOpenRouter(items, apiKey, model, []);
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
          detail: "",
        };
      } catch (err) {
        const why = benchReason(err) ?? "error";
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
