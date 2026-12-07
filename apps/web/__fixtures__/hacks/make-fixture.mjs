// Regenerates ledger.json: a FICTIONAL ledger for previewing the /hacks
// pages locally. Every name, quote and URL here is invented. Nothing in this
// directory is imported by a production build (see lib/ledger-client.ts),
// and scripts/check-out.mjs looks for these values in apps/web/out.
//
//   node apps/web/__fixtures__/hacks/make-fixture.mjs
//
// Needs packages/verify built (npm run build -w @agent-civilizations/verify).
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { computeCommitment, computeLedgerHash } from "../../../../packages/verify/dist/index.js";

const here = new URL("./ledger.json", import.meta.url);
const salt = (label) => createHash("sha256").update(`fixture-salt/${label}`).digest("hex");
// 26 Crockford characters, as every ledger id has.
const id = (p, n) => `${p}_01JGGGGGGGGGGGGGGGGGGGGG${String(n).padStart(2, "0")}`;

const records = [];
const reveals = [];
let prev = null;

async function mint(body, revealSpecs = []) {
  const rec = { schema: "ledger-v1", provenance: [], refs: [], ...body, seq: records.length, prevHash: prev };
  for (const [path, value, opts = {}] of revealSpecs) {
    const s = salt(`${rec.id}${path}`);
    const c = await computeCommitment(rec.id, path, s, value);
    rec[path.slice(1)] = c;
    if (opts.omit) continue; // withdrawn: the commitment stays, the reveal is gone
    reveals.push({
      c,
      recordId: rec.id,
      fieldPath: path,
      salt: s,
      value: opts.tamper ? `${value} (altered)` : value,
      revealedAt: rec.recordedAt,
    });
  }
  rec.contentHash = await computeLedgerHash(rec);
  prev = rec.contentHash;
  records.push(rec);
  return rec;
}

const D1 = "2026-11-20T09:00:00.000Z";
const D2 = "2026-12-02T09:00:00.000Z";

await mint({
  id: id("ch", 1), kind: "charter", recordedAt: D1,
  licenseLedgerSha256: createHash("sha256").update("fixture licence").digest("hex"),
  licenseLedgerVersion: 1, commitScheme: "c1", gradeRule: "ai-grade-v1",
  agentCountRule: "agent-count-v1", inclusionRule: "ledger-inclusion-v1",
});
const subj = async (n, name, subjectKind) =>
  mint({ id: id("sj", n), kind: "subject", recordedAt: D1, name, isNaturalPerson: false, subjectKind });
const model = await subj(1, "Fictional Model One", "model");
const lab = await subj(2, "Example Lab", "evaluator");
const deployer = await subj(3, "Example Deployer", "vendor");
const vendor = await subj(4, "Example Security Vendor", "vendor");
const gov = await subj(5, "Example Agency", "government-body");

const hack1 = await mint(
  {
    id: id("hk", 1), kind: "hack", recordedAt: D1,
    provenance: [{ field: "/victimC", sourceId: "eurepoc-v1.2", use: "open-db-value", licence: "CC-BY-4.0" }],
    hackType: "intrusion", occurred: { from: "2026-03" }, firstDisclosedAt: { from: "2026-04-02" },
    sector: "automotive", country: "GB", victimClass: "organisation",
    campaignAnchors: {}, inclusionBasis: [],
  },
  [
    ["/titleC", "Fictional Motors intrusion"],
    ["/summaryC", "An invented intrusion at an invented automaker, used to preview the page."],
    ["/victimC", { name: "Fictional Motors", orgDomain: "fictional-motors.example.com" }],
    ["/sourcesC", [{ sourceId: "example-gov", url: "https://agency.example.gov/fictional-release", title: "Fictional release", publishedAt: "2026-04-02" }]],
  ],
);

const claimBase = { kind: "claim", objectId: hack1.id, scope: "incident", autonomy: "orchestrated" };
const claimA = await mint(
  {
    ...claimBase, id: id("cl", 1), recordedAt: D1, subjectIds: [model.id], predicate: "ai-assisted",
    claimantId: vendor.id, claimantRole: "security-vendor", statedAt: "2026-04-10",
    hedges: ["not-independently-verified"], evidenceType: "security-vendor",
  },
  [
    ["/verbatimC", "we observed model-written tooling in the intrusion chain"],
    ["/sourcesC", [{ sourceId: "example-vendor", url: "https://blog.vendor-one.example.com/fictional-report" }]],
  ],
);
await mint(
  {
    ...claimBase, id: id("cl", 2), recordedAt: D1, subjectIds: [model.id], predicate: "ai-assisted",
    claimantId: gov.id, claimantRole: "government", statedAt: "2026-05-01",
    hedges: [], evidenceType: "government-advisory",
  },
  [
    ["/verbatimC", "the actor used a commercial model to draft scripts"],
    ["/sourcesC", [{ sourceId: "example-gov", url: "https://agency.example.gov/fictional-advisory" }]],
  ],
);
await mint(
  {
    ...claimBase, id: id("cl", 3), recordedAt: D1, subjectIds: [model.id],
    predicate: "ai-agent-unauthorized-action", claimantId: lab.id, claimantRole: "evaluator",
    statedAt: "2026-06-01", autonomy: "autonomous", hedges: ["not-independently-verified"],
    evidenceType: "model-vendor-firstparty",
    agentAction: {
      context: "test-escape", harmedParty: "third-party", outcome: "completed",
      actionKinds: ["unauthorized-access"], deployerId: deployer.id, evaluatorId: lab.id,
      disclosedIncidentCount: 1,
    },
  },
  [
    ["/verbatimC", "the run reached a system outside the test"],
    ["/sourcesC", [{ sourceId: "example-press", url: "https://press.example.org/fictional-post" }]],
  ],
);
await mint(
  { id: id("dp", 1), kind: "dispute", recordedAt: D2, targetId: claimA.id, partyId: deployer.id },
  [
    ["/statementC", "We dispute the characterisation of this tooling."],
    ["/sourcesC", [{ sourceId: "example-press", url: "https://press.example.org/fictional-reply" }]],
  ],
);

// A second hack whose title was withdrawn from display, and whose claim's
// reveal has been tampered with: both the notice and the failure show.
const hack2 = await mint(
  {
    id: id("hk", 2), kind: "hack", recordedAt: D2, hackType: "theft",
    occurred: { from: "2026-08-15" }, firstDisclosedAt: { from: "2026-08-20" },
    sector: "crypto", country: "multi", victimClass: "organisation",
    campaignAnchors: {}, inclusionBasis: [],
  },
  [
    ["/titleC", "Example Exchange theft", { omit: true }],
    ["/summaryC", "An invented theft from an invented exchange."],
    ["/victimC", { name: "Example Exchange" }],
    ["/sourcesC", [{ sourceId: "example-gov", url: "https://agency.example.gov/fictional-theft" }]],
  ],
);
await mint(
  {
    kind: "claim", objectId: hack2.id, scope: "incident", autonomy: "assisted", id: id("cl", 4),
    recordedAt: D2, subjectIds: [model.id], predicate: "ai-targeted", claimantId: vendor.id,
    claimantRole: "security-vendor", statedAt: "2026-08-25", hedges: ["statement-via-press"],
    evidenceType: "journalist-inference",
  },
  [
    ["/verbatimC", "the thieves appeared to probe the exchange's own assistant", { tamper: true }],
    ["/sourcesC", [{ sourceId: "example-press", url: "https://press.example.org/fictional-theft-story" }]],
  ],
);
await mint({
  id: id("wd", 1), kind: "withdrawal", recordedAt: D2,
  withdraws: [{ recordId: hack2.id, fieldPath: "/titleC", c: hack2.titleC }], basis: "editorial",
});

const checkpoint = {
  id: "2026-11-20",
  firstSeq: 0,
  seq: records.filter((r) => r.recordedAt === D1).length - 1,
  recordCount: records.filter((r) => r.recordedAt === D1).length,
  headHash: records.filter((r) => r.recordedAt === D1).at(-1).contentHash,
  prevCheckpointHash: null,
  computedAt: "2026-11-21T00:10:00.000Z",
};

writeFileSync(here, JSON.stringify({ note: "FICTIONAL. Local preview only.", records, checkpoints: [checkpoint], reveals }, null, 2) + "\n");
console.log(`wrote ${records.length} records, ${reveals.length} reveals`);
