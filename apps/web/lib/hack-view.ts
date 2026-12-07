// Wording helpers shared by the server pages (metadata) and the client
// components. Kept out of any "use client" module: a server page cannot call
// a function exported from one.
import { descriptor, type Sector, type VictimClass } from "@agent-civilizations/schema";
import { str, type LedgerRec } from "@/lib/ledger-model";

/** "a UK-based automaker", from the hack's clear enums. */
export function hackDescriptor(h: LedgerRec): string {
  return descriptor({
    victimClass: str(h, "victimClass") as VictimClass,
    sector: str(h, "sector") as Sector,
    country: str(h, "country"),
  });
}

export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
