#!/usr/bin/env node
// The scope gate for Release 0 (decision D10): three claims, each a government report or a lab's
// own disclosure. No named victim, no natural person, no third-party quote, no third-party dataset.
// It reads drafts; it opens no database and writes nothing.
//
//   node scripts/ledger/release-gate.mjs --drafts private/drafts/release-0 [--release 0] [--policy <file>] [--known <file>]
//   node scripts/ledger/release-gate.mjs --draft private/drafts/release-0/30-claim-01.json --release 0
//
// A draft is refused when, in Release 0, it
//   * names a victim (a hack's victimC must say the victim is unnamed, and carry no identity anchor);
//   * holds a person-like name: a subject that looks like a person, or two or more capitalised words in any
//     revealed text that are not a name this release already carries (subjects) or `--known` lists;
//   * quotes more than 25 words;
//   * cites a source whose policy row is missing, excluded, does not allow the use, or does not own the URL's host;
//   * uses a third-party dataset value (provenance use open-db-value).
// approve.mjs runs this on any draft under a directory called release-0 (or with --release 0).
// Exit 0 clean, 1 refused, 64 usage.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { collectStrings } from "../leak-scan.mjs";
import { UsageError, parseArgs, readJsonFile, run } from "./lib.mjs";

const UNNAMED = /^(an? )?(unnamed|not named|undisclosed|unknown|anonymi[sz]ed|unidentified|multiple|several)\b/i;
const ANCHORS = ["orgDomain", "incidentQid", "victimQid", "cik", "hibpSlug", "secAccession", "txHash"];
const CAP_RUN = /(?:[A-Z][\p{L}'’-]+|[A-Z]\.)(?:\s+(?:[A-Z][\p{L}'’-]+|[A-Z]\.)){1,3}/gu;

/** Draft files (names starting with a digit are mint order) under a path, sorted. */
export function listDrafts(path) {
  if (!existsSync(path)) throw new UsageError(`${path} does not exist`);
  if (statSync(path).isFile()) return [path];
  const out = [];
  for (const e of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = join(path, e.name);
    if (e.isDirectory()) out.push(...listDrafts(p));
    else if (e.name.endsWith(".json") && e.name !== "REVIEWED.json") out.push(p);
  }
  return out;
}

/** Is this draft path inside a directory called release-0? */
export const isRelease0Path = (p) => /(^|[\\/])release-0([\\/]|$)/.test(p);

/**
 * Natural-person-like token runs in a text: runs of two to four capitalised words that the schema's
 * person heuristic accepts and that are not a known name. A heuristic that over-flags on purpose.
 */
export function personLikeRuns(text, isPersonLikeName, known = new Set()) {
  const out = [];
  for (const m of text.matchAll(CAP_RUN)) {
    const run = m[0];
    if (known.has(run.toLowerCase())) continue;
    if ([...known].some((k) => k.includes(run.toLowerCase()))) continue;
    if (isPersonLikeName(run)) out.push(run);
  }
  return out;
}

/**
 * Check one draft against the Release 0 scope.
 * @returns {string[]} what is wrong; empty when the draft is in scope.
 */
export function releaseZeroViolations(draft, { schema, known = new Set() }) {
  const { isPersonLikeName, getSourcePolicy, hostMatches, wordCount, MAX_QUOTE_WORDS, SOURCE_POLICY } = schema;
  const policy = draft.policy ?? SOURCE_POLICY;
  const bad = [];
  const revealOf = (path) => (draft.reveals ?? []).find((r) => r.fieldPath === path)?.value;

  if (draft.kind === "subject") {
    const name = draft.body?.name ?? "";
    if (isPersonLikeName(name)) bad.push(`subject name ${JSON.stringify(name)} looks like a natural person`);
  }
  if (draft.kind === "hack") {
    const v = revealOf("/victimC");
    if (v && typeof v === "object") {
      if (!UNNAMED.test(String(v.name ?? "").trim())) bad.push("a named victim: Release 0 hacks say the victim is unnamed (victimC.name starts with 'Unnamed', 'Not named' or 'Undisclosed')");
      for (const a of ANCHORS) if (v[a] !== undefined) bad.push(`victimC carries an identity anchor (${a})`);
    }
  }
  // person-like text in any reveal
  for (const r of draft.reveals ?? []) {
    const strings = new Set();
    collectStrings(r.value, 0, strings);
    for (const s of strings) {
      if (/^https?:\/\//.test(s)) continue;
      for (const hit of personLikeRuns(s, isPersonLikeName, known)) bad.push(`${r.fieldPath} holds a person-like name: ${JSON.stringify(hit)}`);
    }
  }
  const quote = revealOf("/verbatimC");
  if (typeof quote === "string" && wordCount(quote) > MAX_QUOTE_WORDS) bad.push(`the quote is ${wordCount(quote)} words; the limit is ${MAX_QUOTE_WORDS}`);
  for (const [i, p] of (draft.body?.provenance ?? []).entries()) {
    const row = getSourcePolicy(p.sourceId, policy);
    if (!row) bad.push(`provenance ${i}: no source policy row for ${p.sourceId}`);
    else if (row.excluded) bad.push(`provenance ${i}: source ${p.sourceId} is excluded`);
    else if (!row.allowed.includes(p.use)) bad.push(`provenance ${i}: the policy row for ${p.sourceId} does not allow '${p.use}'`);
    if (p.use === "open-db-value") bad.push(`provenance ${i}: Release 0 uses no third-party dataset value (${p.sourceId})`);
  }
  const sources = revealOf("/sourcesC");
  if (Array.isArray(sources)) {
    for (const [i, s] of sources.entries()) {
      const row = getSourcePolicy(s.sourceId, policy);
      let host = "";
      try {
        host = new URL(s.url).hostname;
      } catch {
        /* reported below */
      }
      if (!row) bad.push(`sourcesC ${i}: no source policy row for ${s.sourceId}`);
      else if (row.excluded) bad.push(`sourcesC ${i}: source ${s.sourceId} is excluded`);
      else if (!host || !hostMatches(host, row.hosts)) bad.push(`sourcesC ${i}: the URL is not a host of ${s.sourceId}`);
    }
  }
  return bad;
}

/** Names this release already carries: every subject draft's name, folded, plus a --known list. */
export function knownNames(drafts, extra = []) {
  const known = new Set(extra.map((n) => String(n).toLowerCase()));
  for (const d of drafts) if (d.kind === "subject" && typeof d.body?.name === "string") known.add(d.body.name.toLowerCase());
  return known;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ["drafts", "draft", "release", "policy", "known"], booleans: [] });
  const target = args.drafts ?? args.draft;
  if (!target || (args.drafts && args.draft)) throw new UsageError("give --drafts <dir> or --draft <file>");
  const release = args.release ?? (isRelease0Path(target) ? "0" : undefined);
  if (release !== "0") {
    console.log("not a Release 0 directory and no --release 0: nothing to check");
    return 0;
  }
  const schema = await import("@agent-civilizations/schema");
  const policy = args.policy ? readJsonFile(args.policy, "policy") : undefined;
  const extra = args.known ? readJsonFile(args.known, "known-names file") : [];
  const files = listDrafts(target);
  const drafts = files.map((f) => ({ file: f, ...readJsonFile(f, "draft"), policy }));
  const known = knownNames(drafts, extra);
  let refused = 0;
  for (const d of drafts) {
    const bad = releaseZeroViolations(d, { schema, known });
    console.log(`${bad.length ? "REFUSED" : "ok     "}  ${basename(d.file)}`);
    for (const b of bad) console.log(`          ${b}`);
    if (bad.length) refused++;
  }
  console.log(refused ? `\nRELEASE 0 GATE: ${refused} draft(s) out of scope` : `\nRELEASE 0 GATE PASSED (${drafts.length} draft(s))`);
  return refused ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run(main);
