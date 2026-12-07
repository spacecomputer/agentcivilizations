#!/usr/bin/env node
// Approve ONE draft for a production mint, after preview.mjs. The approval is bound to the SHA-256 of the
// exact draft bytes: change one byte and it is void, and mint.mjs refuses a production --write without it.
//
//   node scripts/ledger/approve.mjs private/drafts/release-0/30-claim-01.json
//        [--preview-dir private/preview] [--private-dir private] [--policy <file>] [--release 0]
//        [--answers <file.json>] [--saved-map <file.json>]
//
// What it does, in order:
//   1. The draft must be in the latest preview manifest (same sha256) and that preview must have been clean.
//   2. For each source URL in the draft it fetches the primary (HTTP 200 or it stops), checks the host belongs to a
//      source-policy row that allows the use, saves a copy under private/primaries/ and records its SHA-256.
//      (--saved-map {"<url>": "<local file>"} supplies a saved copy instead of fetching, for offline work and tests.)
//   3. It walks the 13-item checklist. Automated items (2, 7, 8, and the warnings of 10) are checked by the program:
//      a quote is 25 words or fewer AND appears verbatim in a saved primary after whitespace, quote-mark, dash and tag
//      normalisation; the composed wording passes findBanned and says none of 'hacked by', 'confirmed', 'not AI'.
//      The rest are asked, and each answer must say WHERE you checked ("page 2, paragraph 3"), not just 'y'.
//      (--answers {"3": "page 2 para 3", ..., "confirm": "<first 8 hex of the draft sha>"} answers them from a file.)
//   4. You type the first 8 characters of the draft's SHA-256 to confirm.
//   5. It writes private/approvals/<sha256>.json {draftSha256, previewedAt, primaries[], answers, approvedAt} and logs it
//      in private/operator-log.jsonl.
// For a Release 0 draft (a directory called release-0, or --release 0) release-gate.mjs's scope applies too.
// It guards against mistakes, not against the owner. Exit 0 approved, 1 refused, 64 usage.

import { createInterface } from "node:readline/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { collectStrings } from "../leak-scan.mjs";
import {
  CHECKLIST_ITEMS, DEFAULT_PRIVATE_DIR, GateError, UsageError, assertUnderPrivate, logOperator, parseArgs, readJsonFile, run, sha256Hex,
} from "./lib.mjs";
import { isRelease0Path, knownNames, listDrafts, personLikeRuns, releaseZeroViolations } from "./release-gate.mjs";

const ITEMS = [
  { n: 1, kinds: ["hack", "claim"], auto: true, text: "Each primary was opened today; a saved copy is under private/primaries/ and its hash is recorded." },
  { n: 2, kinds: ["hack", "claim"], auto: true, text: "Every URL in /sourcesC answers HTTP 200, its host matches a source-policy row that allows the use, and a saved copy exists." },
  { n: 3, kinds: ["hack", "claim"], text: "Every clear enum (hackType, sector, country, victimClass, occurred, firstDisclosedAt, autonomy, evidenceType, claimantRole, agentAction.*, disclosedIncidentCount, inclusionBasis axis and statedBy) is supported by a passage you can point to. Say where." },
  { n: 4, kinds: ["claim"], text: "statedAt is the primary's own publication date, not the date you read it. Say where it is printed." },
  { n: 5, kinds: ["claim"], text: "claimantId is the party that published the statement, and claimantRole matches (a lab's own post is deployer or evaluator, not 'press'). Say where." },
  { n: 6, kinds: ["claim"], text: "Hedges mirror the source's own hedging: none added, none dropped. Say where." },
  { n: 7, kinds: ["claim"], auto: true, text: "A quote is 25 words or fewer and appears verbatim in a saved primary, in the speaker's own words about their own work." },
  { n: 8, kinds: ["hack", "claim"], auto: true, text: "The composed wording is attribution ('X stated on D that ...'); findBanned passes; 'hacked by', 'confirmed' and 'not AI' appear nowhere." },
  { n: 9, kinds: ["hack"], text: "Victim identity appears only inside victimC, never in a title, summary or subject; a victim the primary does not name says so rather than guessing. Say where you checked." },
  { n: 10, kinds: ["hack", "claim", "subject", "dispute"], text: "No natural person appears in any reveal or subject (the program warns; you confirm). Defendants, researchers and spokespeople are left out, even when the indictment names them." },
  { n: 11, kinds: ["subject"], text: "The subject name is an organisation or model name the primary itself uses, and is not a victim. It is permanent clear text. Say which primary names it." },
  { n: 12, kinds: ["hack"], text: "The anchors (advisory ids, identifiers) were opened and the label matches the incident. Say which." },
  { n: 13, kinds: ["hack", "claim"], text: "The record makes no statement the primary does not make. You re-read the primary once more against the composed sentence." },
];
if (ITEMS.length !== CHECKLIST_ITEMS) throw new Error("the checklist must have 13 items");

/** Plain text of a saved primary, for the verbatim test. */
export function normalizeForQuote(raw) {
  const ent = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'", ndash: "-", mdash: "-", hellip: "..." };
  return String(raw)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, e) => ent[e.toLowerCase()] ?? m)
    .normalize("NFKC")
    .replace(/[“”„‟«»]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchPrimary(url, savedMap) {
  const local = savedMap?.[url];
  if (local) return { status: 200, bytes: readFileSync(local), source: `saved copy ${local}` };
  const u = new URL(url);
  if (u.protocol !== "https:") throw new GateError(`${url} is not https`);
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "agent-civilizations-approve/1 (owner-run review tool)" } });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), source: "fetched" };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: approve.mjs <draft.json> [--preview-dir <dir>] [--private-dir <dir>] [--policy <file>] [--release 0] [--answers <file>] [--saved-map <file>]");
    return 0;
  }
  const [draftFile, ...rest] = argv;
  if (!draftFile || draftFile.startsWith("--")) throw new UsageError("give the draft file first: approve.mjs <draft.json> [options]");
  const args = parseArgs(rest, { values: ["preview-dir", "private-dir", "policy", "release", "answers", "saved-map"], booleans: [] });
  const privateDir = assertUnderPrivate(args["private-dir"] ?? DEFAULT_PRIVATE_DIR, "--private-dir");
  const previewDir = args["preview-dir"] ?? join(privateDir, "preview");
  const schema = await import("@agent-civilizations/schema");
  const policy = args.policy ? readJsonFile(args.policy, "policy") : schema.SOURCE_POLICY;
  const answersIn = args.answers ? readJsonFile(args.answers, "answers file") : null;
  const savedMap = args["saved-map"]
    ? Object.fromEntries(Object.entries(readJsonFile(args["saved-map"], "saved-map file")).map(([u, f]) => [u, resolve(dirname(resolve(args["saved-map"])), String(f))]))
    : null;

  const bytes = readFileSync(draftFile);
  const sha = sha256Hex(bytes);
  const draft = JSON.parse(bytes.toString("utf8"));
  const kind = draft.kind;
  console.log(`draft ${basename(draftFile)}  kind ${kind}  sha256 ${sha}`);

  // 1. the preview
  const manifestFile = join(previewDir, "manifest.json");
  if (!existsSync(manifestFile)) throw new GateError(`no preview manifest at ${manifestFile}: run preview.mjs on this draft's release first`);
  const manifest = readJsonFile(manifestFile, "preview manifest");
  const entry = (manifest.drafts ?? []).find((d) => d.sha256 === sha);
  if (!entry) throw new GateError("this draft is not in the latest preview manifest (it was edited, or is from another release). Run preview.mjs again, then read cards.md");
  if (manifest.ok !== true || manifest.verifyExit?.ledger !== 0 || manifest.verifyExit?.reveals !== 0) throw new GateError("the latest preview was not clean (a verifier exit code was not 0, or a check failed). Fix it and preview again");
  console.log(`preview ok: ${manifest.generatedAt}, card seq ${entry.seq}, wording check ${entry.banned}`);

  const answers = {};
  const auto = {};
  const problems = [];
  const applies = (it) => it.kinds.includes(kind);
  for (const it of ITEMS) if (!applies(it)) answers[it.n] = `n/a (${kind})`;

  // Release 0 scope
  const release0 = args.release === "0" || isRelease0Path(resolve(draftFile));
  if (release0) {
    const siblings = listDrafts(dirname(resolve(draftFile))).map((f) => readJsonFile(f, "draft"));
    const known = knownNames([draft, ...siblings]);
    const bad = releaseZeroViolations({ ...draft, policy: args.policy ? policy : undefined }, { schema, known });
    for (const b of bad) problems.push(`Release 0 scope: ${b}`);
    if (!bad.length) console.log("Release 0 scope: ok");
  }

  // 2. primaries and their saved copies
  const primaries = [];
  const sources = (draft.reveals ?? []).find((r) => r.fieldPath === "/sourcesC")?.value ?? [];
  if (applies(ITEMS[1])) {
    if (!Array.isArray(sources) || sources.length === 0) problems.push("a hack or claim draft needs /sourcesC with at least one source");
    const dir = join(privateDir, "primaries");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const s of Array.isArray(sources) ? sources : []) {
      const row = schema.getSourcePolicy(s.sourceId, policy);
      let host = "";
      try {
        host = new URL(s.url).hostname;
      } catch {
        /* reported below */
      }
      if (!row || row.excluded) {
        problems.push(`item 2: no usable source-policy row for ${s.sourceId}`);
        continue;
      }
      if (!host || !schema.hostMatches(host, row.hosts)) {
        problems.push(`item 2: ${s.url} is not a host of ${s.sourceId}`);
        continue;
      }
      const uses = (draft.body?.provenance ?? []).filter((p) => p.sourceId === s.sourceId).map((p) => p.use);
      for (const u of ["link", ...uses]) if (!row.allowed.includes(u)) problems.push(`item 2: the policy row for ${s.sourceId} does not allow '${u}'`);
      let got;
      try {
        got = await fetchPrimary(s.url, savedMap);
      } catch (e) {
        problems.push(`item 2: could not read ${s.url}: ${e.message}`);
        continue;
      }
      if (got.status !== 200) {
        problems.push(`item 2: ${s.url} answered HTTP ${got.status}, not 200`);
        continue;
      }
      const savedSha = sha256Hex(got.bytes);
      const savedFile = join(dir, `${savedSha.slice(0, 16)}-${new Date().toISOString().slice(0, 10)}.bin`);
      writeFileSync(savedFile, got.bytes, { mode: 0o600 });
      chmodSync(savedFile, 0o600);
      primaries.push({ url: s.url, sourceId: s.sourceId, savedFile, savedSha256: savedSha, retrievedAt: new Date().toISOString(), how: got.source });
      console.log(`primary ${s.url}: HTTP 200, ${got.bytes.length} bytes, sha256 ${savedSha.slice(0, 16)}...`);
    }
    if (primaries.length > 0) {
      answers[1] = `auto: ${primaries.length} primary(ies) saved with hashes`;
      answers[2] = `auto: ${primaries.length} URL(s) answered 200 on a host the policy allows`;
    }
  }

  // 7. the quote
  const quote = (draft.reveals ?? []).find((r) => r.fieldPath === "/verbatimC")?.value;
  if (kind === "claim") {
    if (typeof quote !== "string") {
      answers[7] = "auto: no quote in this claim";
    } else {
      const words = schema.wordCount(quote);
      const wantSources = new Set((draft.body?.provenance ?? []).filter((p) => p.use === "quote").map((p) => p.sourceId));
      const pool = primaries.filter((p) => wantSources.size === 0 || wantSources.has(p.sourceId));
      const q = normalizeForQuote(quote);
      const found = pool.some((p) => normalizeForQuote(readFileSync(p.savedFile, "utf8")).includes(q));
      if (words > schema.MAX_QUOTE_WORDS) problems.push(`item 7: the quote is ${words} words; the limit is ${schema.MAX_QUOTE_WORDS}`);
      if (!found) problems.push(`item 7: the quote does not appear verbatim in ${pool.length ? "the saved primary" : "any saved primary (there is none for the quoted source)"}`);
      if (words <= schema.MAX_QUOTE_WORDS && found) answers[7] = `auto: ${words} words, verbatim in a saved primary`;
    }
  }

  // 8. wording
  if (applies(ITEMS[7])) {
    const strs = new Set();
    for (const r of draft.reveals ?? []) collectStrings(r.value, 0, strs);
    for (const s of strs) {
      if (/^https?:\/\//.test(s)) continue;
      if (schema.findBanned(s).length) problems.push(`item 8: banned wording in a reveal: ${JSON.stringify(s.slice(0, 80))}`);
      if (/hacked by|\bconfirmed\b|\bnot AI\b/i.test(s)) problems.push(`item 8: a reveal says 'hacked by', 'confirmed' or 'not AI': ${JSON.stringify(s.slice(0, 80))}`);
    }
    if (entry.banned !== "PASS") problems.push("item 8: the preview's composed sentences did not pass the banned-wording check");
    if (!problems.some((p) => p.startsWith("item 8"))) answers[8] = "auto: composed wording passes findBanned and the three never-words";
  }

  // 10. person-like warnings, shown before asking
  const warns = [];
  if (kind === "subject" && schema.isPersonLikeName(draft.body?.name ?? "")) warns.push(`the subject name ${JSON.stringify(draft.body.name)} looks like a person's name`);
  for (const r of draft.reveals ?? []) {
    const strs = new Set();
    collectStrings(r.value, 0, strs);
    for (const s of strs) if (!/^https?:\/\//.test(s)) for (const p of personLikeRuns(s, schema.isPersonLikeName, knownNames([draft]))) warns.push(`${r.fieldPath}: ${JSON.stringify(p)}`);
  }
  for (const w of warns) console.log(`WARN possible natural person: ${w}`);
  auto.warnings = warns;

  if (problems.length) {
    for (const p of problems) console.error(`NOT APPROVED: ${p}`);
    throw new GateError(`${problems.length} automated check(s) failed; nothing was written`);
  }

  // 3. the questions
  const ask = answersIn ? null : createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const it of ITEMS) {
      if (answers[it.n] !== undefined) continue;
      let a;
      if (answersIn) a = answersIn[it.n] ?? answersIn[String(it.n)];
      else {
        console.log(`\n[${it.n}/13] ${it.text}`);
        a = (await ask.question("   answer (where you checked it; empty = no): ")).trim();
      }
      if (typeof a !== "string" || a.trim().length < 3 || /^(n|no)$/i.test(a.trim())) throw new GateError(`checklist item ${it.n} was not confirmed: ${it.text}`);
      answers[it.n] = a.trim();
    }
    const want = sha.slice(0, 8);
    const typed = answersIn ? String(answersIn.confirm ?? "") : (await ask.question(`\nType the first 8 characters of this draft's sha256 (${want}) to approve exactly these bytes: `)).trim();
    if (typed !== want) throw new GateError("the confirmation did not match the draft's hash; nothing was written");
  } finally {
    ask?.close();
  }

  const approval = {
    draftSha256: sha,
    draftFile: basename(draftFile),
    kind,
    id: entry.id,
    previewedAt: manifest.generatedAt,
    primaries,
    answers,
    automated: auto,
    approvedAt: new Date().toISOString(),
  };
  const dir = join(privateDir, "approvals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = join(dir, `${sha}.json`);
  writeFileSync(out, JSON.stringify(approval, null, 2), { mode: 0o600 });
  chmodSync(out, 0o600);
  logOperator({ event: "approval", tool: "approve", draft: basename(draftFile), draftSha256: sha, kind, id: entry.id }, { privateDir });
  console.log(`\nAPPROVED ${basename(draftFile)} -> ${out}\nAny edit to the draft voids this. Next: mint.mjs --draft ${draftFile} (dry run), then with --write.`);
  return 0;
}
run(main);
