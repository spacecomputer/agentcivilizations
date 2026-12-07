import type { Metadata } from "next";
import { HackDetail } from "@/components/hacks/HackDetail";
import { cap, hackDescriptor } from "@/lib/hack-view";
import { ledgerAtBuild } from "@/lib/ledger-build";
import { humanSlug, ofKind, sliceForHack, str } from "@/lib/ledger-model";

// One static page per hack in the ledger at build time, built from clear
// enums only, plus ONE shell page, /hacks/_, for everything else.
//
// Why a shell: the ledger grows between nightly builds, and with an empty
// ledger generateStaticParams would be empty, which a static export treats
// as a missing route. firebase.json rewrites /hacks/** to /hacks/_.html
// (static files win, so built pages are untouched); the shell reads the id
// from the address and reads the ledger live. Same pattern as /event.
//
// Nothing here reads a reveal. A built page contains the descriptor and the
// enums; titles, names, quotes and links are fetched by the browser.

const SHELL = "_";

// "noindex, nofollow, noarchive, nosnippet, noimageindex", on every outcome of
// this route, permanently: a withdrawal cannot recall a search cache, a cached
// copy or a snippet, and a record page carries a victim's name once revealed.
const ROBOTS = { index: false, follow: false, noarchive: true, nosnippet: true, noimageindex: true } as const;

export async function generateStaticParams() {
  const ledger = await ledgerAtBuild();
  return [{ id: SHELL }, ...ofKind(ledger.records, "hack").map((h) => ({ id: h.id }))];
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  if (id === SHELL) return { title: "Hack ledger record", robots: ROBOTS };
  const ledger = await ledgerAtBuild();
  const h = ofKind(ledger.records, "hack").find((r) => r.id === id);
  if (!h) return { title: "Record not found", robots: ROBOTS };
  const title = `${cap(hackDescriptor(h))}: ${humanSlug(str(h, "hackType"))}`;
  const url = `https://agentcivilizations.org/hacks/${encodeURIComponent(id)}`;
  return {
    title,
    description: `A ${humanSlug(str(h, "hackType"))} recorded in the hack ledger, with the claims others have made about AI involvement, as reported speech.`,
    alternates: { canonical: url },
    robots: ROBOTS,
  };
}

export default async function HackPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id === SHELL) return <HackDetail hackId={null} initialRecords={[]} checkpoints={[]} />;
  const ledger = await ledgerAtBuild();
  return <HackDetail hackId={id} initialRecords={sliceForHack(ledger.records, id)} checkpoints={ledger.checkpoints} />;
}
