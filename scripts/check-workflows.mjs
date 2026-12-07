#!/usr/bin/env node
// Lint for .github/workflows. The nightly refresh fetches an export of the
// ledger's reveals (cleartext, deletable on request) so check-out.mjs can prove
// none of it reached the build. That file must never be published. This fails
// if any workflow that runs scripts/ledger/export.mjs has an upload-artifact
// step after it (line order inside one file).
//
//   node scripts/check-workflows.mjs [dir]       default .github/workflows
// Exit codes: 0 clean, 1 violation.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** @returns {string[]} one message per violation */
export function lintWorkflow(name, text) {
  const lines = text.split("\n");
  const code = (l) => !l.trim().startsWith("#");
  const exportAt = lines.findIndex((l) => code(l) && /ledger\/export\.mjs/.test(l));
  if (exportAt < 0) return [];
  const out = [];
  lines.forEach((l, i) => {
    if (i > exportAt && code(l) && /upload-artifact/.test(l)) {
      out.push(`${name}:${i + 1}: upload-artifact after the reveals export (line ${exportAt + 1}); the export must never be published`);
    }
  });
  return out;
}

export function lintDir(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .flatMap((f) => lintWorkflow(f, readFileSync(join(dir, f), "utf8")));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = lintDir(process.argv[2] ?? ".github/workflows");
  for (const p of problems) console.error(`FAIL ${p}`);
  if (problems.length) process.exit(1);
  console.log("check-workflows: ok");
}
