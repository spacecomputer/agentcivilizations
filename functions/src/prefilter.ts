// Deterministic gates applied before the classifier. Only one exists: the
// arXiv lexicon, whose terms and reasoning live in @agent-civilizations/schema
// so the Methodology page prints the list this code applies.

import { ARXIV_LEXICON, ARXIV_LEXICON_VERSION } from "@agent-civilizations/schema";
import type { Candidate } from "./ingest.js";

const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whole words. A space or hyphen in a term matches any run of whitespace or
// any Unicode dash in the text ("red‑teaming" with U+2011, "prompt  injection").
const ARXIV_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${ARXIV_LEXICON.map((t) => escape(t).replace(/[ -]+/g, "[\\s\\p{Pd}]+")).join("|")})(?![\\p{L}\\p{N}])`,
  "iu",
);

/** The text the gate reads: title and abstract, nothing else. */
export const gateText = (c: Pick<Candidate, "title" | "excerpt" | "abstract">): string =>
  `${c.title} ${c.abstract ?? c.excerpt}`.normalize("NFKC");

export const isArxiv = (c: Pick<Candidate, "sourceId">): boolean => c.sourceId.startsWith("arxiv");

export interface Gated {
  candidate: Candidate;
  rule: string;
  version: string;
}

/** Split candidates into those the classifier should see and those a gate holds back. */
export function prefilter(candidates: Candidate[]): { pass: Candidate[]; held: Gated[] } {
  const pass: Candidate[] = [];
  const held: Gated[] = [];
  for (const c of candidates) {
    if (isArxiv(c) && !ARXIV_RE.test(gateText(c))) {
      held.push({ candidate: c, rule: "arxiv-lexicon", version: ARXIV_LEXICON_VERSION });
    } else {
      pass.push(c);
    }
  }
  return { pass, held };
}
