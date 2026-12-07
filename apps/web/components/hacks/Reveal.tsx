"use client";
import { useEffect, useState, type ReactNode } from "react";
import { withdrawnNotice, type WithdrawalBasis } from "@agent-civilizations/schema";
import { Tick } from "@/components/marks";
import { isWithdrawn, resolveReveal, type RevealState } from "@/lib/ledger-client";
import type { LedgerRec, Withdrawn } from "@/lib/ledger-model";

/** The reveal behind one commitment of a record, fetched live and checked. */
export function useReveal(
  rec: LedgerRec | null,
  fieldPath: string,
  withdrawals?: ReadonlyMap<string, Withdrawn>,
): RevealState | null {
  const id = rec?.id;
  const c = rec ? rec[fieldPath.slice(1)] : undefined;
  // A withdrawal record is authoritative: the answer is known without a fetch,
  // and no reveal that exists anywhere can override it.
  const withdrawn = rec ? isWithdrawn(rec, fieldPath, withdrawals) : false;
  const [state, setState] = useState<RevealState | null>(null);
  useEffect(() => {
    if (!rec || withdrawn) return;
    let cancelled = false;
    setState(null);
    resolveReveal(rec, fieldPath, withdrawals).then((s) => !cancelled && setState(s));
    return () => {
      cancelled = true;
    };
    // The record's id and commitment identify the reveal; the object may be a new copy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, c, fieldPath, withdrawn]);
  return withdrawn ? { phase: "gone" } : state;
}

export function VerifiedMark({ what = "text" }: { what?: string }) {
  return (
    <span className="verify-ok mono hack-verified" title={`This ${what} was recomputed against its commitment in your browser.`}>
      <Tick size={11} />
      <span>verified</span>
      <span className="sr-only"> : this {what} recomputed to its commitment in your browser</span>
    </span>
  );
}

/**
 * The notice for text that is not on screen. A withdrawn field gets the T6
 * wording with its date and basis from the withdrawal record; anything else
 * missing is said plainly, without guessing why.
 */
export function Unavailable({
  state,
  rec,
  fieldPath,
  withdrawals,
}: {
  state: RevealState;
  rec: LedgerRec;
  fieldPath: string;
  withdrawals: Map<string, Withdrawn>;
}) {
  if (state.phase === "mismatch") {
    return (
      <span className="mono verify-fail">
        A reveal exists for this text but does not recompute to its commitment, so it is not shown.
      </span>
    );
  }
  if (state.phase === "error") {
    return <span className="mono dim">This text could not be retrieved just now. The record and its seal are unaffected.</span>;
  }
  const w = withdrawals.get(`${rec.id}${fieldPath}`);
  return (
    <span className="dim hack-withdrawn" role="note">
      {w
        ? withdrawnNotice(w.date, w.basis as WithdrawalBasis)
        : "This text has been withdrawn or is unavailable. The entry and its seal remain."}
    </span>
  );
}

/**
 * Renders a revealed value once it has verified; otherwise the notice. Never
 * renders text that failed its check.
 */
export function RevealText({
  rec,
  fieldPath,
  withdrawals,
  render,
  what,
}: {
  rec: LedgerRec;
  fieldPath: string;
  withdrawals: Map<string, Withdrawn>;
  render: (value: unknown) => ReactNode;
  what?: string;
}) {
  const s = useReveal(rec, fieldPath, withdrawals);
  if (!s) return <span className="mono dim">reading the reveal…</span>;
  if (s.phase !== "verified") {
    return <Unavailable state={s} rec={rec} fieldPath={fieldPath} withdrawals={withdrawals} />;
  }
  return (
    <>
      {render(s.value)} <VerifiedMark what={what} />
    </>
  );
}
