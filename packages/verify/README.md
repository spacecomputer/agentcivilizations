# @agent-civilizations/verify

The standalone verifier for the [Agent Civilizations](https://agentcivilizations.org) ledger.

It reads Firestore's public REST endpoints directly and recomputes every hash on your machine. No account, no key, no SDK, and no trust in the operator. If this program disagrees with the website, believe this program.

```bash
npx @agent-civilizations/verify --civilization=<file>
npx @agent-civilizations/verify --root=2026-09-04
npx @agent-civilizations/verify --event=<entry-id>
```

Or without npm at all, from a clone, needing nothing but Node 20:

```bash
git clone https://github.com/spacecomputer/agentcivilizations
cd agentcivilizations && npm install
npm run build -w packages/verify
node packages/verify/dist/cli.js --root=2026-09-04
```

Add `--json` for machine-readable output. Exit codes: `0` verified, `2` mismatch, `1` error, `64` usage.

## What each check proves

**`--civilization`** walks one file's chain from its genesis entry. For every entry it recomputes `contentHash` from the canonical JSON of the record, checks that `prevHash` equals the previous entry's hash, and checks that `seq` is unbroken. Because `prevHash` is inside the hashed content, editing any historical entry invalidates every hash after it.

**`--root`** reseals a day. It fetches every entry recorded in that UTC day, recomputes the day's root, and compares it with the sealed root. Each sealed root is submitted to the OpenTimestamps calendars, which aggregate into a Bitcoin transaction, so a matching root is evidence the day's entries existed no later than that block.

**`--event`** proves one entry sits inside a sealed day without asking you to accept the rest of the day on faith. It fetches the entry, builds the sibling path from its leaf to the day's root, and folds the path back up. A wrong path cannot reconstruct an anchored root.

## The hack ledger (0.2.0)

The hack ledger is a separate stream from the events register. It has its own chain, its own daily checkpoints and its own commitments, and it never touches `roots` or `events`.

```bash
node dist/cli.js --ledger ledger.json                   # a file, a URL, or no value for Firestore
node dist/cli.js --ledger ledger.json --checkpoint 2026-12-02
node dist/cli.js --ledger ledger.json --record hk_<id>  # aliases: --claim, --hack
node dist/cli.js --ledger ledger.json --reveals reveals.json
```

Options take `--flag value` or `--flag=value`. An unknown flag exits `64`.

**`--ledger`** walks the chain from the charter at seq 0: every `contentHash` recomputed, every `prevHash` linked, `seq` unbroken, ids typed, no free text in the clear, commitments well formed, references pointing backwards. It then checks every daily checkpoint (head hash, seq range, record count, link to the previous checkpoint) and `ledgerHead/main`. Editing, deleting or reordering any record exits `2`.

No free text is allowed in a record, and that rule is closed-world: every field of a record must sit at a path the verifier's built-in table lists for that record's kind, in the shape the table gives (an enum value, an id, a real date, an integer, a hash, a `c1:` commitment, a campaign anchor, a subject name). An unknown key, a case variant (`Title`), a sentence in `campaignAnchors` or `inclusionBasis`, an extra key in `provenance`, a record nested deeper than 32 levels, a timestamp that is not a real instant (`new Date(x).toISOString() === x`) or lies in the future (a few minutes of clock skew is a warning, more is a failure), all fail. The table is a generated copy of the schema's field map (`src/ledgerTable.ts`); `ledger.table.test.mjs` fails if the two drift. A `retraction` names 1 to 10 distinct earlier records in an array, none of them the charter.

**What a passing `--ledger` does not show.** Read the `NOTE` lines it prints (and `limits` in `--json`):

- *The unsealed tail.* Records after the last checkpoint are protected only by the hash chain and `ledgerHead/main`, both held by the register. Whoever controls the store can re-mint that tail and the head together until the next checkpoint seals it. Only a sealed day, anchored in Bitcoin, is out of that party's reach.
- *OpenTimestamps proofs are not validated by this check.* The CLI reports whether a checkpoint carries a proof; it does not verify it against Bitcoin. Verify the proof with the `ots` client.
- An empty ledger is never `VERIFIED`.

**`--checkpoint`** verifies one day's seal and the chain up to it. A checkpoint is the chain head of a completed UTC day; each record commits to its predecessor, so the head commits to everything before it.

**`--record`** verifies one record, then replays the records from it up to the first checkpoint that covers it, ending on the checkpoint's `headHash`. That segment (at most one day) is the inclusion proof.

**`--reveals`** checks each commitment (`c1:...`) against the cleartext in a `ledgerReveals` file: `revealed-ok`, `withdrawn` (a withdrawal record names it), `unrevealed` (a warning) or `MISMATCH` (exit `2`).

## Two sealing algorithms, both permanent

| `rootAlgo` | Sealing | Per-entry proof |
|---|---|---|
| `flat-v1` (absent) | SHA-256 over the day's sorted content hashes, concatenated | No; the day is resealed in full |
| `merkle-v2` | RFC 6962 binary Merkle tree over the same sorted leaves | Yes, about log₂(n) sibling hashes |

Roots are never recomputed. A day sealed under `flat-v1` is verified under `flat-v1` forever, and its Bitcoin anchor keeps its meaning. `merkle-v2` applies to days sealed after the tree shipped. Interior nodes are tagged `0x01` and leaves `0x00`, so no interior node can be presented as a leaf, and an odd node is promoted rather than duplicated, which is the collision RFC 6962 avoids and Bitcoin's tree does not.

## As a library

```ts
import {
  verifyChain,       // walk a file's hash chain
  verifyRoot,        // reseal a day, dispatching on rootAlgo
  inclusionProof,    // sibling path for one entry
  verifyInclusion,   // fold a path back to the root
  computeContentHash,
  verifyLedger,      // the hack ledger's chain, checkpoints and head
  computeCommitment, // c1 commitments; verifyReveal checks one
} from "@agent-civilizations/verify";
```

The package declares no runtime dependencies and ships its own minimal types, so verifying the register never requires installing anything else the register publishes.

## Pointing it elsewhere

`FIRESTORE_BASE` overrides the endpoint, which is how the project's own tests run against an emulator.

MIT.
