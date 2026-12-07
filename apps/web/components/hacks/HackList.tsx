"use client";
import { useEffect, useMemo, useState } from "react";
import { AGENT_COUNT_CAPTION, AGENT_RULE, gradeAi, summariseAgentCount, type AiGrade, type GradeClaim, type Hedge } from "@agent-civilizations/schema";
import { RevealText } from "@/components/hacks/Reveal";
import { cap, hackDescriptor } from "@/lib/hack-view";
import { loadLedger, resolveReveal } from "@/lib/ledger-client";
import {
  fuzzyText,
  hostOf,
  humanSlug,
  ofKind,
  registrableDomain,
  retractionIndex,
  str,
  strs,
  withdrawalIndex,
  type LedgerRec,
} from "@/lib/ledger-model";

/**
 * The index. The list itself (descriptor, type, date) is in the built HTML;
 * titles are live reveals, and the page refreshes the list from the ledger
 * as it stands now.
 */
export function HackList({ initialRecords }: { initialRecords: LedgerRec[] }) {
  const [records, setRecords] = useState<LedgerRec[]>(initialRecords);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadLedger()
      .then((l) => !cancelled && setRecords(l.records))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  const retractions = useMemo(() => retractionIndex(records), [records]);
  const hacks = useMemo(
    () =>
      ofKind(records, "hack")
        .filter((h) => !retractions.has(h.id))
        .sort((a, b) => fuzzyFrom(b).localeCompare(fuzzyFrom(a)) || b.seq - a.seq),
    [records, retractions],
  );
  const withdrawals = useMemo(() => withdrawalIndex(records), [records]);

  // The headline for agent-initiated incidents, read-time, rule agent-count-v1.
  const [agent, setAgent] = useState<ReturnType<typeof summariseAgentCount> | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const claims = ofKind(records, "claim");
      const retracted = new Set(retractions.keys());
      const byHack = new Map<string, GradeClaim[]>();
      for (const c of claims) {
        const s = await resolveReveal(c, "/sourcesC", withdrawals);
        const urls = s.phase === "verified" && Array.isArray(s.value) ? (s.value as Array<{ url?: string }>).map((x) => x.url ?? "") : [];
        const g: GradeClaim = {
          id: c.id,
          scope: str(c, "scope") as GradeClaim["scope"],
          evidenceType: str(c, "evidenceType") as GradeClaim["evidenceType"],
          hedges: strs(c, "hedges") as Hedge[],
          claimantDomain: urls[0] ? registrableDomain(hostOf(urls[0])) : "",
          sourceUrls: urls,
          citesUrls: [],
        };
        byHack.set(str(c, "objectId"), [...(byHack.get(str(c, "objectId")) ?? []), g]);
      }
      const gradeOf = (hackId: string): AiGrade => gradeAi(byHack.get(hackId) ?? [], { retractedIds: retracted }).grade;
      const partOf = new Map<string, string>();
      for (const h of ofKind(records, "hack")) if (str(h, "partOf")) partOf.set(h.id, str(h, "partOf"));
      const summary = summariseAgentCount(
        claims.map((c) => ({
          id: c.id,
          objectId: str(c, "objectId"),
          predicate: str(c, "predicate"),
          claimantRole: str(c, "claimantRole") as never,
          agentAction: c.agentAction as never,
        })),
        gradeOf,
        { retractedIds: retracted, partOf },
      );
      if (!cancelled) setAgent(summary);
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [records, withdrawals, retractions]);

  return (
    <>
      {agent && agent.claims > 0 && (
        <div className="panel">
          <span className="caps panel-label">Agent-initiated incidents · rule {AGENT_RULE}</span>
          <p>
            <span className="stat-value">{agent.incidents}</span> as disclosed: {agent.completed} completed, {agent.attempted}{" "}
            attempted, from {agent.claims} {agent.claims === 1 ? "statement" : "statements"} ({agent.selfDisclosedClaims} by the
            lab or evaluator itself).
          </p>
          <p className="dim">{AGENT_COUNT_CAPTION}</p>
        </div>
      )}
      {failed && <p className="mono dim">The live ledger could not be read just now; showing the list as built.</p>}
      {hacks.length === 0 ? (
        <p className="dim">No records are in the ledger yet.</p>
      ) : (
        <div className="register">
          {hacks.map((h) => (
            <article className="drow" key={h.id}>
              <div className="drail">
                <span>No. {h.seq}</span>
                <span>{fuzzyText(h.occurred)}</span>
              </div>
              <div className="dbody">
                <h3 className="dtitle">
                  <a href={`/hacks/${encodeURIComponent(h.id)}`}>{cap(hackDescriptor(h))}</a>
                </h3>
                <p className="dsummary">
                  <RevealText
                    rec={h}
                    fieldPath="/titleC"
                    withdrawals={withdrawals}
                    what="title"
                    render={(v) => <>{String(v)}</>}
                  />
                </p>
                <div className="dmeta">
                  <span>{humanSlug(str(h, "hackType")).toUpperCase()}</span>
                  <span>{humanSlug(str(h, "sector")).toUpperCase()}</span>
                  <span className="mono">{h.id}</span>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}

function fuzzyFrom(h: LedgerRec): string {
  const o = h.occurred as { from?: string } | undefined;
  return o?.from ?? "";
}
