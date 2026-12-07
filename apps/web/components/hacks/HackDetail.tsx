"use client";
import { useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import {
  AI_GRADE_RULE,
  agentClaimLine,
  claimLine,
  disputeLine,
  getSourcePolicy,
  gradeAi,
  gradeStatement,
  noClaimLine,
  type GradeClaim,
  type GradeResult,
  type Hedge,
} from "@agent-civilizations/schema";
import { computeLedgerHash } from "@agent-civilizations/verify";
import "@/components/hacks/hacks.css";
import { HashBlock } from "@/components/HashBlock";
import { Tick } from "@/components/marks";
import { RevealText, Unavailable, VerifiedMark, useReveal } from "@/components/hacks/Reveal";
import { hackDescriptor, cap } from "@/lib/hack-view";
import { loadLedger, resolveReveal } from "@/lib/ledger-client";
import {
  dayOf,
  fuzzyText,
  hostOf,
  humanSlug,
  isSafeHttpUrl,
  ofKind,
  registrableDomain,
  retractionIndex,
  type RetractionInfo,
  sealedDayFor,
  sliceForHack,
  str,
  strs,
  withdrawalIndex,
  type Checkpoint,
  type LedgerRec,
  type Withdrawn,
} from "@/lib/ledger-model";

const REPLY_SLOT =
  "Named on this page? You can add a response at legal@agentcivilizations.org. We publish responses of up to 300 words unedited, " +
  "except for length and the removal of other people's personal data, within 14 days, as a dispute entry linked from here. " +
  "We acknowledge every request within 72 hours.";

interface SourceRef {
  sourceId: string;
  url: string;
  title?: string;
  publishedAt?: string;
}
function asSources(v: unknown): SourceRef[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (x): x is SourceRef => !!x && typeof x === "object" && typeof (x as SourceRef).url === "string",
  );
}

/** A revealed source list as links. Only http(s) URLs are links. */
function SourceLinks({ sources }: { sources: SourceRef[] }) {
  return (
    <ul className="source-list">
      {sources.map((s, i) => (
        <li key={`${s.url}${i}`} className="source-item">
          {isSafeHttpUrl(s.url) ? (
            <a href={s.url} target="_blank" rel="noreferrer noopener">
              {s.title || hostOf(s.url) || s.url}
            </a>
          ) : (
            <span>
              {s.title || s.url} <span className="mono dim">(link withheld: unsupported scheme)</span>
            </span>
          )}
          {(s.title || s.publishedAt) && (
            <div className="domain">
              {s.title ? hostOf(s.url) : ""}
              {s.title && s.publishedAt ? " · " : ""}
              {s.publishedAt ? `published ${s.publishedAt}` : ""}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function ClaimItem({
  claim,
  hack,
  names,
  withdrawals,
  retracted,
  disputed,
}: {
  claim: LedgerRec;
  hack: LedgerRec;
  names: Map<string, string>;
  withdrawals: Map<string, Withdrawn>;
  retracted?: RetractionInfo;
  disputed: boolean;
}) {
  const quote = useReveal(claim, "/verbatimC", withdrawals);
  const src = useReveal(claim, "/sourcesC", withdrawals);
  const quoteText = quote?.phase === "verified" && typeof quote.value === "string" ? quote.value : null;
  const sources = src?.phase === "verified" ? asSources(src.value) : [];
  const name = (id: string) => names.get(id) ?? "an unnamed party";
  const hedges = strs(claim, "hedges") as Hedge[];
  const statedAt = str(claim, "statedAt");
  const subjects = strs(claim, "subjectIds").map(name);
  const action = claim.agentAction as
    | { deployerId: string; evaluatorId?: string }
    | undefined;
  const label = sources[0] ? hostOf(sources[0].url) : undefined;

  const line =
    str(claim, "predicate") === "ai-agent-unauthorized-action" && action
      ? agentClaimLine({
          claimant: name(str(claim, "claimantId")),
          statedAt,
          model: subjects.join(" and "),
          deployer: name(action.deployerId),
          evaluator: action.evaluatorId ? name(action.evaluatorId) : undefined,
          reached: hackDescriptor(hack),
        })
      : claimLine({
          claimant: name(str(claim, "claimantId")),
          statedAt,
          subjects,
          hack: hackDescriptor(hack),
          quote: quoteText,
          source: label,
          hedges,
        });
  const agent = str(claim, "predicate") === "ai-agent-unauthorized-action" && action;

  return (
    <li className={`hack-claim${retracted ? " retracted" : ""}`} id={claim.id}>
      <div className="dmeta">
        <span>{humanSlug(str(claim, "predicate")).toUpperCase()}</span>
        <span>{humanSlug(str(claim, "claimantRole")).toUpperCase()}</span>
        <span>{humanSlug(str(claim, "evidenceType")).toUpperCase()}</span>
        <span>SCOPE {str(claim, "scope").toUpperCase()}</span>
      </div>
      {retracted && (
        <p className="panel superseded" role="note">
          {retracted.via === "direct" ? "Retracted" : retracted.via === "hack" ? "Retracted because its hack was retracted" : "Retracted because a subject it names was retracted"}{" "}
          on <span className="mono">{retracted.date}</span> (
          <span className="mono">{humanSlug(retracted.reason)}</span>). It stays on the record, unedited.
        </p>
      )}
      <p>{line}</p>
      {agent && hedges.length > 0 && <p className="dim">{hedges.map((h) => humanSlug(h)).join(" · ")}</p>}
      {agent && quoteText && (
        <blockquote className="hack-quote">
          “{quoteText}”
        </blockquote>
      )}
      <p className="mono hack-revealstatus">
        {!quote || !src ? (
          <span className="dim">reading the reveals…</span>
        ) : quote.phase === "verified" && src.phase === "verified" ? (
          <VerifiedMark what="quotation and its sources" />
        ) : (
          <>
            {quote.phase !== "verified" && (
              <Unavailable state={quote} rec={claim} fieldPath="/verbatimC" withdrawals={withdrawals} />
            )}{" "}
            {src.phase !== "verified" && (
              <Unavailable state={src} rec={claim} fieldPath="/sourcesC" withdrawals={withdrawals} />
            )}
          </>
        )}
      </p>
      {sources.length > 0 && <SourceLinks sources={sources} />}
      {disputed && <p className="mono dim">DISPUTED: see the statement below.</p>}
    </li>
  );
}

function DisputeItem({
  dispute,
  names,
  withdrawals,
  retracted,
}: {
  dispute: LedgerRec;
  names: Map<string, string>;
  withdrawals: Map<string, Withdrawn>;
  retracted?: RetractionInfo;
}) {
  const stmt = useReveal(dispute, "/statementC", withdrawals);
  const src = useReveal(dispute, "/sourcesC", withdrawals);
  const text = stmt?.phase === "verified" && typeof stmt.value === "string" ? stmt.value : null;
  const link = src?.phase === "verified" ? asSources(src.value)[0] : undefined;
  return (
    <li className={`hack-claim${retracted ? " retracted" : ""}`} id={dispute.id}>
      {retracted && (
        <p className="panel superseded" role="note">
          A response was retracted on <span className="mono">{retracted.date}</span> (
          <span className="mono">{humanSlug(retracted.reason)}</span>). It stays on the record, unedited, and is not hidden.
        </p>
      )}
      <p>
        {disputeLine({
          party: names.get(str(dispute, "partyId")) ?? "A named party",
          date: dayOf(dispute.recordedAt),
          text,
          link: link && isSafeHttpUrl(link.url) ? hostOf(link.url) : undefined,
        })}
      </p>
      <p className="mono hack-revealstatus">
        {!stmt ? (
          <span className="dim">reading the reveal…</span>
        ) : stmt.phase === "verified" ? (
          <VerifiedMark what="statement" />
        ) : (
          <Unavailable state={stmt} rec={dispute} fieldPath="/statementC" withdrawals={withdrawals} />
        )}
      </p>
      {link && isSafeHttpUrl(link.url) && (
        <p>
          <a href={link.url} target="_blank" rel="noreferrer noopener">
            {link.title || hostOf(link.url)}
          </a>
        </p>
      )}
    </li>
  );
}

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="prov-line">
      <span className="k">{k}</span>
      {children}
    </div>
  );
}

export function HackDetail({
  hackId,
  initialRecords,
  checkpoints: initialCheckpoints,
}: {
  /** null on the shell page, which reads the id from the address. */
  hackId: string | null;
  initialRecords: LedgerRec[];
  checkpoints: Checkpoint[];
}) {
  const path = usePathname();
  const id =
    hackId ??
    (path?.startsWith("/hacks/") ? decodeURIComponent(path.slice("/hacks/".length).split("/")[0] ?? "") : null);

  const [records, setRecords] = useState<LedgerRec[]>(initialRecords);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>(initialCheckpoints);
  const [loaded, setLoaded] = useState(initialRecords.length > 0);
  const [live, setLive] = useState<"idle" | "failed">("idle");

  // The built page is a snapshot; the ledger as it stands now replaces it.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    loadLedger()
      .then((l) => {
        if (cancelled) return;
        const slice = sliceForHack(l.records, id);
        if (slice.length > 0) setRecords(slice);
        setCheckpoints(l.checkpoints);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setLive("failed");
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const hack = records.find((r) => r.kind === "hack" && r.id === id) ?? null;
  const claims = useMemo(
    () =>
      ofKind(records, "claim")
        .filter((c) => str(c, "objectId") === id)
        .sort((a, b) => str(a, "statedAt").localeCompare(str(b, "statedAt")) || a.seq - b.seq),
    [records, id],
  );
  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of ofKind(records, "subject")) m.set(s.id, str(s, "name"));
    return m;
  }, [records]);
  const withdrawals = useMemo(() => withdrawalIndex(records), [records]);
  const retractions = useMemo(() => retractionIndex(records), [records]);
  const disputes = ofKind(records, "dispute");
  const disputedIds = useMemo(() => new Set(disputes.map((d) => str(d, "targetId"))), [disputes]);

  // The grade needs each claim's sources, which are reveals: read them live.
  const [grade, setGrade] = useState<GradeResult | null>(null);
  useEffect(() => {
    if (!hack) return;
    let cancelled = false;
    (async () => {
      const inputs: GradeClaim[] = [];
      for (const c of claims) {
        const s = await resolveReveal(c, "/sourcesC", withdrawals);
        const urls = s.phase === "verified" ? asSources(s.value).map((x) => x.url) : [];
        inputs.push({
          id: c.id,
          scope: str(c, "scope") as GradeClaim["scope"],
          evidenceType: str(c, "evidenceType") as GradeClaim["evidenceType"],
          hedges: strs(c, "hedges") as Hedge[],
          claimantDomain: urls[0] ? registrableDomain(hostOf(urls[0])) : "",
          sourceUrls: urls,
          citesUrls: [],
        });
      }
      const g = gradeAi(inputs, {
        retractedIds: new Set(retractions.keys()),
        disputedIds,
      });
      if (!cancelled) setGrade(g);
    })();
    return () => {
      cancelled = true;
    };
  }, [hack, claims, retractions, disputedIds, withdrawals]);

  const [recompute, setRecompute] = useState<"idle" | "running" | "match" | "mismatch">("idle");

  if (!id) return <p className="mono dim">No record requested. See <a href="/hacks">the hack ledger</a>.</p>;
  if (!hack) {
    return loaded ? (
      <p className="mono dim">
        No such record in the ledger{live === "failed" ? ", and the live ledger could not be read just now" : ""}.{" "}
        <a href="/hacks">Back to the hack ledger</a>.
      </p>
    ) : (
      <p className="mono dim">retrieving the record…</p>
    );
  }

  const desc = hackDescriptor(hack);
  const sealed = sealedDayFor(Math.max(hack.seq, ...claims.map((c) => c.seq), ...disputes.map((d) => d.seq)), checkpoints);
  const myDay = sealedDayFor(hack.seq, checkpoints);
  const opendb = (hack.provenance ?? []).filter((p) => p.use === "open-db-value");
  const hackRetracted = retractions.get(hack.id);

  async function doRecompute() {
    setRecompute("running");
    try {
      const h = await computeLedgerHash(hack as unknown as Parameters<typeof computeLedgerHash>[0]);
      setRecompute(h === hack!.contentHash ? "match" : "mismatch");
    } catch {
      setRecompute("mismatch");
    }
  }

  return (
    <>
      <div className="dmeta" style={{ marginBottom: "10px" }}>
        <span>HACK LEDGER</span>
        <span>{humanSlug(str(hack, "hackType")).toUpperCase()}</span>
        <span>RECORD No. {hack.seq}</span>
      </div>
      <h1>{cap(desc)}</h1>
      <p className="preamble">
        <RevealText
          rec={hack}
          fieldPath="/titleC"
          withdrawals={withdrawals}
          what="title"
          render={(v) => <strong>{String(v)}</strong>}
        />
      </p>
      <p>
        <RevealText
          rec={hack}
          fieldPath="/summaryC"
          withdrawals={withdrawals}
          what="summary"
          render={(v) => <>{String(v)}</>}
        />
      </p>
      {hackRetracted && (
        <div className="panel superseded" role="note">
          <span className="caps panel-label">Retracted</span>
          <p>
            This record was retracted on <span className="mono">{hackRetracted.date}</span> (
            <span className="mono">{humanSlug(hackRetracted.reason)}</span>). It stays on the record, unedited.
          </p>
        </div>
      )}

      <div className="panel hack-facts">
        <span className="caps panel-label">The record</span>
        <Fact k="type">{humanSlug(str(hack, "hackType"))}</Fact>
        <Fact k="occurred">{fuzzyText(hack.occurred)}</Fact>
        <Fact k="first disclosed">{fuzzyText(hack.firstDisclosedAt)}</Fact>
        <Fact k="sector">{humanSlug(str(hack, "sector"))}</Fact>
        <Fact k="country">{str(hack, "country")}</Fact>
        <Fact k="victim class">{str(hack, "victimClass")}</Fact>
        <Fact k="named victim">
          <RevealText
            rec={hack}
            fieldPath="/victimC"
            withdrawals={withdrawals}
            what="name"
            render={(v) => <>{String((v as { name?: unknown })?.name ?? "")}</>}
          />
        </Fact>
        {str(hack, "partOf") && (
          <Fact k="part of">
            <a href={`/hacks/${encodeURIComponent(str(hack, "partOf"))}`}>{str(hack, "partOf")}</a>
          </Fact>
        )}
        <Fact k="recorded">{hack.recordedAt}</Fact>
      </div>

      <h3>AI-involvement claims</h3>
      <div className="panel" aria-live="polite">
        <span className="caps panel-label">Claim status · rule {AI_GRADE_RULE}</span>
        {!grade ? (
          <p className="mono dim">computing from the revealed sources, in your browser…</p>
        ) : claims.length === 0 ? (
          <p>{noClaimLine(dayOf((checkpoints[checkpoints.length - 1]?.id ?? hack.recordedAt)))}</p>
        ) : sealed ? (
          <p>{gradeStatement(grade.grade, sealed)}</p>
        ) : (
          <p>
            AI claim status: {grade.grade.replace(/-/g, " ")}, under rule {AI_GRADE_RULE}. This record or a claim
            about it has not yet been sealed by a daily checkpoint, so the status may still change. This label
            summarises what has been claimed and by whom. It is not a finding that AI was or was not involved.
          </p>
        )}
        {grade?.disputed && <p className="mono dim">DISPUTED: at least one claim below has a dispute statement. Both are shown.</p>}
      </div>

      {claims.length > 0 && (
        <ul className="hack-claims">
          {claims.map((c) => (
            <ClaimItem
              key={c.id}
              claim={c}
              hack={hack}
              names={names}
              withdrawals={withdrawals}
              retracted={retractions.get(c.id)}
              disputed={disputedIds.has(c.id)}
            />
          ))}
        </ul>
      )}

      {disputes.length > 0 && (
        <>
          <h3>Disputes</h3>
          <ul className="hack-claims">
            {disputes.map((d) => (
              <DisputeItem key={d.id} dispute={d} names={names} withdrawals={withdrawals} retracted={retractions.get(d.id)} />
            ))}
          </ul>
        </>
      )}

      <h3>Sources for this record</h3>
      <HackSources hack={hack} withdrawals={withdrawals} />

      {opendb.length > 0 && (
        <>
          <h3>Attribution</h3>
          <ul className="source-list">
            {opendb.map((p, i) => {
              const pol = getSourcePolicy(p.sourceId);
              return (
                <li key={`${p.sourceId}${i}`} className="source-item">
                  <span className="mono">{p.field}</span>: {pol?.attribution ?? `Value from ${pol?.name ?? p.sourceId}`}
                  <div className="domain">licence {p.licence}</div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <div className="panel">
        <span className="caps panel-label">Provenance</span>
        <div className="prov-line">
          <span className="k">contentHash</span>
          <HashBlock hash={hack.contentHash} />
        </div>
        <div className="prov-line">
          <span className="k">prevHash</span>
          {hack.prevHash ? <HashBlock hash={hack.prevHash} /> : <span className="dim">(genesis)</span>}
        </div>
        <div className="prov-line">
          <span className="k">seq</span>
          <span>{hack.seq}</span>
        </div>
        <div className="prov-line">
          <span className="k">sealed</span>
          {myDay ? <span>in the checkpoint of {myDay}</span> : <span className="dim">not yet: its day is still open</span>}
        </div>
        <div style={{ marginTop: "16px" }}>
          <button type="button" className="certify-btn" onClick={doRecompute} disabled={recompute === "running"}>
            Recompute this record
          </button>{" "}
          <span role="status">
            {recompute === "match" && (
              <span className="mono verify-ok">
                <Tick /> RECOMPUTES TO THE STORED VALUE
              </span>
            )}
            {recompute === "mismatch" && <span className="mono verify-fail">DISCREPANCY: does not recompute</span>}
          </span>
        </div>
        <div className="prov-rule" />
        <div className="prov-line">npx @agent-civilizations/verify --ledger --record={hack.id}</div>
      </div>

      <p className="dim hack-reply">{REPLY_SLOT}</p>
      <p className="mono dim">
        <a href="/hacks/method">How this ledger works</a> · <a href="/hacks">All records</a>
      </p>
    </>
  );
}

function HackSources({ hack, withdrawals }: { hack: LedgerRec; withdrawals: Map<string, Withdrawn> }) {
  const s = useReveal(hack, "/sourcesC", withdrawals);
  if (!s) return <p className="mono dim">reading the reveal…</p>;
  if (s.phase !== "verified") {
    return (
      <p>
        <Unavailable state={s} rec={hack} fieldPath="/sourcesC" withdrawals={withdrawals} />
      </p>
    );
  }
  return (
    <>
      <SourceLinks sources={asSources(s.value)} />
      <p className="mono">
        <VerifiedMark what="source list" />
      </p>
    </>
  );
}
