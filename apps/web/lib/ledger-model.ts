// The hack ledger as the pages read it. Pure functions over records: no
// network, no React, no browser APIs, so the build and the browser share
// them and a test can run them.
//
// A ledger record holds enums, ids, dates and commitments. Everything a
// reader sees as words (titles, summaries, victim names, quotes, source
// links) is a *reveal*, fetched live by the browser and checked against its
// commitment. Nothing in this file touches a reveal's cleartext.

import type { FuzzyDate } from "@agent-civilizations/schema";
import { effectiveRetractions } from "@agent-civilizations/verify";

export interface LedgerRec {
  id: string;
  kind: string;
  seq: number;
  recordedAt: string;
  contentHash: string;
  prevHash: string | null;
  provenance?: Array<{ field: string; sourceId: string; use: string; licence: string }>;
  [k: string]: unknown;
}

export interface Checkpoint {
  id: string; // the UTC day
  seq: number; // seq of the day's last record
  firstSeq: number;
  recordCount: number;
  headHash: string;
  [k: string]: unknown;
}

export interface LedgerData {
  records: LedgerRec[];
  checkpoints: Checkpoint[];
}

/** The reveal document id for a commitment: its hex, without the `c1:`. */
export function revealDocId(c: string): string | null {
  return /^c1:[0-9a-f]{64}$/.test(c) ? c.slice(3) : null;
}

export function str(r: LedgerRec, k: string): string {
  const v = r[k];
  return typeof v === "string" ? v : "";
}
export function strs(r: LedgerRec, k: string): string[] {
  const v = r[k];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function ofKind(records: readonly LedgerRec[], kind: string): LedgerRec[] {
  return records.filter((r) => r.kind === kind);
}

export function fuzzyText(d: unknown): string {
  const f = d as FuzzyDate | undefined;
  if (!f || typeof f !== "object" || !("from" in f) || !f.from) return "not stated";
  return f.to && f.to !== f.from ? `${f.from} to ${f.to}` : f.from;
}

/** "intrusion", "supply-chain" -> "intrusion", "supply chain". */
export function humanSlug(s: string): string {
  return s.replace(/-/g, " ");
}

export function dayOf(instant: string): string {
  return instant.slice(0, 10);
}

/**
 * The records a hack's page needs: the hack, its claims, the subjects those
 * name, disputes of the hack or of those claims, retractions and
 * withdrawals that name any of them, and the charter.
 */
export function sliceForHack(records: readonly LedgerRec[], hackId: string): LedgerRec[] {
  const hack = records.find((r) => r.id === hackId && r.kind === "hack");
  if (!hack) return [];
  const claims = records.filter((r) => r.kind === "claim" && r.objectId === hackId);
  const targets = new Set<string>([hackId, ...claims.map((c) => c.id)]);
  const disputes = records.filter((r) => r.kind === "dispute" && targets.has(str(r, "targetId")));
  for (const d of disputes) targets.add(d.id);

  const subjectIds = new Set<string>();
  for (const c of claims) {
    for (const s of strs(c, "subjectIds")) subjectIds.add(s);
    subjectIds.add(str(c, "claimantId"));
    const a = c.agentAction as { deployerId?: string; evaluatorId?: string } | undefined;
    if (a?.deployerId) subjectIds.add(a.deployerId);
    if (a?.evaluatorId) subjectIds.add(a.evaluatorId);
  }
  for (const d of disputes) subjectIds.add(str(d, "partyId"));
  const subjects = records.filter((r) => r.kind === "subject" && subjectIds.has(r.id));

  // A retraction of a subject the hack's claims name also changes the page
  // (the claims under it are retracted by cascade), so it travels with it.
  const retractable = new Set<string>([...targets, ...subjectIds]);
  const retractions = records.filter(
    (r) => r.kind === "retraction" && strs(r, "retracts").some((id) => retractable.has(id)),
  );
  const withdrawals = records.filter(
    (r) =>
      r.kind === "withdrawal" &&
      (r.withdraws as Array<{ recordId: string }> | undefined)?.some((w) => targets.has(w.recordId)),
  );
  const charter = records.filter((r) => r.kind === "charter");
  return [...charter, hack, ...claims, ...subjects, ...disputes, ...retractions, ...withdrawals].sort(
    (a, b) => a.seq - b.seq,
  );
}

export interface Withdrawn {
  date: string;
  basis: string;
}

/** `${recordId}${fieldPath}` -> when and why its text was withdrawn from display. */
export function withdrawalIndex(records: readonly LedgerRec[]): Map<string, Withdrawn> {
  const out = new Map<string, Withdrawn>();
  for (const w of ofKind(records, "withdrawal")) {
    const items = (w.withdraws as Array<{ recordId: string; fieldPath: string }> | undefined) ?? [];
    for (const i of items) {
      out.set(`${i.recordId}${i.fieldPath}`, { date: dayOf(w.recordedAt), basis: str(w, "basis") });
    }
  }
  return out;
}

export interface RetractionInfo {
  /** The day (UTC) of the retraction that took effect. */
  date: string;
  reason: string;
  /** "direct": this record was retracted. "hack" / "subject": a claim whose hack / named subject was. */
  via: "direct" | "hack" | "subject";
  /** For a cascade: the retracted hack or subject that caused it. */
  rootId?: string;
}

/**
 * Effective retractions, id -> why. A thin wrapper over the verifier's
 * effectiveRetractions (first retraction wins, ignored ones do not count,
 * claims follow their hack and every subject they name), so the pages, the
 * grade and the agent count all agree with `verify --ledger`.
 */
export function retractionIndex(records: readonly LedgerRec[]): Map<string, RetractionInfo> {
  const eff = effectiveRetractions(records as unknown as Parameters<typeof effectiveRetractions>[0]);
  const out = new Map<string, RetractionInfo>();
  for (const [id, e] of eff.byId) {
    out.set(id, { date: dayOf(e.date), reason: e.reason, via: e.via, ...(e.rootId ? { rootId: e.rootId } : {}) });
  }
  return out;
}

/**
 * The first daily checkpoint whose range covers `seq`: the day this record
 * was sealed. null while its day is still open.
 */
export function sealedDayFor(seq: number, checkpoints: readonly Checkpoint[]): string | null {
  const cover = [...checkpoints]
    .filter((c) => c.firstSeq <= seq && seq <= c.seq)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
  return cover ? cover.id : null;
}

/** The host a source link points at, without a leading "www.". "" if unparseable. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Registrable-domain approximation for the grade rule's independence test:
 * the last two labels, or three when the second-level label is a short
 * generic one under a two-letter country code (co.uk, com.au).
 */
export function registrableDomain(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  if (tld.length === 2 && ["co", "com", "org", "net", "gov", "ac", "edu"].includes(sld)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/** Only http(s) URLs may become links; anything else renders as inert text. */
export function isSafeHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
