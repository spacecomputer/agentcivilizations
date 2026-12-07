// Build-time read of the ledger for the hack pages. Clear fields only: the
// build never reads `ledgerReveals`, so no name, title, quote or URL can
// reach a static file from here. (scripts/check-out.mjs checks that too.)
//
// The same plain-HTTPS approach as build-data.ts, for the same reason:
// Next's patched fetch caches responses across builds.

import { readFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { join } from "node:path";
import { decodeFields } from "@/lib/firestore-rest";
import type { Checkpoint, LedgerData, LedgerRec } from "@/lib/ledger-model";

const BASE = (
  process.env.FIRESTORE_BASE ??
  "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents"
).replace(/\/+$/, "");

// An https:// base is the real thing; an http:// base is a local Firestore
// emulator or a test server (FIRESTORE_BASE), so the reader picks by protocol.
function getJson(url: string): Promise<unknown> {
  const get = url.startsWith("http://") ? httpGet : httpsGet;
  return new Promise((resolve, reject) => {
    const req = get(url, { headers: { accept: "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`ledger build read failed: ${res.statusCode} ${url}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error(`ledger build read timed out: ${url}`)));
    req.on("error", reject);
  });
}

async function collection<T>(name: string): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  for (let i = 0; i < 100; i++) {
    const url = `${BASE}/${name}?pageSize=300${token ? `&pageToken=${token}` : ""}`;
    const json = (await getJson(url)) as {
      documents?: Array<{ fields: Record<string, unknown> }>;
      nextPageToken?: string;
    };
    for (const d of json.documents ?? []) out.push(decodeFields(d.fields) as T);
    token = json.nextPageToken;
    if (!token) break;
  }
  return out;
}

let cached: Promise<LedgerData> | null = null;

/**
 * The ledger at build time. AC_HACKS_FIXTURE=1 reads the fictional sample
 * under __fixtures__ instead of the network (local preview and the proof
 * build); it is never set in a deploy.
 */
export function ledgerAtBuild(): Promise<LedgerData> {
  cached ??= (async (): Promise<LedgerData> => {
    if (process.env.AC_HACKS_FIXTURE === "1") {
      const f = JSON.parse(readFileSync(join(process.cwd(), "__fixtures__/hacks/ledger.json"), "utf8")) as {
        records: LedgerRec[];
        checkpoints: Checkpoint[];
      };
      return { records: f.records, checkpoints: f.checkpoints };
    }
    const records = (await collection<LedgerRec>("ledger")).sort((a, b) => a.seq - b.seq);
    const checkpoints = (await collection<Checkpoint>("ledgerCheckpoints")).sort((a, b) => a.id.localeCompare(b.id));
    return { records, checkpoints };
  })();
  return cached;
}
