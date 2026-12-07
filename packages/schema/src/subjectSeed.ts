// The reviewed seed list of subject names that mint WITHOUT a typed
// confirmation: well-known model, harness, vendor, evaluator and agency
// names only. A subject name is permanent clear text that no withdrawal
// can reach, so this list is deliberately short and conservative.
//
// Never put here: a threat actor, a victim, an individual's handle, or
// anything contested. Those need a typed `confirmSubject` (or the owner's
// private allowlist under private/). Compared with foldSubjectName.
//
// Invariants, pinned by subjectSeed.test.mjs: every entry matches
// SUBJECT_NAME_RE, is not person-like, and is unique by subjectSkeleton.
//
// REVIEW STATUS: drafted for the owner. The owner (and counsel, for the
// confirmation wording) reviews this list before the first production
// subject is minted; adding or removing an entry is a normal code change
// and does not touch the hashed format.

export const SUBJECT_SEED: readonly string[] = [
  // Models and model families
  "GPT-4",
  "GPT-4o",
  "GPT-5",
  "Claude",
  "Claude 3.5 Sonnet",
  "Claude Opus 4",
  "Claude Sonnet 4",
  "Gemini",
  "Gemini 2.5 Pro",
  "Llama 3",
  "Mistral Large",
  "DeepSeek-R1",
  "Grok",
  "Qwen",
  // Agent harnesses and products
  "Claude Code",
  "GitHub Copilot",
  "ChatGPT",
  "Cursor",
  "Devin",
  "OpenAI Codex",
  // Frameworks
  "LangChain",
  "AutoGPT",
  "Model Context Protocol",
  // Model and platform vendors
  "Anthropic",
  "OpenAI",
  "Google",
  "Google DeepMind",
  "Microsoft",
  "Meta",
  "Mistral AI",
  "xAI",
  "DeepSeek",
  "Alibaba Cloud",
  "Amazon Web Services",
  "NVIDIA",
  "Hugging Face",
  // Security vendors
  "CrowdStrike",
  "Mandiant",
  "Palo Alto Networks",
  // Evaluators
  "METR",
  "Apollo Research",
  "UK AI Security Institute",
  // Government bodies
  "CISA",
  "CERT-UA",
  "NCSC",
  "FBI",
  "Europol",
] as const;
