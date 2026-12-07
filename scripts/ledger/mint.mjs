#!/usr/bin/env node
// Mint ONE ledger record from a JSON draft. Run by the owner, on a laptop.
//
//   node scripts/ledger/mint.mjs --draft private/drafts/x.json                 (dry run)
//   node scripts/ledger/mint.mjs --draft x.json --write --emulator localhost:8080
//   node scripts/ledger/mint.mjs --draft x.json --write --project my-staging-project
//
// The draft:
//   {
//     "kind": "hack",                        one of charter|hack|claim|subject|dispute|retraction|withdrawal
//     "body": { ...the kind's clear fields, provenance[], refs[] ... },
//     "reveals": [ { "fieldPath": "/victimC", "value": ... } ],   one per committed field
//     "own": [ "/titleC", ... ],             sourceable fields the register wrote itself
//     "confirmSubject": "fictional model one",   a subject draft: the folded name, typed back by the owner
//     "confirmNotPerson": true,              the owner has looked at a person-like name (needs confirmSubject too)
//     "subjectAllowlist": ["Name", ...],     reviewed subject names that need no confirmSubject
//     "id": "hk_<ULID>"                      optional: an id chosen in advance
//   }
// Do NOT put the envelope (schema, id, seq, prevHash, recordedAt, contentHash) or a
// commitment in `body`: the mint assigns the envelope, draws the 32-byte salts and
// computes every c1 commitment against the record id. The cleartext goes ONLY to
// ledgerReveals (and a local copy under private/), never into the record.
//
// By default this is a DRY RUN: the full mint runs (salts, commitments, checkMintable,
// schema, hash) against an in-memory copy of the chain state and prints what WOULD be
// written. Nothing is written anywhere. A real write needs --write AND --emulator or
// --project; the production project is refused unless the owner adds
// --i-am-the-owner-minting-to-production.
//
// A REAL write to the production project is gated twice, before anything is opened:
//   1. a clean `preflight.mjs --phase mint` stamp for this exact commit, under 24 hours old;
//   2. an approval (private/approvals/<sha256 of the draft bytes>.json) made by approve.mjs after
//      preview.mjs. A one-byte edit of the draft voids it.
// Both refuse with exit 1 and the word 'not-approved'. This guards against mistakes, not against
// the owner (the Admin SDK bypasses the rules). Emulator writes and dry runs are never gated.
//
// A subject name is permanent clear text and can never be withdrawn, so a subject draft prints the
// folded name, its kind and a checklist, and a name that is not on the reviewed seed list needs
// `confirmSubject` (the folded name, typed back). Confirmations are written to private/operator-log.jsonl.
//
// Exit codes: 0 done, 1 refused or failed, 64 usage.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PRIVATE_DIR, PROD_FLAG, UsageError, assertPrivatePath, hexOf, isProductionWrite, loadBackend, logOperator, mask, openDb,
  parseArgs, readJsonFile, requireProductionMintGate, resolveNow, resolveTarget, run, sha256Hex, snapshotToFake,
} from "./lib.mjs";

const KINDS = ["charter", "hack", "claim", "subject", "dispute", "retraction", "withdrawal"];
const HELP = `usage: mint.mjs --draft <file> [--write (--emulator host:port | --project <id> [--${PROD_FLAG}])]
                [--ledger-file <bundle.json>] [--policy <file>] [--now <ISO>] [--show-values] [--private-dir <dir>]

  (no --write)   dry run: prints what would be written, writes nothing
  --ledger-file  dry run against a saved {records, checkpoints, head} bundle
  --policy       a source-policy file (dry run or emulator only; fictional ids in tests)
  --now          fake clock (dry run or emulator only)
  --show-values  print reveal cleartext too (default: lengths only)

  a real production write also needs a mint preflight stamp and an approval for this exact draft
`;

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const args = parseArgs(argv, {
    values: ["draft", "emulator", "project", "ledger-file", "policy", "now", "private-dir"],
    booleans: ["write", "show-values", PROD_FLAG],
  });
  if (!args.draft) throw new UsageError("--draft is required");
  if (args["private-dir"]) assertPrivatePath(args["private-dir"], "--private-dir"); // local reveal copies are cleartext
  const target = resolveTarget(args);
  // The two gates come first: before the draft is parsed, before any database is opened.
  const draftBytes = readFileSync(args.draft);
  const privateDir = args["private-dir"] ?? DEFAULT_PRIVATE_DIR;
  if (isProductionWrite(target)) requireProductionMintGate(draftBytes);
  const now = resolveNow(args, target);
  if (args.policy && target.write && target.mode !== "emulator") throw new UsageError("--policy is for dry runs and the emulator only");
  if (args["ledger-file"] && target.write) throw new UsageError("--ledger-file is for dry runs only");

  const draft = readJsonFile(args.draft, "draft");
  if ("confirmNotVictim" in draft) {
    throw new UsageError("draft.confirmNotVictim is gone: a bare true approved any name. For a subject, set confirmSubject to the folded name (as printed by a dry run)");
  }
  if (!KINDS.includes(draft.kind)) throw new UsageError(`draft.kind must be one of ${KINDS.join(", ")}`);
  if (draft.body === null || typeof draft.body !== "object" || Array.isArray(draft.body)) throw new UsageError("draft.body must be an object");
  const reveals = draft.reveals ?? [];
  if (!Array.isArray(reveals) || reveals.some((r) => !r || typeof r.fieldPath !== "string" || !("value" in r))) {
    throw new UsageError("draft.reveals must be [{fieldPath, value}]");
  }
  const policy = args.policy ? readJsonFile(args.policy, "policy") : undefined;

  const { backend } = await loadBackend();
  const schema = await import("@agent-civilizations/schema");
  if (draft.kind === "subject") describeSubject(draft, schema);
  let realDb = null;
  if (target.mode !== "none") realDb = await openDb(target);
  const db = target.write
    ? realDb
    : await snapshotToFake(realDb, args["ledger-file"] ? readJsonFile(args["ledger-file"], "ledger bundle") : null);

  const where = target.write ? (target.mode === "emulator" ? `emulator ${target.host}` : `project ${target.project}`) : "in-memory copy";
  const result = await backend.mintRecord(draft.kind, draft.body, reveals.map((r) => ({ fieldPath: r.fieldPath, value: r.value, ...(r.salt ? { salt: r.salt } : {}) })), {
    db, now, policy, own: draft.own, confirmNotPerson: draft.confirmNotPerson, confirmSubject: draft.confirmSubject,
    subjectAllowlist: draft.subjectAllowlist, id: draft.id,
  });

  const { record, reveals: docs } = result;
  if (target.write && target.mode === "project" && (draft.confirmSubject !== undefined || draft.confirmNotPerson)) {
    logOperator({
      event: "confirmation", tool: "mint", project: target.project, record: record.id, kind: record.kind, draftSha256: sha256Hex(draftBytes),
      confirmSubject: draft.confirmSubject ?? null, confirmNotPerson: draft.confirmNotPerson === true,
    }, { privateDir });
  }
  console.log(`${target.write ? "MINTED" : "DRY RUN"}  ${record.kind} ${record.id}  seq ${record.seq}  recordedAt ${record.recordedAt}  (${where})`);
  console.log(`  contentHash ${record.contentHash}`);
  console.log(`  prevHash    ${record.prevHash}`);
  console.log(`  record (what goes into the public chain):`);
  console.log(JSON.stringify(record, null, 2).replace(/^/gm, "    "));
  for (const r of docs) {
    console.log(`  reveal ledgerReveals/${hexOf(r.c)}  ${r.fieldPath}  value ${args["show-values"] ? JSON.stringify(r.value) : mask(r.value)}  (cleartext, deletable, never in the chain)`);
  }
  if (!target.write) {
    console.log("NOTHING WRITTEN. Add --write and an explicit target to mint for real.");
    return 0;
  }
  if (docs.length) {
    const dir = join(args["private-dir"] ?? DEFAULT_PRIVATE_DIR, "ledger-reveals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const r of docs) {
      const f = join(dir, `${hexOf(r.c)}.json`);
      writeFileSync(f, JSON.stringify(r, null, 2), { mode: 0o600 });
      chmodSync(f, 0o600);
    }
    console.log(`  local reveal copies: ${dir} (${docs.length}); keep them out of git, they are cleartext`);
  }
  return 0;
}

/** What the owner is about to make permanent, in plain words, before anything is written. */
function describeSubject(draft, schema) {
  const name = typeof draft.body?.name === "string" ? draft.body.name : "";
  const folded = name ? schema.foldSubjectName(name) : "";
  const seeded = (schema.SUBJECT_SEED ?? []).some((n) => schema.foldSubjectName(n) === folded);
  const given = draft.confirmSubject;
  console.log("SUBJECT NAME: permanent clear text in the public chain; it can never be withdrawn");
  console.log(`  name        ${JSON.stringify(name)}`);
  console.log(`  folded      ${JSON.stringify(folded)}   (this is what confirmSubject must equal)`);
  console.log(`  kind        ${draft.body?.subjectKind}`);
  console.log(`  seed list   ${seeded ? "on the reviewed seed list (no confirmation needed)" : "NOT on the reviewed seed list"}`);
  console.log(`  confirmSubject ${given === undefined ? "not given" : given === folded ? "matches" : "DOES NOT MATCH"}   confirmNotPerson ${draft.confirmNotPerson === true ? "true" : "not given"}${schema.isPersonLikeName?.(name) ? "   (looks like a person's name: needs confirmNotPerson too)" : ""}`);
  console.log("  before this goes in, you have checked: [ ] an organisation or model name its own primary uses");
  console.log("                                         [ ] not a victim, not a natural person, not a party that did not choose to be named");
  console.log("                                         [ ] nothing about it you could not defend to the party itself");
}

run(main);
