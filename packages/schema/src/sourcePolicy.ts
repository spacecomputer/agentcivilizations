// The source policy: for every place the ledger may take content from,
// what its licence lets us do. The format is memo Appendix B with the
// 2026-12-06 amendments (SPDX licence ids, `titleAllowed`,
// `attributionEmitted`, `checkedAt` null where the terms were not re-read).
//
// Rules this table lives by:
//  - An id's licence fields NEVER change. A licence change at the source is
//    a NEW id. `sourcePolicy.test.mjs` compares the table to a committed
//    snapshot to enforce it.
//  - `allowed` must be a subset of `permittedUses()`. A database under an
//    open licence may contribute VALUES; a document may be QUOTED; a source
//    whose contract bars republication contributes only a link.
//  - A row with `checkedAt: null` has not had its terms read by the owner
//    and may not allow `open-db-value`. It is link-only until it is read.
//
// The licence ids are SPDX identifiers wherever one exists. Ids with no
// SPDX equivalent are listed in NON_SPDX_LICENCES with the reason:
//   US-PD               works of the US federal government (17 U.S.C. 105)
//   MITRE-ATTACK-ToU    the ATT&CK terms of use are bespoke
//   all-rights-reserved no licence granted; default copyright applies
//   no-licence-found    no statement at all; treated as all rights reserved

import { z } from "zod";

export const LicenceId = z.enum([
  "US-PD",
  "CC0-1.0",
  "CC-BY-4.0",
  "CC-BY-3.0",
  "OGL-UK-3.0",
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "MITRE-ATTACK-ToU",
  "CC-BY-NC-4.0",
  "CC-BY-SA-4.0",
  "CC-BY-NC-SA-3.0",
  "all-rights-reserved",
  "no-licence-found",
]);
export type LicenceId = z.infer<typeof LicenceId>;

export const NON_SPDX_LICENCES: Record<string, string> = {
  "US-PD": "US federal government work, 17 U.S.C. 105; SPDX has no id for it",
  "MITRE-ATTACK-ToU": "bespoke MITRE ATT&CK terms of use",
  "all-rights-reserved": "no licence granted; not a licence, a statement of its absence",
  "no-licence-found": "no statement found; treated as all rights reserved",
};

export const UseClass = z.enum(["own", "open-db-value", "quote", "link"]);
export type UseClass = z.infer<typeof UseClass>;

export interface SourcePolicyEntry {
  /** Stable. A licence change at the source = a NEW id, never an edit. */
  id: string;
  name: string;
  /** URL hosts allowed in sourcesC for this id (a host matches itself and its subdomains). */
  hosts: string[];
  /** One publication, or a collection of independent items. */
  shape: "document" | "database";
  licence: LicenceId;
  /** Where the licence or terms were read. */
  licenceUrl: string;
  /** e.g. "defillama.com/terms section 8(7)". */
  termsClauses?: string[];
  contractBarsRepublication: boolean;
  /** The exact line shown on redistribution. */
  attribution?: string;
  /** "per-value" (HIBP) or "notice" (printed once with an export). */
  attributionDisplay?: "per-value" | "notice";
  /**
   * True once the reveals endpoint and exports actually print the line.
   * Default false. While false, open-db-value from a source with an
   * attributionDisplay is refused (violation attribution-not-emitted).
   */
  attributionEmitted?: boolean;
  /** Whether a source's own title may appear in sourcesC. */
  titleAllowed: boolean;
  /** Source fields we must not ingest. */
  neverRead?: string[];
  /** Must be a subset of permittedUses(). */
  allowed: UseClass[];
  /** Never used at all. */
  excluded?: boolean;
  /** Date the owner re-read the terms, or null if not yet re-read. */
  checkedAt: string | null;
  /** Date this id was added. */
  since: string;
  notes?: string;
}

export const OPEN_LICENCES: ReadonlySet<LicenceId> = new Set<LicenceId>([
  "US-PD",
  "CC0-1.0",
  "CC-BY-4.0",
  "CC-BY-3.0",
  "OGL-UK-3.0",
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "MITRE-ATTACK-ToU",
]);

export function permittedUses(p: SourcePolicyEntry): Set<UseClass> {
  const u = new Set<UseClass>();
  if (p.excluded) return u;
  u.add("own");
  u.add("link");
  if (p.contractBarsRepublication) return u;
  if (p.shape === "document") u.add("quote");
  else if (OPEN_LICENCES.has(p.licence)) u.add("open-db-value");
  return u;
}

/** A row that contributes a URL and nothing else. */
export function isLinkOnly(p: SourcePolicyEntry): boolean {
  return !p.excluded && p.allowed.length > 0 && p.allowed.every((u) => u === "link");
}

const SINCE = "2026-12-06";
const READ = "2026-12-04"; // the memo's read-only check of the cited terms pages
const REREAD = "2026-12-11"; // terms of each row below re-read after the format freeze (current terms pages, read-only)

const vendor = (id: string, name: string, host: string[], url: string, checkedAt: string = READ, linkOnly = false): SourcePolicyEntry => ({
  id,
  name,
  hosts: host,
  shape: "document",
  licence: "all-rights-reserved",
  licenceUrl: url,
  contractBarsRepublication: false,
  titleAllowed: false,
  allowed: linkOnly ? ["link"] : ["own", "quote", "link"],
  checkedAt,
  since: SINCE,
  notes: linkOnly
    ? "Link only. Re-read 2026-12-11: no terms we could read support quoting or restating from this source, so a link is all we keep."
    : "No licence statement read; facts restated in our words, quotes are commitments.",
});

export const SOURCE_POLICY: SourcePolicyEntry[] = [
  {
    id: "wikidata",
    name: "Wikidata",
    hosts: ["wikidata.org"],
    shape: "database",
    licence: "CC0-1.0",
    licenceUrl: "https://www.wikidata.org/wiki/Wikidata:Licensing",
    contractBarsRepublication: false,
    titleAllowed: false,
    allowed: ["open-db-value", "link"],
    checkedAt: REREAD,
    since: SINCE,
    notes: "QIDs go in victimC (committed), never in a clear field.",
  },
  {
    id: "us-gov",
    name: "US government (cisa.gov, ic3.gov, fbi.gov, justice.gov, sec.gov, treasury.gov)",
    hosts: ["cisa.gov", "ic3.gov", "fbi.gov", "justice.gov", "sec.gov", "treasury.gov"],
    shape: "document",
    licence: "US-PD",
    licenceUrl: "https://www.usa.gov/government-works",
    contractBarsRepublication: false,
    titleAllowed: true,
    allowed: ["own", "quote", "link"],
    checkedAt: REREAD,
    since: SINCE,
    notes: "CISA KEV may become a separate database row.",
  },
  {
    id: "uk-gov",
    name: "UK government (gov.uk, aisi.gov.uk, ncsc.gov.uk)",
    hosts: ["gov.uk", "aisi.gov.uk", "ncsc.gov.uk"],
    shape: "document",
    licence: "OGL-UK-3.0",
    licenceUrl: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    contractBarsRepublication: false,
    titleAllowed: false,
    allowed: ["own", "quote", "link"],
    checkedAt: REREAD,
    since: SINCE,
    notes: "OGL applies where stated. The AISI page carries no licence statement, so restate facts only.",
  },
  {
    id: "hibp-breaches",
    name: "Have I Been Pwned breaches",
    hosts: ["haveibeenpwned.com"],
    shape: "database",
    licence: "CC-BY-4.0",
    licenceUrl: "https://haveibeenpwned.com/API/v3",
    attribution: "Have I Been Pwned (https://haveibeenpwned.com), CC BY 4.0",
    attributionDisplay: "per-value",
    titleAllowed: false,
    neverRead: ["Description", "Attribution"],
    contractBarsRepublication: false,
    allowed: ["open-db-value", "link"],
    checkedAt: REREAD,
    since: SINCE,
    notes: "Per-value display is the register's own stricter choice than HIBP's request.",
  },
  {
    id: "eurepoc-v1.2",
    name: "EuRepoC cyber incident database, release 1.2",
    hosts: ["eurepoc.eu", "doi.org", "zenodo.org"],
    shape: "database",
    licence: "CC-BY-4.0",
    licenceUrl: "https://doi.org/10.5281/zenodo.11108195",
    attribution: "European Repository of Cyber Incidents (EuRepoC), CC BY 4.0, doi:10.5281/zenodo.11108195",
    attributionDisplay: "notice",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["open-db-value", "link"],
    checkedAt: REREAD,
    since: SINCE,
    notes: "Structured values only. Attribution wording to be confirmed by the owner before it is emitted.",
  },
  {
    id: "eurepoc-live",
    name: "EuRepoC live database",
    hosts: ["eurepoc.eu"],
    shape: "database",
    licence: "CC-BY-NC-4.0",
    licenceUrl: "https://eurepoc.eu/",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: READ,
    since: SINCE,
  },
  {
    id: "mitre-attack",
    name: "MITRE ATT&CK",
    hosts: ["attack.mitre.org"],
    shape: "database",
    licence: "MITRE-ATTACK-ToU",
    licenceUrl: "https://attack.mitre.org/resources/legal-and-branding/terms-of-use/",
    attributionDisplay: "notice",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: null,
    since: SINCE,
    notes:
      "Terms of use not re-read. Link-only until they are read and a NOTICE ships with exports. " +
      "C-ids as clear campaign anchors are a separate decision (anchors are identifiers, not copied text).",
  },
  {
    id: "mstic-naming",
    name: "Microsoft threat actor naming",
    hosts: ["learn.microsoft.com"],
    shape: "database",
    licence: "CC-BY-4.0",
    licenceUrl: "https://learn.microsoft.com/en-us/unified-secops-platform/microsoft-threat-actor-naming",
    attributionDisplay: "notice",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: null,
    since: SINCE,
    notes: "Not re-read. Link-only until read and a NOTICE ships with exports.",
  },
  {
    id: "misp-galaxy",
    name: "MISP galaxy",
    hosts: ["github.com"],
    shape: "database",
    // The data is CC0 and the code BSD-2-Clause. The more conditional of the
    // two is recorded until the repository's own statement is read.
    licence: "BSD-2-Clause",
    licenceUrl: "https://github.com/MISP/misp-galaxy",
    attributionDisplay: "notice",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: null,
    since: SINCE,
    notes: "Not re-read. Link-only until read and a NOTICE ships with exports.",
  },
  vendor("anthropic", "Anthropic", ["anthropic.com"], "https://www.anthropic.com/", REREAD),
  vendor("openai", "OpenAI", ["openai.com"], "https://openai.com/", REREAD),
  vendor("huggingface", "Hugging Face", ["huggingface.co"], "https://huggingface.co/", REREAD),
  vendor("google-ai", "Google AI", ["ai.google"], "https://ai.google/", REREAD),
  vendor("bloomberg", "Bloomberg", ["bloomberg.com"], "https://www.bloomberg.com/", READ, true),
  vendor("bleepingcomputer", "BleepingComputer", ["bleepingcomputer.com"], "https://www.bleepingcomputer.com/", READ, true),
  vendor("therecord-media", "The Record", ["therecord.media"], "https://therecord.media/", READ, true),
  {
    id: "hackmageddon",
    name: "Hackmageddon",
    hosts: ["hackmageddon.com"],
    shape: "database",
    licence: "no-licence-found",
    licenceUrl: "https://www.hackmageddon.com/",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: READ,
    since: SINCE,
    notes: "Reading checklist only.",
  },
  {
    id: "comparitech",
    name: "Comparitech",
    hosts: ["comparitech.com"],
    shape: "database",
    licence: "all-rights-reserved",
    licenceUrl: "https://www.comparitech.com/",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: READ,
    since: SINCE,
    notes: "Licence page and footer contradict each other. Reading checklist only.",
  },
  {
    id: "wikipedia-lists",
    name: "Wikipedia lists",
    hosts: ["wikipedia.org"],
    shape: "database",
    licence: "CC-BY-SA-4.0",
    licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: READ,
    since: SINCE,
    notes: "Share-alike: checklist only, nothing copied.",
  },
  {
    id: "malpedia",
    name: "Malpedia",
    hosts: ["malpedia.caad.fkie.fraunhofer.de"],
    shape: "database",
    licence: "CC-BY-NC-SA-3.0",
    licenceUrl: "https://malpedia.caad.fkie.fraunhofer.de/",
    titleAllowed: false,
    contractBarsRepublication: false,
    allowed: ["link"],
    checkedAt: READ,
    since: SINCE,
  },
  {
    id: "defillama-hacks",
    name: "DefiLlama hacks",
    hosts: ["defillama.com"],
    shape: "database",
    licence: "all-rights-reserved",
    licenceUrl: "https://defillama.com/terms",
    termsClauses: [
      "defillama.com/terms section 8(4)",
      "defillama.com/terms section 8(7)",
      "defillama.com/terms section 14(4): up to USD 100,000 per violation, or actual damages proven, whichever is greater",
      "defillama.com/terms section 15: UAE law, DIAC arbitration",
    ],
    contractBarsRepublication: true,
    excluded: true,
    titleAllowed: false,
    allowed: [],
    checkedAt: READ,
    since: SINCE,
    notes: "The terms restrict republishing, reselling and commercial exploitation; they do not bar all reuse. Excluded entirely.",
  },
];

const BY_ID: ReadonlyMap<string, SourcePolicyEntry> = new Map(SOURCE_POLICY.map((p) => [p.id, p]));

export function getSourcePolicy(
  id: string,
  table: readonly SourcePolicyEntry[] = SOURCE_POLICY,
): SourcePolicyEntry | undefined {
  return table === SOURCE_POLICY ? BY_ID.get(id) : table.find((p) => p.id === id);
}

/** Does a URL host belong to a policy row (the host or any subdomain of it)? */
export function hostMatches(urlHost: string, hosts: readonly string[]): boolean {
  const h = urlHost.toLowerCase();
  return hosts.some((x) => h === x || h.endsWith("." + x));
}

/** The fields that define a licence; an id's values here never change. */
export const LICENCE_FIELDS = [
  "shape",
  "licence",
  "licenceUrl",
  "contractBarsRepublication",
  "attribution",
  "attributionDisplay",
  "excluded",
] as const;

export function licenceFingerprint(p: SourcePolicyEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of LICENCE_FIELDS) out[f] = (p as unknown as Record<string, unknown>)[f] ?? null;
  return out;
}
