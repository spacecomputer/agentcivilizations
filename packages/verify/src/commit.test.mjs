// The c1 commitment scheme, against the two vectors in the decision memo.
//
// Usage: node packages/verify/src/commit.test.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalize, COMMITMENT_RE, computeCommitment, newSalt, verifyReveal } from "../dist/index.js";

const salt = Uint8Array.from({ length: 32 }, (_, i) => i + 1); // bytes 01..20 (hex)

// ---- the memo's test vectors, byte for byte ----
{
  const v1 = await computeCommitment("hk_01JZZZZZZZZZZZZZZZZZZZZZZZ", "/victimC", salt, {
    name: "Example Corp",
    orgDomain: "example.com",
  });
  assert.equal(v1, "c1:106125e27358f7c08bc8eb422f5598459ef4c55dc07e9ffb98a8e28c3197f8d6");
  const v2 = await computeCommitment("cl_01JZZZZZZZZZZZZZZZZZZZZZZZ", "/claimantConfidence/verbatimC", salt, "we assess with high confidence");
  assert.equal(v2, "c1:a0da98ac3d05ffbc55964d6bc028796bb68213aba43f03999ecb46dda6ea150c");
}

// ---- the same hash, built independently from the spec ----
{
  const want =
    "c1:" +
    createHash("sha256")
      .update(
        Buffer.concat([
          Buffer.from("agentciv/commit/v1"), Buffer.from([0]),
          Buffer.from("rec_1"), Buffer.from([0]),
          Buffer.from("/f"), Buffer.from([0]),
          Buffer.from(salt),
          Buffer.from(canonicalize({ b: 1, a: [true, null] })),
        ]),
      )
      .digest("hex");
  assert.equal(await computeCommitment("rec_1", "/f", salt, { a: [true, null], b: 1 }), want, "key order does not matter, the spec does");
  assert.equal(await computeCommitment("rec_1", "/f", Buffer.from(salt).toString("hex"), { b: 1, a: [true, null] }), want, "a hex salt is accepted");
}

// ---- every input changes the commitment ----
{
  const base = await computeCommitment("rec_1", "/f", salt, "x");
  assert.match(base, COMMITMENT_RE);
  assert.notEqual(base, await computeCommitment("rec_2", "/f", salt, "x"), "record id");
  assert.notEqual(base, await computeCommitment("rec_1", "/g", salt, "x"), "field path");
  assert.notEqual(base, await computeCommitment("rec_1", "/f", new Uint8Array(32), "x"), "salt");
  assert.notEqual(base, await computeCommitment("rec_1", "/f", salt, "y"), "value");
  // The NUL separators stop "a"+"b/c" colliding with "a/b"+"c" style shifts.
  assert.notEqual(await computeCommitment("ab", "c", salt, 1), await computeCommitment("a", "bc", salt, 1));
}

// ---- input rules ----
{
  await assert.rejects(computeCommitment("rec\u0000", "/f", salt, "x"), /NUL/);
  await assert.rejects(computeCommitment("rec", "/f\u0000", salt, "x"), /NUL/);
  await assert.rejects(computeCommitment("rec", "/f", new Uint8Array(31), "x"), /32 bytes/);
  await assert.rejects(computeCommitment("rec", "/f", salt, "é"), /NFC/, "a decomposed value is refused");
  await assert.rejects(computeCommitment("rec", "/f", salt, undefined), /undefined/);
  await assert.rejects(computeCommitment("rec", "/f", salt, Number.NaN), /finite/);
  assert.equal(
    (await computeCommitment("rec", "/f", salt, "é")).length,
    3 + 64,
    "the precomposed form is fine",
  );
}

// ---- salts ----
{
  const a = newSalt();
  const b = newSalt();
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, b, "a fresh salt every time");
}

// ---- verifyReveal ----
{
  const reveal = {
    c: "c1:106125e27358f7c08bc8eb422f5598459ef4c55dc07e9ffb98a8e28c3197f8d6",
    recordId: "hk_01JZZZZZZZZZZZZZZZZZZZZZZZ",
    fieldPath: "/victimC",
    salt: Buffer.from(salt).toString("hex"),
    value: { name: "Example Corp", orgDomain: "example.com" },
  };
  assert.equal(await verifyReveal(reveal), true);
  assert.equal(await verifyReveal({ ...reveal, value: { name: "Example Corp 2", orgDomain: "example.com" } }), false, "wrong value");
  assert.equal(await verifyReveal({ ...reveal, recordId: "hk_01JZZZZZZZZZZZZZZZZZZZZZZY" }), false, "wrong record");
  assert.equal(await verifyReveal({ ...reveal, fieldPath: "/titleC" }), false, "wrong path");
  assert.equal(await verifyReveal({ ...reveal, salt: "00".repeat(32) }), false, "wrong salt");
  assert.equal(await verifyReveal({ ...reveal, salt: "zz" }), false, "a malformed salt is false, not a throw");
  assert.equal(await verifyReveal({ ...reveal, c: "c1:short" }), false, "a malformed commitment is false");
}

// ---- hardening ----
{
  const SALT_HEX = Buffer.from(salt).toString("hex");
  // A lone surrogate is refused as a value, a key, an id and a path.
  await assert.rejects(computeCommitment("hk_X", "/f", salt, "bad\ud800name"), /lone surrogate/);
  await assert.rejects(computeCommitment("hk_X", "/f", salt, { ["k\udc00"]: "v" }), /lone surrogate/);
  await assert.rejects(computeCommitment("hk\ud800_X", "/f", salt, "v"));
  await computeCommitment("hk_X", "/f", salt, "paired \u{1F600} ok");
  // Salt strings are lower-case hex only.
  await computeCommitment("hk_X", "/f", SALT_HEX, "v");
  await assert.rejects(computeCommitment("hk_X", "/f", SALT_HEX.toUpperCase(), "v"), /lower-case hex/);
  await assert.rejects(computeCommitment("hk_X", "/f", `0x${SALT_HEX.slice(2)}`, "v"));
  // NFC is a mint-time rule; checking a reveal hashes the bytes it is given.
  const nfd = "Cafe\u0301";
  await assert.rejects(computeCommitment("hk_X", "/f", salt, nfd), /not NFC/);
  const c = await computeCommitment("hk_X", "/f", salt, nfd, { requireNfc: false });
  assert.equal(await verifyReveal({ c, recordId: "hk_X", fieldPath: "/f", salt: SALT_HEX, value: nfd }), true);
  assert.equal(await verifyReveal({ c, recordId: "hk_X", fieldPath: "/f", salt: SALT_HEX.toUpperCase(), value: nfd }), false);
}

console.log("commit: all checks passed");
