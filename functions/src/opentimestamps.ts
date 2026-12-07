// OpenTimestamps root anchoring.
//
// After computeDailyRoot writes roots/{day} with a fresh merkleRoot, we
// submit that root to the free public OpenTimestamps calendar servers.
// They return an incomplete `.ots` proof (fire-and-forget), which we
// persist on the Root doc as base64. A weekly upgrade pass calls
// OpenTimestamps.upgrade() once Bitcoin has confirmed the calendar's
// aggregation transaction (usually within a few hours), which attaches
// the Bitcoin block header to the proof — at that point the .ots is a
// standalone, no-server-required cryptographic proof that our merkleRoot
// existed at least as early as that block's timestamp.
//
// Any reader can independently verify with `ots verify -d <digest>` (or the
// JS lib). NOTE the digest: stampRoot hands the library sha256(merkleRoot)
// and DetachedTimestampFile.fromBytes hashes what it is handed, so the
// committed message is sha256(sha256(merkleRoot bytes)) — confirmed against
// the served proof for 2026-09-01, which contains ccea5ee5… and not
// 332cae52…. Do not "fix" this by passing messageBytes: seven roots are
// already anchored under the double hash and a proof is never re-issued.
// /verify prints the shell that computes it. No trust in us, no trust in the
// calendars, no trust in Firestore — only trust in Bitcoin.
//
// Root fields are documented as append-only-attestations, not immutable:
// see docs/DESIGN.md — Root.merkleRoot itself never changes, but the
// attestations about it (otsProof, otsUpgradedAt, otsBitcoinBlockHeight)
// may be appended after the day is sealed.

import { getFirestore } from "firebase-admin/firestore";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import ots from "javascript-opentimestamps";

const { DetachedTimestampFile, Ops, Timestamp } = ots as unknown as {
  DetachedTimestampFile: {
    fromBytes: (op: unknown, bytes: Uint8Array) => unknown;
    deserialize: (bytes: Uint8Array) => unknown;
  };
  Ops: { OpSHA256: new () => unknown };
  Timestamp: unknown;
  stamp: (dtf: unknown) => Promise<void>;
  upgrade: (dtf: unknown) => Promise<boolean>;
  verify: (
    detached: unknown,
    original: unknown,
  ) => Promise<Record<string, { timestamp: number; height: number }>>;
};

// Convert a hex string (a merkleRoot) to Uint8Array — this IS the
// message we're timestamping. The verifier reconstructs the same bytes
// from the same hex string.
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

// SHA-256 in Node — needed because the OTS lib expects a bytes-in-hash
// detached file; the file "content" for us is the merkleRoot bytes.
async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

// Submit the merkleRoot to the OpenTimestamps calendars. Returns the raw
// (incomplete) .ots proof bytes; caller stores as base64 on the root doc.
export async function stampRoot(merkleRoot: string): Promise<Uint8Array> {
  const messageBytes = hexToBytes(merkleRoot);
  const hashBytes = await sha256(messageBytes);
  // Our "file" for OTS is the sha256(merkleRoot bytes). The detached
  // timestamp binds the calendar attestation to that hash.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detached = (DetachedTimestampFile as any).fromBytes(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    new (Ops as any).OpSHA256(),
    hashBytes,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (ots as any).stamp(detached);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (detached as any).serializeToBytes();
}

export interface UpgradeResult {
  upgraded: boolean;
  bitcoinBlockHeight: number | null;
  bitcoinTimestamp: number | null;
  serializedProof: Uint8Array;
}

// Attempt to upgrade an incomplete .ots proof by asking calendars for
// their Bitcoin attestation. If Bitcoin has confirmed the aggregation,
// this attaches the block header to the proof and the proof becomes
// standalone-verifiable.
export async function upgradeProof(
  proofBytes: Uint8Array,
): Promise<UpgradeResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detached = (DetachedTimestampFile as any).deserialize(proofBytes);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const upgraded = await (ots as any).upgrade(detached);
  // Verify to extract the Bitcoin block height if available.
  let bitcoinBlockHeight: number | null = null;
  let bitcoinTimestamp: number | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const attestations = await (ots as any).verify(detached, detached);
    if (attestations && attestations.bitcoin) {
      bitcoinBlockHeight = attestations.bitcoin.height ?? null;
      bitcoinTimestamp = attestations.bitcoin.timestamp ?? null;
    }
  } catch {
    // upgrade may succeed while verify still lacks the header
  }
  return {
    upgraded,
    bitcoinBlockHeight,
    bitcoinTimestamp,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    serializedProof: (detached as any).serializeToBytes(),
  };
}

// Optional parameters shared by the three entry points below. The defaults
// are the events register's `roots` collection, so every existing caller is
// unchanged. The ledger passes ("ledgerCheckpoints", "headHash").
export interface OtsTarget {
  /** Firestore handle. Defaults to getFirestore(). */
  db?: FirebaseFirestore.Firestore;
  /** The stamping call. Defaults to stampRoot (the OpenTimestamps calendars). */
  stamp?: (hex: string) => Promise<Uint8Array>;
}

// Best-effort: attaches an .ots proof to a Root doc (or, with `coll` and
// `field`, to any sealed doc that holds a hex digest in `field`). The
// message stamped is always stampRoot(<hex>), so the /verify double-hash
// recipe is the same for both streams.
export async function anchorDailyRoot(
  day: string,
  coll: string = "roots",
  field: string = "merkleRoot",
  target: OtsTarget = {},
): Promise<void> {
  const db = target.db ?? getFirestore();
  const ref = db.collection(coll).doc(day);
  const snap = await ref.get();
  if (!snap.exists) return;
  const root = snap.data() as Record<string, unknown> & { otsProof?: string };
  if (root.otsProof) return; // already stamped
  const digest = root[field];
  if (typeof digest !== "string" || !/^([0-9a-f]{2})+$/.test(digest)) {
    console.warn("ots stamp skipped: no hex digest in", coll, day, field);
    return;
  }
  try {
    const proof = await (target.stamp ?? stampRoot)(digest);
    await ref.update({
      otsProof: bytesToBase64(proof),
      otsStampedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.warn("ots stamp failed for", day, err);
  }
}

// Stamp every root that has none. A stamp that failed on the night (a
// calendar server down) was never tried again, so that day's root stood
// without a Bitcoin anchor for good. The nightly job calls this after
// sealing, so each night retries every earlier miss.
export async function stampMissing(
  coll: string = "roots",
  field: string = "merkleRoot",
  target: OtsTarget = {},
): Promise<{ attempted: number; stamped: number }> {
  const db = target.db ?? getFirestore();
  const snap = await db.collection(coll).get();
  let attempted = 0;
  let stamped = 0;
  for (const d of snap.docs) {
    if ((d.data() as { otsProof?: string }).otsProof) continue;
    attempted++;
    try {
      await anchorDailyRoot(d.id, coll, field, target);
      if (((await d.ref.get()).data() as { otsProof?: string }).otsProof) stamped++;
    } catch (err) {
      console.warn("ots retry failed for", d.id, err);
    }
  }
  return { attempted, stamped };
}

// Weekly upgrade pass — walk roots with an incomplete proof and try to
// attach the Bitcoin block header. Idempotent; safe to run repeatedly.
export async function upgradeAllPendingProofs(
  coll: string = "roots",
  target: Pick<OtsTarget, "db"> = {},
): Promise<{
  attempted: number;
  upgraded: number;
}> {
  const db = target.db ?? getFirestore();
  const snap = await db
    .collection(coll)
    .where("otsProof", "!=", null)
    .get();
  let attempted = 0;
  let upgraded = 0;
  for (const doc of snap.docs) {
    const r = doc.data() as {
      otsProof?: string;
      otsBitcoinBlockHeight?: number;
    };
    if (!r.otsProof) continue;
    if (r.otsBitcoinBlockHeight) continue; // already attached
    attempted++;
    try {
      const result = await upgradeProof(base64ToBytes(r.otsProof));
      const update: Record<string, unknown> = {
        otsProof: bytesToBase64(result.serializedProof),
        otsCheckedAt: new Date().toISOString(),
      };
      if (result.bitcoinBlockHeight !== null) {
        update.otsBitcoinBlockHeight = result.bitcoinBlockHeight;
        update.otsBitcoinTimestamp = result.bitcoinTimestamp;
        update.otsUpgradedAt = new Date().toISOString();
        upgraded++;
      }
      await doc.ref.update(update);
    } catch (err) {
      console.warn("ots upgrade failed for", doc.id, err);
    }
  }
  return { attempted, upgraded };
}
