#!/usr/bin/env node
// Read a release before it is permanent. Mints a directory of drafts, in order, into a throwaway
// Firestore EMULATOR through the real backend (so the schema, the mint checks, the provenance policy
// and the hash chain run exactly as they will in production), runs the real verifier over the result,
// and writes cards.md: for every record, what goes into the public chain and what is revealed, in the
// sentences the pages will compose from them.
//
//   JAVA_HOME=/opt/homebrew/opt/openjdk@21 node scripts/ledger/preview.mjs --drafts private/drafts/release-0 [--seal] [--serve]
//        [--out private/preview] [--policy <file>] [--start <ISO>] [--release 0] [--port 3100]
//
// With no FIRESTORE_EMULATOR_HOST it starts its own emulator (firebase emulators:exec, project
// demo-ledger-preview, which needs Java 21+) and runs itself inside it. Inside an emulator it refuses
// any host that is not loopback and any project id that does not start with demo-. It never touches a
// real project and writes only under private/ (--out is checked); --out outside private/ is refused.
//
// Drafts are *.json files; filename order is mint order (00-charter, 10-subject-*, 20-hack-*, 30-claim-*).
// Drafts are minted at one fake minute apart from --start (default 2026-12-01T09:00:00Z).
// --seal also seals the day, so cards say 'sealed in the checkpoint of ...'.
// --release 0 (or a drafts directory called release-0) also applies release-gate.mjs's scope.
//
// Exit 0 only when: every draft mints, `verify --ledger` and `verify --ledger --reveals` both exit 0,
// no composed sentence matches the banned wording, and (Release 0) nothing is out of scope.
// Writes: private/preview/cards.md, manifest.json (what approve.mjs reads), export/ledger.json, export/reveals.json.
// --serve then starts `next dev` (127.0.0.1:3100) on the emulator, so /hacks shows the real components; it
// writes only Next's own git-ignored .next cache besides the above. Ctrl-C tears it down.
//
// Cleartext (the reveals) is in cards.md and export/. They are under private/, which is git-ignored.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { collectStrings } from "../leak-scan.mjs";
import {
  REPO, UsageError, assertUnderPrivate, loadBackend, openDb, parseArgs, readJsonFile, reexecInEmulator, requireDemoEmulator, run, sha256Hex,
} from "./lib.mjs";
import { isRelease0Path, knownNames, listDrafts, personLikeRuns, releaseZeroViolations } from "./release-gate.mjs";

const DEFAULT_OUT = join(REPO, "private", "preview");
const VERIFY = join(REPO, "packages/verify/dist/cli.js");

const hostOf = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return "";
  }
};
const registrable = (host) => {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  return tld.length === 2 && ["co", "com", "org", "net", "gov", "ac", "edu"].includes(sld) ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
};

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write("usage: preview.mjs --drafts <dir> [--seal] [--serve] [--out <dir under private/>] [--policy <file>] [--start <ISO>] [--release 0] [--port 3100]\n");
    return 0;
  }
  const args = parseArgs(argv, { values: ["drafts", "out", "policy", "start", "release", "port"], booleans: ["seal", "serve"] });
  if (!args.drafts) throw new UsageError("--drafts is required");
  const outDir = assertUnderPrivate(args.out ?? DEFAULT_OUT, "--out");
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    if (process.env.AC_EMULATOR_INNER) throw new UsageError("the inner run has no emulator");
    return reexecInEmulator(fileURLToPath(import.meta.url), argv, "demo-ledger-preview");
  }
  process.env.GCLOUD_PROJECT ||= "demo-ledger-preview";
  const { host, project } = requireDemoEmulator();
  const start = args.start ?? "2026-12-01T09:00:00.000Z";
  if (Number.isNaN(Date.parse(start)) || new Date(start).toISOString() !== start) throw new UsageError("--start must be an ISO instant like 2026-12-01T09:00:00.000Z");
  const policy = args.policy ? readJsonFile(args.policy, "policy") : undefined;

  const files = listDrafts(args.drafts);
  if (files.length === 0) throw new UsageError(`no drafts in ${args.drafts}`);
  if (files.length > 300) throw new UsageError("more than 300 drafts: preview them in smaller releases");
  const drafts = files.map((file) => {
    const bytes = readFileSync(file);
    const d = JSON.parse(bytes.toString("utf8"));
    if ("confirmNotVictim" in d) throw new UsageError(`${basename(file)}: confirmNotVictim is gone; a subject needs confirmSubject (the folded name)`);
    return { file, name: relative(args.drafts, file) || basename(file), sha256: sha256Hex(bytes), d };
  });

  const { backend, verify } = await loadBackend();
  const schema = await import("@agent-civilizations/schema");
  const failures = [];

  // ---- Release 0 scope, before anything is minted
  const release0 = args.release === "0" || isRelease0Path(args.drafts);
  if (release0) {
    const known = knownNames(drafts.map((x) => x.d));
    for (const x of drafts) for (const v of releaseZeroViolations({ ...x.d, policy }, { schema, known })) failures.push(`${x.name}: out of Release 0 scope: ${v}`);
  }

  // ---- mint every draft into a fresh emulator database, in order
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  const db = await openDb({ mode: "emulator", host, project, write: true });
  const t0 = Date.parse(start);
  const minted = []; // {x, record, reveals}
  for (const [i, x] of drafts.entries()) {
    const at = new Date(t0 + i * 60_000);
    try {
      const res = await backend.mintRecord(x.d.kind, x.d.body, (x.d.reveals ?? []).map((r) => ({ fieldPath: r.fieldPath, value: r.value })), {
        db, now: () => at, policy, own: x.d.own, confirmNotPerson: x.d.confirmNotPerson, confirmSubject: x.d.confirmSubject,
        subjectAllowlist: x.d.subjectAllowlist, id: x.d.id,
      });
      minted.push({ x, record: res.record, reveals: res.reveals });
    } catch (err) {
      failures.push(`${x.name}: the mint REFUSED it: ${err?.code ? `[${err.code}] ` : ""}${err?.message ?? err}`);
      break; // later drafts may depend on this one
    }
  }
  const day = start.slice(0, 10);
  let sealedDay = null;
  if (args.seal && minted.length > 0) {
    const next = new Date(t0 + 24 * 36e5);
    const sealed = await backend.sealLedgerPending({ db, now: () => new Date(`${next.toISOString().slice(0, 10)}T10:00:00.000Z`) });
    sealedDay = sealed.includes(day) ? day : null;
  }

  // ---- export and run the real verifier
  const snap = async (c) => (await db.collection(c).get()).docs.map((d) => d.data());
  const records = (await snap("ledger")).sort((a, b) => a.seq - b.seq);
  const checkpoints = (await snap("ledgerCheckpoints")).sort((a, b) => (a.id < b.id ? -1 : 1));
  const head = (await db.collection("ledgerHead").doc("main").get()).data() ?? null;
  const revealDocs = await snap("ledgerReveals");
  mkdirSync(join(outDir, "export"), { recursive: true, mode: 0o700 });
  const ledgerFile = join(outDir, "export", "ledger.json");
  const revealsFile = join(outDir, "export", "reveals.json");
  writeFileSync(ledgerFile, JSON.stringify({ records, checkpoints, head }, null, 2));
  writeFileSync(revealsFile, JSON.stringify(revealDocs, null, 2), { mode: 0o600 });
  const vr = (a) => spawnSync(process.execPath, [VERIFY, ...a], { encoding: "utf8", timeout: 120_000 });
  const vLedger = vr(["--ledger", ledgerFile]);
  const vReveals = vr(["--ledger", ledgerFile, "--reveals", revealsFile]);
  console.log(`verify --ledger          exit ${vLedger.status}`);
  console.log(`verify --ledger --reveals exit ${vReveals.status}`);
  if (vLedger.status !== 0) failures.push(`verify --ledger exited ${vLedger.status}:\n${(vLedger.stdout + vLedger.stderr).slice(-400)}`);
  if (vReveals.status !== 0) failures.push(`verify --reveals exited ${vReveals.status}:\n${(vReveals.stdout + vReveals.stderr).slice(-400)}`);

  // ---- the cards
  const byId = new Map(records.map((r) => [r.id, r]));
  const revealOf = (recId, path) => revealDocs.find((r) => r.recordId === recId && r.fieldPath === path)?.value;
  const names = new Map(records.filter((r) => r.kind === "subject").map((r) => [r.id, r.name]));
  const nameOf = (id) => names.get(id) ?? "an unnamed party";
  const retracted = new Set(verify.effectiveRetractions ? [...verify.effectiveRetractions(records).byId.keys()] : []);
  const known = knownNames(drafts.map((x) => x.d));
  const cpDayOf = (rec) => checkpoints.find((c) => c.seq >= rec.seq)?.id ?? null;
  const asSources = (v) => (Array.isArray(v) ? v.filter((s) => s && typeof s.url === "string") : []);

  const claims = records.filter((r) => r.kind === "claim");
  const gradeClaim = (c) => {
    const urls = asSources(revealOf(c.id, "/sourcesC")).map((s) => s.url);
    return {
      id: c.id, scope: c.scope, evidenceType: c.evidenceType, hedges: c.hedges ?? [],
      claimantDomain: urls[0] ? registrable(hostOf(urls[0])) : "", sourceUrls: urls, citesUrls: [],
    };
  };
  const disputed = new Set(records.filter((r) => r.kind === "dispute").map((r) => r.targetId));
  const gradeOfHack = (hackId) => schema.gradeAi(claims.filter((c) => c.objectId === hackId).map(gradeClaim), { retractedIds: retracted, disputedIds: disputed });
  const descriptorOf = (h) => schema.descriptor({ victimClass: h.victimClass, sector: h.sector, country: h.country });

  const cards = [];
  const banned = []; // every composed string, to count at the end
  const manifestDrafts = [];
  const sayBlock = (label, text) => {
    const hit = schema.findBanned(text);
    banned.push({ label, text, hit });
    return `- ${label} [${hit.length ? `FAIL: ${hit.map(String).join(" ")}` : "PASS"}]\n  > ${text.replace(/\n/g, "\n  > ")}`;
  };
  for (const m of minted) {
    const rec = byId.get(m.record.id) ?? m.record;
    const cp = cpDayOf(rec);
    const bannedBefore = banned.length;
    const lines = [];
    lines.push(`## ${rec.seq} · ${rec.kind} · ${rec.id}`);
    lines.push(`draft ${m.x.name}  sha256 ${m.x.sha256}`);
    lines.push(cp ? `sealed in the checkpoint of ${cp}` : "not sealed yet (a record is sealed the night after the day it is minted)");
    lines.push("", "### IN THE CHAIN (public, permanent)", "```json", JSON.stringify(rec, null, 2), "```");
    if (rec.kind === "subject") lines.push(`NOTE: the subject name ${JSON.stringify(rec.name)} is clear text in the chain. It cannot be withdrawn.`);
    const rv = m.reveals ?? [];
    lines.push("", "### REVEALED (fetched live, withdrawable)");
    if (rv.length === 0) lines.push("(none)");
    const warns = [];
    const say = [];
    for (const r of rv) {
      lines.push(`- ${r.fieldPath}: ${JSON.stringify(r.value)}`);
      const strs = new Set();
      collectStrings(r.value, 0, strs);
      for (const s of strs) {
        if (/^https?:\/\//.test(s)) continue;
        const hit = schema.findBanned(s);
        banned.push({ label: `${rec.id}${r.fieldPath}`, text: s, hit });
        if (hit.length) say.push(`- reveal ${r.fieldPath} [FAIL: ${hit.map(String).join(" ")}]\n  > ${s}`);
        for (const p of personLikeRuns(s, schema.isPersonLikeName, known)) warns.push(`WARN person-like text in ${r.fieldPath}: ${JSON.stringify(p)}`);
      }
    }
    if (rec.kind === "subject" && schema.isPersonLikeName(rec.name)) warns.push(`WARN the subject name ${JSON.stringify(rec.name)} looks like a person's name`);
    let verdict = "";
    if (rec.kind === "hack") {
      const g = gradeOfHack(rec.id);
      const ctxDay = cp ?? sealedDay ?? day;
      say.push(sayBlock("victim descriptor", descriptorOf(rec)));
      say.push(sayBlock("AI claim line", g.grade === "none-known" ? schema.noClaimLine(ctxDay) : schema.gradeStatement(g.grade, ctxDay)));
      const v = revealOf(rec.id, "/victimC") ?? {};
      const inc = schema.inclusion({
        id: rec.id, nature: rec.hackType, completed: true, occurred: rec.occurred, firstDisclosedAt: rec.firstDisclosedAt,
        campaignAnchors: rec.campaignAnchors ?? {}, identityAnchor: Boolean(v.victimQid || v.incidentQid || v.cik || v.hibpSlug || v.secAccession?.length),
        inclusionBasis: rec.inclusionBasis ?? [], aiGrade: g.grade,
      });
      verdict = `inclusion (${schema.INCLUSION_RULE}): ${inc.included ? "INCLUDED" : "not included"}; gate ${inc.gate.ok ? "ok" : `failed (${inc.gate.failures.join(", ")})`}; path ${inc.path ?? "none"}; axes ${inc.axes.join("+") || "none"}${inc.pathA ? "; Path A (AI claim)" : ""}${inc.warnings.length ? `; warnings: ${inc.warnings.join(" | ")}` : ""}`;
    } else if (rec.kind === "claim") {
      const hack = byId.get(rec.objectId);
      const sources = asSources(revealOf(rec.id, "/sourcesC"));
      const quote = revealOf(rec.id, "/verbatimC");
      const action = rec.agentAction;
      const line =
        rec.predicate === "ai-agent-unauthorized-action" && action
          ? schema.agentClaimLine({
              claimant: nameOf(rec.claimantId), statedAt: rec.statedAt, model: (rec.subjectIds ?? []).map(nameOf).join(" and "),
              deployer: nameOf(action.deployerId), evaluator: action.evaluatorId ? nameOf(action.evaluatorId) : undefined,
              reached: hack ? descriptorOf(hack) : "an unnamed party",
            })
          : schema.claimLine({
              claimant: nameOf(rec.claimantId), statedAt: rec.statedAt, subjects: (rec.subjectIds ?? []).map(nameOf),
              hack: hack ? descriptorOf(hack) : "an unnamed party", quote: typeof quote === "string" ? quote : null,
              source: sources[0] ? hostOf(sources[0].url) : undefined, hedges: rec.hedges ?? [],
            });
      say.push(sayBlock("claim line", line));
      if (rec.hedges?.length) say.push(sayBlock("hedges", schema.hedgeSentence(rec.hedges)));
      if (typeof quote === "string") verdict = `quote: ${schema.wordCount(quote)} words (limit ${schema.MAX_QUOTE_WORDS})`;
    }
    lines.push("", "### AS THE PAGES WILL SAY IT", ...(say.length ? say : ["(no composed sentence for this kind)"]));
    lines.push("", "### CHECKS", `draft sha256 ${m.x.sha256}`);
    if (verdict) lines.push(verdict);
    lines.push(...warns, warns.length ? "" : "no person-like text found");
    cards.push(lines.join("\n"));
    manifestDrafts.push({
      file: m.x.name, sha256: m.x.sha256, id: rec.id, kind: rec.kind, seq: rec.seq,
      banned: banned.slice(bannedBefore).some((b) => b.hit.length) ? "FAIL" : "PASS",
      warnings: warns, verdict,
    });
  }

  // ---- the agent-initiated headline, as the list page composes it
  const gradeOf = (hackId) => gradeOfHack(hackId).grade;
  const partOf = new Map(records.filter((r) => r.kind === "hack" && r.partOf).map((r) => [r.id, r.partOf]));
  const summary = schema.summariseAgentCount(
    claims.map((c) => ({ id: c.id, objectId: c.objectId, predicate: c.predicate, claimantRole: c.claimantRole, agentAction: c.agentAction })),
    gradeOf,
    { retractedIds: retracted, partOf },
  );
  const headline = `Agent-initiated incidents, rule ${schema.AGENT_RULE}: ${summary.incidents} as disclosed (${summary.completed} completed, ${summary.attempted} attempted), from ${summary.claims} ${summary.claims === 1 ? "statement" : "statements"} (${summary.selfDisclosedClaims} by the lab or evaluator itself). ${schema.AGENT_COUNT_CAPTION}`;
  const headBanned = schema.findBanned(headline);
  banned.push({ label: "agent-count headline", text: headline, hit: headBanned });

  const bannedFails = banned.filter((b) => b.hit.length);
  for (const b of bannedFails) failures.push(`banned wording in ${b.label}: ${b.hit.map(String).join(" ")}`);

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const md = [
    "# Release preview",
    "",
    `drafts ${args.drafts}  ·  ${minted.length} of ${drafts.length} minted  ·  emulator ${project}  ·  ${new Date().toISOString()}`,
    `verify --ledger exit ${vLedger.status}  ·  verify --ledger --reveals exit ${vReveals.status}  ·  banned-wording check ${bannedFails.length ? `FAIL (${bannedFails.length})` : `PASS (${banned.length} strings)`}`,
    "",
    "CLEARTEXT BELOW. This file is under private/ and must never be committed, pasted into a ticket, or sent to anyone who has not been cleared to see the reveals.",
    "",
    "## Headline",
    `- agent count [${headBanned.length ? "FAIL" : "PASS"}]\n  > ${headline}`,
    "",
    ...(failures.length ? ["## PROBLEMS", ...failures.map((f) => `- ${f}`), ""] : []),
    ...cards.flatMap((c) => [c, ""]),
  ].join("\n");
  writeFileSync(join(outDir, "cards.md"), md, { mode: 0o600 });
  chmodSync(join(outDir, "cards.md"), 0o600);
  writeFileSync(
    join(outDir, "manifest.json"),
    JSON.stringify({ generatedAt: new Date().toISOString(), draftsDir: args.drafts, verifyExit: { ledger: vLedger.status, reveals: vReveals.status }, ok: failures.length === 0, drafts: manifestDrafts }, null, 2),
    { mode: 0o600 },
  );
  console.log(`\nwrote ${join(outDir, "cards.md")} (${cards.length} card(s))`);
  for (const f of failures) console.error(`PREVIEW PROBLEM: ${f}`);
  console.log(failures.length ? `PREVIEW FAILED (${failures.length})` : "PREVIEW OK: both verifier exit codes 0, wording check passed");

  if (args.serve && failures.length === 0) {
    const port = args.port ?? "3100";
    console.log(`\nserving the real pages on http://127.0.0.1:${port}/hacks from the emulator (Ctrl-C to stop)`);
    const base = `http://${host}/v1/projects/${project}/databases/(default)/documents`;
    const child = spawn("npx", ["next", "dev", "-p", port, "-H", "127.0.0.1"], {
      cwd: join(REPO, "apps/web"), stdio: "inherit",
      env: { ...process.env, AC_HACKS_PUBLIC: "1", AC_HACKS_LISTED: "1", NEXT_PUBLIC_FIRESTORE_BASE: base, FIRESTORE_BASE: base },
    });
    await new Promise((resolve) => {
      const stop = () => {
        child.kill();
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      child.on("close", resolve);
    });
  }
  return failures.length ? 1 : 0;
}

run(main);
