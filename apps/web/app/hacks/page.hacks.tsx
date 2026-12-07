import type { Metadata } from "next";
import { HackList } from "@/components/hacks/HackList";
import { ledgerAtBuild } from "@/lib/ledger-build";

// The hack ledger index. This file exists in the build only while
// hacksPublic is true (next.config.js pageExtensions): the extension
// `.hacks.tsx` is not a route otherwise.
export const metadata: Metadata = {
  title: "Hack ledger",
  description:
    "A public ledger of significant cyber incidents and the claims others have made about AI involvement in them, recorded as reported speech with a published grading rule.",
  alternates: { canonical: "https://agentcivilizations.org/hacks" },
  // noindex, nofollow while the owner decides; takedowns cannot recall a search cache.
  robots: { index: false, follow: false },
};

export default async function HacksPage() {
  const ledger = await ledgerAtBuild();
  // Hacks, plus the retractions and withdrawals that change how they show. Titles and
  // every other word come from live reveals in the browser.
  const initial = ledger.records.filter((r) => ["hack", "retraction", "withdrawal"].includes(r.kind));
  return (
    <>
      <span className="caps kicker">Hack ledger</span>
      <h1>Cyber incidents and the claims made about AI in them</h1>
      <p className="preamble">
        Each record is a hash-chained entry. Each claim about AI involvement is reported speech: who said it, when,
        with what evidence, and what the register has not verified. Names, titles and quotations are not in these
        pages. Your browser fetches them live and checks each one against its commitment.{" "}
        <a href="/hacks/method">How this ledger works</a>.
      </p>
      <div className="rule-double" />
      <HackList initialRecords={initial} />
    </>
  );
}
