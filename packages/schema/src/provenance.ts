// checkMintable: the gate every ledger record passes before it is written.
//
// It walks the LEDGER preimage (not the events one) and the reveals that
// accompany it, and returns every violation it finds. The mint transaction
// throws if there is any. Nothing here reads or writes Firestore; the
// functions code passes in the record, the reveals and the mint request.
//
// What this can and cannot do. It can force a declaration: every field
// that holds content from outside the register must say where it came from
// (listed in `provenance`) or be declared `own` in the mint request, and a
// field cannot be both. It cannot check that a declaration is honest, and
// it cannot tell by itself that a victim name is not a person; the
// person-like check is a heuristic that demands an explicit confirmation.
//
// Commitments are recomputed by packages/verify (computeCommitment /
// verifyReveal), which uses WebCrypto and canonicalize. This package does
// not depend on verify, so the caller injects `verifyReveal`; without it
// the structural checks (a reveal exists for every commitment, names the
// same record, field and commitment) still run, and the recomputation is
// the caller's to do.

import { z } from "zod";
import type { LedgerKind } from "./ledgerPrimitives.js";
import { LEDGER_KINDS } from "./ledgerPrimitives.js";
import { REVEAL_SCHEMAS, SourcesReveal, VictimReveal, foldSubjectName, foldForMatch } from "./ledger.js";
import { SUBJECT_SEED } from "./subjectSeed.js";
import {
  SOURCEABLE_FIELDS,
  checkPreimageTypes,
  fieldSpec,
  preimageLeaves,
} from "./ledgerFields.js";
import {
  SOURCE_POLICY,
  getSourcePolicy,
  hostMatches,
  permittedUses,
  type SourcePolicyEntry,
} from "./sourcePolicy.js";

export const VIOLATION_CODES = [
  "unknown-field",
  "untyped-string",
  "bad-commitment",
  "unknown-source",
  "restricted-use",
  "licence-mismatch",
  "quote-too-long",
  "float-number",
  "source-host-mismatch",
  "missing-origin",
  "title-not-allowed",
  "attribution-not-emitted",
  "person-like-subject-name",
  "unvetted-subject-name",
  // Added beyond the briefed list: a field declared `own` and also listed
  // in provenance. The memo says own fields are NOT listed.
  "origin-conflict",
] as const;
export type ViolationCode = (typeof VIOLATION_CODES)[number];

export interface Violation {
  code: ViolationCode;
  path: string;
  detail: string;
}

/** A reveal as written to ledgerReveals/{hex}. */
export interface RevealInput {
  c: string;
  recordId: string;
  fieldPath: string;
  salt?: string;
  value: unknown;
  revealedAt?: string;
}

export interface MintRequest {
  /** Top-level sourceable fields the register wrote itself, e.g. ["/titleC"]. Declared outside the hash. */
  own?: readonly string[];
  /** The owner has looked at a person-like name and says it is not a natural person. */
  confirmNotPerson?: boolean;
  /**
   * The owner typed the subject's name back: it must equal
   * foldSubjectName(name), so a confirmation pasted into a draft for one
   * name approves no other. Required for every subject that is not on the
   * seed list (SUBJECT_SEED) or the owner's private allowlist, whatever its
   * kind: a subject name is permanent and can never be withdrawn. It says
   * the name is not a victim, not a natural person, not an individual's
   * handle and not a party that has not chosen to be named.
   */
  confirmSubject?: string;
  /**
   * @deprecated Ignored. A bare boolean approved any name pasted into a
   * draft; it is replaced by confirmSubject. Kept only so older callers compile.
   */
  confirmNotVictim?: boolean;
  /** The owner's private reviewed names, which need no confirmSubject (compared folded). */
  subjectAllowlist?: readonly string[];
  /** Recompute the commitment from the reveal (packages/verify verifyReveal). */
  verifyReveal?: (reveal: RevealInput) => boolean;
  /** Replace the source policy (tests). */
  policy?: readonly SourcePolicyEntry[];
}

export const MAX_QUOTE_WORDS = 25;
/** A named party's right of reply (template T5) is published up to this length. */
export const MAX_STATEMENT_WORDS = 300;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
export function wordCount(s: string): number {
  const t = s.replace(CJK, " X ").trim();
  return t === "" ? 0 : t.split(/\s+/).length;
}

/** Subject kinds that name an organisation or actor, and so could name a victim. */
export const ORG_LIKE_SUBJECT_KINDS: ReadonlySet<string> = new Set(["vendor", "government-body", "evaluator", "threat-actor"]);

// ---- person-like names --------------------------------------------------

// Words that make a phrase an organisation, a product or a threat-actor
// name rather than a person's. Deliberately short: a miss means the owner
// is asked to confirm, which is the safe direction.
const NON_PERSON_WORDS = new Set(
  (
    "corp corporation inc ltd llc plc gmbh ag sa co company group labs lab ai systems bank motors university " +
    "institute agency ministry department council foundation association authority office bureau commission " +
    "police army navy force forces command centre center security intelligence technologies technology software " +
    "networks network solutions services holdings partners capital exchange protocol finance health hospital " +
    "airlines airways telecom energy power pipeline code agent agents model models bot bear panda kitten spider " +
    "typhoon blizzard sandstorm sleet tempest hail storm team project framework harness sdk cli pro ultra mini " +
    "flash spark opus sonnet haiku gemini claude gpt llama qwen muse evaluation evaluations " +
    "copilot cursor devin codex chat research cloud web face deepmind interpreter engine platform studio mistral large"
  ).split(" "),
);
// Lower-case name particles that sit inside a personal name.
const PARTICLES = new Set(
  "van von de da di del della der den du le la les bin ibn al el ben bint ter ten dos das y e".split(" "),
);
// An alphabetic word (apostrophes, hyphens and a trailing dot allowed). A
// digit anywhere makes a token a product name, not a personal one.
const NAME_WORD = /^\p{L}[\p{L}\p{M}'’-]*\.?$/u;
const HONORIFIC =
  /^(?:mr|mrs|ms|mx|miss|dr|prof|sir|dame|lord|lady|rev|fr|sr|jr|hon|capt|gen|col|sgt)\.?\s/iu;
// Scripts in which a name is written without case, so shape alone is the test.
const CASELESS_NAME_TOKEN =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}\p{M}'’.\u30fb-]+$/u;

/**
 * Heuristic deny: does this look like a natural person's name? A subject
 * must never be a person and `isNaturalPerson: false` is only a literal.
 * True means "ask the owner to confirm". Case-insensitive and shape-based:
 *
 *   - any '@' (an address or a handle), or a leading honorific;
 *   - 2 to 4 tokens (plus lower-case particles such as "de la") that are
 *     all alphabetic words, none of them an organisation or product word;
 *   - 2 to 4 tokens written in CJK, Hangul, Kana, Arabic, Hebrew,
 *     Devanagari or Thai letters.
 *
 * A digit anywhere clears a token ("GPT-4", "APT28", "Claude 3.5 Sonnet").
 * It over-flags some two-word product names, which only need confirming,
 * and misses single-token personal names and handles: the typed
 * confirmation is the real control, not this regex.
 */
export function isPersonLikeName(name: string): boolean {
  const n = name.normalize("NFKC").trim();
  if (n.includes("@")) return true;
  if (HONORIFIC.test(n)) return true;
  const raw = n.split(/\s+/u);
  if (raw.length >= 2 && raw.length <= 4 && raw.every((t) => CASELESS_NAME_TOKEN.test(t))) return true;
  const tokens = foldForMatch(n).split(" ").filter((t) => t !== "");
  const core = tokens.filter((t) => !PARTICLES.has(t));
  if (core.length < 2 || core.length > 4 || tokens.length > 6) return false;
  if (!tokens.every((t) => PARTICLES.has(t) || NAME_WORD.test(t))) return false;
  return !tokens.some((t) => NON_PERSON_WORDS.has(t.replace(/\.$/, "")));
}

// ---- the check ----------------------------------------------------------

const QUOTE_FIELDS = new Set(["/verbatimC", "/statementC"]);

function present(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

export function checkMintable(
  kind: LedgerKind,
  record: unknown,
  reveals: readonly RevealInput[],
  request: MintRequest = {},
): Violation[] {
  const out: Violation[] = [];
  const add = (code: ViolationCode, path: string, detail: string) => out.push({ code, path, detail });

  if (!(LEDGER_KINDS as readonly string[]).includes(kind)) {
    add("unknown-field", "/kind", `unknown ledger kind ${String(kind)}`);
    return out;
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    add("unknown-field", "", "a record must be an object");
    return out;
  }
  const rec = record as Record<string, unknown>;
  const policy = request.policy ?? SOURCE_POLICY;
  const own = request.own ?? [];

  // 1. Every leaf has a typed path.
  if (rec.kind !== kind) add("unknown-field", "/kind", `record.kind is ${String(rec.kind)}, expected ${kind}`);
  for (const p of checkPreimageTypes(kind, rec)) add(p.code, p.path, p.detail);

  // 2. Each provenance item names a known source used in a way its policy allows.
  const provenance = Array.isArray(rec.provenance) ? (rec.provenance as Record<string, unknown>[]) : [];
  const listedFields = new Set<string>();
  provenance.forEach((item, i) => {
    if (item === null || typeof item !== "object") return;
    const at = `/provenance/${i}`;
    const field = String(item.field);
    listedFields.add(field);
    const src = getSourcePolicy(String(item.sourceId), policy);
    if (!src) {
      add("unknown-source", `${at}/sourceId`, `no source policy row for ${String(item.sourceId)}`);
      return;
    }
    const use = String(item.use);
    const permitted = permittedUses(src);
    if (!src.allowed.includes(use as never) || !permitted.has(use as never)) {
      add("restricted-use", `${at}/use`, `${src.id} does not allow ${use}`);
    } else if (use === "open-db-value" && src.checkedAt === null) {
      add("restricted-use", `${at}/use`, `${src.id} terms have not been re-read (checkedAt is null)`);
    }
    if (use === "quote" && !QUOTE_FIELDS.has(field)) {
      add("restricted-use", `${at}/use`, `quote is only for a quotation field, not ${field}`);
    }
    if (use === "open-db-value" && QUOTE_FIELDS.has(field)) {
      add("restricted-use", `${at}/use`, `a quotation field cannot be an open-database value`);
    }
    if (item.licence !== src.licence) {
      add("licence-mismatch", `${at}/licence`, `${src.id} is ${src.licence}, record says ${String(item.licence)}`);
    }
    if (use === "open-db-value" && src.attributionDisplay && src.attributionEmitted !== true) {
      add(
        "attribution-not-emitted",
        `${at}/sourceId`,
        `${src.id} requires attribution (${src.attributionDisplay}) and the register does not emit it yet`,
      );
    }
    if (field === "/titleC" && !src.titleAllowed) {
      add("title-not-allowed", `${at}/field`, `${src.id} titles may not be used`);
    }
  });

  // 3. Every sourceable field declares where it came from, once.
  const sourceable = SOURCEABLE_FIELDS[kind];
  for (const f of own) {
    if (!sourceable.includes(f)) add("unknown-field", "/own", `${f} is not a sourceable field of ${kind}`);
  }
  for (const f of sourceable) {
    if (!present(rec[f.slice(1)])) continue;
    const listed = listedFields.has(f);
    const isOwn = own.includes(f);
    if (!listed && !isOwn) add("missing-origin", f, "neither listed in provenance nor declared own");
    if (listed && isOwn) add("origin-conflict", f, "declared own but also listed in provenance");
  }

  // 4. Reveals: one per commitment, about the same record and field.
  const expected: { path: string; c: string }[] = [];
  for (const leaf of preimageLeaves(rec)) {
    const spec = fieldSpec(kind, leaf.path);
    if (spec?.type === "commitment" && !spec.noReveal && typeof leaf.value === "string") {
      expected.push({ path: leaf.path, c: leaf.value });
    }
  }
  const byPath = new Map<string, RevealInput[]>();
  for (const r of reveals) byPath.set(r.fieldPath, [...(byPath.get(r.fieldPath) ?? []), r]);
  for (const e of expected) {
    const rs = byPath.get(e.path) ?? [];
    if (rs.length === 0) {
      add("bad-commitment", e.path, "no reveal accompanies this commitment");
      continue;
    }
    if (rs.length > 1) add("bad-commitment", e.path, "more than one reveal for one commitment");
    const r = rs[0];
    if (r.c !== e.c) add("bad-commitment", e.path, "reveal names a different commitment");
    if (r.recordId !== rec.id) add("bad-commitment", e.path, "reveal names a different record");
    if (request.verifyReveal && !request.verifyReveal(r)) {
      add("bad-commitment", e.path, "the commitment does not recompute from its reveal");
    }
  }
  for (const r of reveals) {
    if (!expected.some((e) => e.path === r.fieldPath)) {
      add("bad-commitment", r.fieldPath, "reveal for a field that holds no commitment");
    }
  }

  // 5. What the reveals say.
  const sourcesRevealed: { sourceId: string; url: string }[] = [];
  for (const r of reveals) {
    const schema = REVEAL_SCHEMAS[r.fieldPath];
    if (!schema) continue;
    const parsed = schema.safeParse(r.value);
    if (!parsed.success) {
      // Path and code only: a zod message can quote the offending value.
      const issue = parsed.error.issues[0];
      add("bad-commitment", r.fieldPath, `malformed cleartext${issue ? ` at /${issue.path.join("/")} (${issue.code})` : ""}`);
      continue;
    }
    if (r.fieldPath === "/verbatimC" || r.fieldPath === "/statementC") {
      const limit = r.fieldPath === "/verbatimC" ? MAX_QUOTE_WORDS : MAX_STATEMENT_WORDS;
      const n = wordCount(parsed.data as string);
      if (n > limit) add("quote-too-long", r.fieldPath, `${n} words, the limit is ${limit}`);
    }
    if (r.fieldPath === "/sourcesC") {
      (parsed.data as z.infer<typeof SourcesReveal>).forEach((ref, i) => {
        const at = `/sourcesC/${i}`;
        const src = getSourcePolicy(ref.sourceId, policy);
        if (!src) {
          add("unknown-source", `${at}/sourceId`, "no source policy row for this sourceId");
          return;
        }
        sourcesRevealed.push({ sourceId: ref.sourceId, url: ref.url });
        let host = "";
        let https = false;
        try {
          const u = new URL(ref.url);
          host = u.hostname;
          https = u.protocol === "https:";
        } catch {
          /* falls through to the mismatch below */
        }
        if (!https || !hostMatches(host, src.hosts)) {
          // Never the host: a source host can identify the victim, and
          // violations get logged.
          add("source-host-mismatch", `${at}/url`, `the url is not an https host of ${src.id}`);
        }
        if (ref.title !== undefined && !src.titleAllowed) {
          add("title-not-allowed", `${at}/title`, `${src.id} titles may not be recorded`);
        }
      });
    }
    if (r.fieldPath === "/victimC") {
      const v = parsed.data as z.infer<typeof VictimReveal>;
      if (isPersonLikeName(v.name) && !request.confirmNotPerson) {
        add("person-like-subject-name", "/victimC/name", "looks like a natural person; a victim must not be one");
      }
    }
  }

  // Cross-checks between clear fields and the revealed sources.
  const basis = Array.isArray(rec.inclusionBasis) ? (rec.inclusionBasis as Record<string, unknown>[]) : [];
  if (sourcesRevealed.length > 0 || basis.length > 0) {
    basis.forEach((b, i) => {
      const at = `/inclusionBasis/${i}`;
      if (!getSourcePolicy(String(b.sourceId), policy)) {
        add("unknown-source", `${at}/sourceId`, `no source policy row for ${String(b.sourceId)}`);
        return;
      }
      const idx = b.sourceIndex;
      const ref = typeof idx === "number" ? sourcesRevealed[idx] : undefined;
      if (!ref || ref.sourceId !== b.sourceId) {
        add("unknown-source", `${at}/sourceIndex`, "does not point at a source of that id in sourcesC");
      }
    });
  }
  provenance.forEach((item, i) => {
    if (item?.use === "quote" && sourcesRevealed.length > 0 && !sourcesRevealed.some((s) => s.sourceId === item.sourceId)) {
      add("unknown-source", `/provenance/${i}/sourceId`, "the quoted source is not among the revealed sources");
    }
  });

  // 6. Subjects are never persons.
  if (kind === "subject" && typeof rec.name === "string") {
    if (isPersonLikeName(rec.name) && !request.confirmNotPerson) {
      add("person-like-subject-name", "/name", "looks like a natural person; confirm it is not one");
    }
    // A subject name is permanent clear text that no withdrawal can reach.
    // Only a seed-list or allowlisted name mints without the owner typing
    // it back. Models, harnesses and frameworks are not exempt.
    const folded = foldSubjectName(rec.name);
    const known =
      SUBJECT_SEED.some((n) => foldSubjectName(n) === folded) ||
      (request.subjectAllowlist ?? []).some((n) => foldSubjectName(n) === folded);
    if (!known && request.confirmSubject !== folded) {
      add(
        "unvetted-subject-name",
        "/name",
        request.confirmSubject === undefined
          ? `a ${String(rec.subjectKind)} name is permanent and can never be withdrawn; it is not on the reviewed list, so confirm it by typing it as "${folded}"`
          : `confirmSubject does not match this name; type it as "${folded}"`,
      );
    }
  }

  return out;
}

export class MintViolationError extends Error {
  readonly violations: Violation[];
  constructor(violations: Violation[]) {
    super(`not mintable: ${violations.map((v) => `${v.code} ${v.path}`).join("; ")}`);
    this.name = "MintViolationError";
    this.violations = violations;
  }
}

/** The form the mint transaction uses: throw on any violation. */
export function assertMintable(
  kind: LedgerKind,
  record: unknown,
  reveals: readonly RevealInput[],
  request: MintRequest = {},
): void {
  const v = checkMintable(kind, record, reveals, request);
  if (v.length > 0) throw new MintViolationError(v);
}
