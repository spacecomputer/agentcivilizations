// Build-time reads, straight from Firestore's public REST endpoints.
//
// The site is a static export whose pages fetched everything in the
// browser, so the HTML a crawler received was 252 characters reading
// "retrieving the record". Google renders JavaScript on a second pass;
// most AI crawlers do not render at all, and 1,041 URLs sharing one title
// is a near-duplicate cluster besides. So entry and file pages are
// generated at build time with their own titles, their own text, and the
// record itself in the markup.
//
// No SDK and no credentials: the same read-open endpoints the standalone
// verifier uses, which keeps the build honest — if this can read it, so
// can any reader.

import type { Civilization, Event, Root } from "@agent-civilizations/schema";
import { get as httpsGet } from "node:https";

// Read the live database, never Next's data cache.
//
// Next patches the global fetch during a build and caches every response
// under .next/cache/fetch-cache with no expiry. Each page of the events
// collection is about 350 KB, under the 2 MB cache ceiling, so the first
// build after 2026-09-08 stored those pages and every later build replayed
// them: through December the site was rebuilt and redeployed repeatedly and
// shipped 748 entry pages while Firestore held 1,337. The other 589 served
// an empty shell whose canonical was the homepage, and the sitemap — which
// is generated live — advertised every one of them. The civilizations
// collection escaped only because its response is over 2 MB and Next
// declined to cache it.
//
// cache: "no-store" would opt the routes into dynamic rendering, which a
// static export refuses, so this module uses Node's own HTTPS client and
// Next never sees the request.
function getJson(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpsGet(url, { headers: { accept: "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`build read failed: ${res.statusCode} ${url}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error(`build read timed out: ${url}`)));
    req.on("error", reject);
  });
}

// One snapshot per build. A build runs in several worker processes and each
// reads the database for itself, so without a shared cutoff an entry
// recorded mid-build can be listed by one worker and missing from the
// worker that renders its page — publishing "No such entry" at a real
// record's permanent address. The build script stamps AC_BUILD_CUTOFF once
// and every worker inherits it; anything recorded after it waits for the
// next build, and the fall-through shell serves it to readers meanwhile.
export const BUILD_CUTOFF =
  process.env.AC_BUILD_CUTOFF ?? new Date().toISOString();

const BASE =
  process.env.FIRESTORE_BASE ??
  "https://firestore.googleapis.com/v1/projects/agent-civilizations/databases/(default)/documents";

function decodeValue(v: unknown): unknown {
  const o = v as Record<string, unknown>;
  if ("stringValue" in o) return o.stringValue;
  if ("integerValue" in o) return Number(o.integerValue);
  if ("doubleValue" in o) return o.doubleValue;
  if ("booleanValue" in o) return o.booleanValue;
  if ("nullValue" in o) return null;
  if ("timestampValue" in o) return o.timestampValue;
  if ("arrayValue" in o) return ((o.arrayValue as { values?: unknown[] }).values ?? []).map(decodeValue);
  if ("mapValue" in o) return decodeFields((o.mapValue as { fields?: Record<string, unknown> }).fields ?? {});
  return null;
}
function decodeFields(f: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) out[k] = decodeValue(v);
  return out;
}

async function collection<T>(name: string, max = 20000): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  // A build that silently truncates would publish a partial sitemap and
  // quietly drop pages, so the page cap is generous and the loop bounded.
  for (let i = 0; i < 200; i++) {
    const url = `${BASE}/${name}?pageSize=300${token ? `&pageToken=${token}` : ""}`;
    const json = (await getJson(url)) as {
      documents?: Array<{ fields: Record<string, unknown> }>;
      nextPageToken?: string;
    };
    for (const d of json.documents ?? []) out.push(decodeFields(d.fields) as T);
    token = json.nextPageToken;
    if (!token || out.length >= max) break;
  }
  return out;
}

let eventsCache: Event[] | null = null;
let civsCache: Civilization[] | null = null;

export async function allEventsAtBuild(): Promise<Event[]> {
  if (!eventsCache) {
    eventsCache = (await collection<Event>("events")).filter(
      (e) => !e.recordedAt || e.recordedAt <= BUILD_CUTOFF,
    );
  }
  return eventsCache;
}
export async function allCivilizationsAtBuild(): Promise<Civilization[]> {
  if (!civsCache) {
    civsCache = (await collection<Civilization>("civilizations")).filter(
      (c) => !c.openedAt || c.openedAt <= BUILD_CUTOFF,
    );
  }
  return civsCache;
}
export async function eventAtBuild(id: string): Promise<Event | null> {
  return (await allEventsAtBuild()).find((e) => e.id === id) ?? null;
}
export async function civilizationAtBuild(id: string): Promise<Civilization | null> {
  return (await allCivilizationsAtBuild()).find((c) => c.id === id) ?? null;
}

let rootsCache: Root[] | null = null;
export async function allRootsAtBuild(): Promise<Root[]> {
  if (!rootsCache) rootsCache = await collection<Root>("roots");
  return rootsCache;
}

/** The most recently sealed day, for a citation that resolves. */
export async function latestSealedDayAtBuild(): Promise<string | null> {
  const roots = await allRootsAtBuild();
  return roots.map((r) => r.id).sort().pop() ?? null;
}

/** Earliest occurrence in the record, for the dataset's temporal coverage. */
export async function earliestOccurrenceAtBuild(): Promise<string | null> {
  const events = await allEventsAtBuild();
  return events.map((e) => e.occurredAt).filter(Boolean).sort()[0] ?? null;
}
