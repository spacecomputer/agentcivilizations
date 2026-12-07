// A small, fully fictional ledger built with the package's own functions.
// Every name here is invented: Example Corp, Fictional Motors, example.com.
// Used by ledger.test.mjs and ledger-cli.test.mjs.

import { computeCommitment, computeLedgerHash, getAtPointer } from "../../dist/index.js";

export const ulid = (n) => `01JY${String(n).padStart(22, "0")}`;
const salt = (n) => Uint8Array.from({ length: 32 }, (_, i) => (n * 7 + i) % 256);
const saltHex = (n) => Buffer.from(salt(n)).toString("hex");

export const clone = (x) => JSON.parse(JSON.stringify(x));

/** Build the ledger, its checkpoints, its head, and the reveals for every commitment. */
export async function buildFixture() {
  const records = [];
  const reveals = [];
  let saltN = 1;

  // Commit `value` at `path` of record `id`; returns the commitment.
  const commit = async (id, path, value) => {
    const n = saltN++;
    const c = await computeCommitment(id, path, salt(n), value);
    reveals.push({ c, recordId: id, fieldPath: path, salt: saltHex(n), value, revealedAt: "2026-12-01T00:00:00.000Z" });
    return c;
  };
  const mint = async (body, recordedAt) => {
    const prev = records[records.length - 1];
    const rec = {
      schema: "ledger-v1",
      provenance: [],
      refs: [],
      ...body,
      recordedAt,
      seq: records.length,
      prevHash: prev ? prev.contentHash : null,
    };
    rec.contentHash = await computeLedgerHash(rec);
    records.push(rec);
    return rec;
  };

  // Day 1: charter and two subjects.
  const ch = `ch_${ulid(1)}`;
  await mint(
    {
      id: ch,
      kind: "charter",
      licenseLedgerSha256: "a".repeat(64),
      licenseLedgerVersion: 1,
      commitScheme: "c1",
      gradeRule: "ai-grade-v1",
      agentCountRule: "agent-count-v1",
      inclusionRule: "ledger-inclusion-v1",
    },
    "2026-12-01T10:00:00.000Z",
  );
  const sjLab = `sj_${ulid(2)}`;
  await mint({ id: sjLab, kind: "subject", name: "Example Lab", isNaturalPerson: false, subjectKind: "evaluator" }, "2026-12-01T10:05:00.000Z");
  const sjModel = `sj_${ulid(3)}`;
  await mint({ id: sjModel, kind: "subject", name: "Example Model 1", isNaturalPerson: false, subjectKind: "model" }, "2026-12-01T10:06:00.000Z");

  // Day 2: a hack, and a claim about it.
  const hk = `hk_${ulid(4)}`;
  const hackBody = async (id, extra = {}) => ({
    id,
    kind: "hack",
    hackType: "intrusion",
    occurred: { from: "2026-05-01", to: "2026-05-31" },
    firstDisclosedAt: { from: "2026-06-10" },
    sector: "manufacturing",
    country: "GB",
    victimClass: "organisation",
    campaignAnchors: { cve: ["CVE-2026-0001"] },
    inclusionBasis: [],
    titleC: await commit(id, "/titleC", "Example Corp network intrusion"),
    summaryC: await commit(id, "/summaryC", "An intrusion at Example Corp, reported by the company."),
    victimC: await commit(id, "/victimC", { name: "Example Corp", orgDomain: "example.com" }),
    sourcesC: await commit(id, "/sourcesC", [{ sourceId: "example-press", url: "https://example.com/report" }]),
    ...extra,
  });
  await mint(await hackBody(hk), "2026-12-02T09:00:00.000Z");

  const cl = `cl_${ulid(5)}`;
  await mint(
    {
      id: cl,
      kind: "claim",
      objectId: hk,
      subjectIds: [sjModel],
      predicate: "ai-agent-unauthorized-action",
      scope: "incident",
      claimantId: sjLab,
      claimantRole: "evaluator",
      statedAt: "2026-12-02",
      autonomy: "autonomous",
      hedges: ["statement-via-press"],
      evidenceType: "victim-statement",
      agentAction: { context: "test-escape", outcome: "completed" },
      verbatimC: await commit(cl, "/verbatimC", "we assess with high confidence"),
      sourcesC: await commit(cl, "/sourcesC", [{ sourceId: "example-press", url: "https://example.com/post" }]),
    },
    "2026-12-02T11:00:00.000Z",
  );

  // Day 3: a second hack, a dispute, and the withdrawal of the second hack's victim.
  const hk2 = `hk_${ulid(6)}`;
  const hack2 = await mint(await hackBody(hk2, { partOf: hk, victimClass: "organisation", country: "DE" }), "2026-12-03T08:00:00.000Z");
  const dp = `dp_${ulid(7)}`;
  await mint(
    {
      id: dp,
      kind: "dispute",
      targetId: cl,
      partyId: sjLab,
      statementC: await commit(dp, "/statementC", "Fictional Motors disputes the wording of this claim."),
      sourcesC: await commit(dp, "/sourcesC", [{ sourceId: "example-press", url: "https://example.com/dispute" }]),
    },
    "2026-12-03T09:00:00.000Z",
  );
  const victimC = hack2.victimC;
  const wd = `wd_${ulid(8)}`;
  await mint(
    { id: wd, kind: "withdrawal", basis: "privacy", withdraws: [{ recordId: hk2, fieldPath: "/victimC", c: victimC }] },
    "2026-12-03T10:00:00.000Z",
  );
  // A retraction names a list of earlier records (1 to 10, none the charter).
  const rt = `rt_${ulid(9)}`;
  await mint({ id: rt, kind: "retraction", retracts: [dp], reason: "misclassified" }, "2026-12-03T10:30:00.000Z");
  // The withdrawn reveal is deleted, as withdraw.mjs does.
  const withdrawnIdx = reveals.findIndex((r) => r.c === victimC);
  const [withdrawnReveal] = reveals.splice(withdrawnIdx, 1);

  // Checkpoints, one per completed day: head hash, firstSeq..seq, links.
  const checkpoints = [];
  let first = 0;
  for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    const inDay = records.filter((r) => r.recordedAt.startsWith(day));
    const last = inDay[inDay.length - 1];
    const prev = checkpoints[checkpoints.length - 1];
    checkpoints.push({
      id: day,
      seq: last.seq,
      firstSeq: first,
      recordCount: inDay.length,
      headHash: last.contentHash,
      prevCheckpointHash: prev ? prev.headHash : null,
      computedAt: `${new Date(Date.parse(`${day}T00:00:00Z`) + 86400000 + 1800000).toISOString()}`,
    });
    first = last.seq + 1;
  }
  const lastRec = records[records.length - 1];
  const head = { seq: lastRec.seq, headHash: lastRec.contentHash, recordedAt: lastRec.recordedAt };

  return {
    records,
    checkpoints,
    head,
    reveals,
    ids: { ch, sjLab, sjModel, hk, cl, hk2, dp, wd, rt },
    now: new Date("2026-12-05T12:00:00.000Z"),
    withdrawnC: victimC,
    withdrawnReveal,
    getAtPointer,
  };
}

/** Re-seal a record after editing it, so a tamper is internally consistent. */
export async function reseal(rec) {
  rec.contentHash = await computeLedgerHash(rec);
  return rec;
}
