// The c1 commitment scheme: a salted, domain-separated SHA-256 commitment
// to one field of one ledger record.
//
//   c = "c1:" + hex(SHA-256(
//         utf8("agentciv/commit/v1") 0x00 utf8(recordId) 0x00
//         utf8(fieldPath) 0x00 salt[32] utf8(canonicalize(value)) ))
//
// The commitment goes into the hashed ledger record. The cleartext, the
// salt and the value live in a deletable `ledgerReveals` document. Anyone
// holding both can check them here, in Node or in a browser (WebCrypto
// only). Deleting the reveal makes the commitment unlinkable to its value.
//
// The salt is 32 fresh random bytes per field per record and is never
// reused. Values must be well-formed Unicode (no lone surrogate: JSON
// storage would turn it into U+FFFD and the reveal could never verify).
// A new commitment also requires NFC; checking an existing one does not,
// because verifyReveal hashes exactly the bytes it is given and must not
// depend on the Unicode tables of the engine it runs on. Ids and paths
// must not contain NUL. A salt given as a string is 64 lower-case hex.

import { canonicalize, hexToBytes } from "./index.js";
import { bytesToHex, sha256Bytes } from "./util.js";

export const COMMITMENT_RE = /^c1:[0-9a-f]{64}$/;

const DOMAIN = "agentciv/commit/v1";

/** A `ledgerReveals/{hex}` document. `salt` is 64 hex characters. */
export interface Reveal {
  c: string;
  recordId: string;
  fieldPath: string;
  salt: string;
  value: unknown;
  revealedAt?: string;
}

/** 32 fresh random bytes from the platform CSPRNG. */
export function newSalt(): Uint8Array {
  const salt = new Uint8Array(32);
  crypto.getRandomValues(salt);
  return salt;
}

/** True when the string holds no lone surrogate. */
function wellFormed(s: string): boolean {
  const f = (s as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof f === "function") return f.call(s);
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

function assertCommittable(value: unknown, path: string, requireNfc: boolean, depth = 0): void {
  if (depth > 64) throw new Error(`commitment value nests too deeply at ${path.slice(0, 40)}`);
  if (value === undefined) throw new Error(`commitment value is undefined at ${path || "/"}`);
  if (typeof value === "function" || typeof value === "bigint" || typeof value === "symbol") {
    throw new Error(`commitment value has an unsupported type at ${path || "/"}`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`commitment value is not a finite number at ${path || "/"}`);
  }
  if (typeof value === "string") {
    if (!wellFormed(value)) throw new Error(`commitment value has a lone surrogate at ${path || "/"}`);
    if (requireNfc && value.normalize("NFC") !== value) throw new Error(`commitment value is not NFC at ${path || "/"}`);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertCommittable(v, `${path}/${i}`, requireNfc, depth + 1));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!wellFormed(k)) throw new Error(`commitment key has a lone surrogate at ${path}`);
    if (requireNfc && k.normalize("NFC") !== k) throw new Error(`commitment key is not NFC at ${path}/${k}`);
    if (v !== undefined) assertCommittable(v, `${path}/${k}`, requireNfc, depth + 1);
  }
}

function toSaltBytes(salt: Uint8Array | string): Uint8Array {
  if (typeof salt === "string" && !/^[0-9a-f]{64}$/.test(salt)) {
    throw new Error("a salt given as a string must be 64 lower-case hex characters");
  }
  const bytes = typeof salt === "string" ? hexToBytes(salt) : salt;
  if (bytes.length !== 32) throw new Error(`salt must be 32 bytes, got ${bytes.length}`);
  return bytes;
}

export async function computeCommitment(
  recordId: string,
  fieldPath: string,
  salt: Uint8Array | string,
  value: unknown,
  opts: { requireNfc?: boolean } = {},
): Promise<string> {
  if (typeof recordId !== "string" || recordId === "" || recordId.includes("\u0000")) {
    throw new Error("recordId must be a non-empty string without NUL");
  }
  if (typeof fieldPath !== "string" || fieldPath === "" || fieldPath.includes("\u0000")) {
    throw new Error("fieldPath must be a non-empty string without NUL");
  }
  const saltBytes = toSaltBytes(salt);
  if (!wellFormed(recordId) || !wellFormed(fieldPath)) throw new Error("recordId and fieldPath must be well-formed Unicode");
  assertCommittable(value, "", opts.requireNfc !== false);
  const enc = new TextEncoder();
  const parts = [
    enc.encode(DOMAIN),
    new Uint8Array([0]),
    enc.encode(recordId),
    new Uint8Array([0]),
    enc.encode(fieldPath),
    new Uint8Array([0]),
    saltBytes,
    enc.encode(canonicalize(value)),
  ];
  const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.length;
  }
  return "c1:" + bytesToHex(await sha256Bytes(buf));
}

/**
 * True only when the reveal's value, salt, record id and path reproduce
 * its commitment. Never throws: a malformed reveal is simply not valid.
 */
export async function verifyReveal(reveal: {
  c: string;
  recordId: string;
  fieldPath: string;
  salt: Uint8Array | string;
  value: unknown;
}): Promise<boolean> {
  try {
    if (!COMMITMENT_RE.test(reveal.c)) return false;
    return (
      (await computeCommitment(reveal.recordId, reveal.fieldPath, reveal.salt, reveal.value, { requireNfc: false })) ===
      reveal.c
    );
  } catch {
    return false;
  }
}
