# Hack ledger runbook (owner)

This is for the owner, on a laptop. It covers minting, withdrawing, restoring from a backup, and what must be true before the two switches are flipped. All examples use fictional names. Real names live only in `private/` (gitignored) and in Firestore.

The design is in `docs/HACK-REGISTRY-DECISIONS.md`. This runbook does not repeat it.

## The ground rules

1. **Minting counts as publication.** `ledger`, `ledgerHead` and `ledgerCheckpoints` are public-read and the chain cannot be edited. Nothing goes in a production preimage until the gate (below) is closed.
2. **No free text in the chain.** The only strings in a record are enums, ids, dates, integers, hashes, `c1:` commitments and anchors. Titles, summaries, quotes, victim identity and source URLs are committed. Their cleartext sits in `ledgerReveals/{hex}`, which is deletable.
3. **Dry run first, always.** Every tool here does a dry run unless you pass `--write` **and** a target. A real write needs `--emulator host:port` or `--project <id>`. The production project `agent-civilizations` is refused unless you also pass `--i-am-the-owner-minting-to-production`.
4. **Do not use a fake clock for real mints.** `--now` is refused for any real project. It exists for the emulator.

## Setup (once)

```bash
npm install
npm run build -w @agent-civilizations/schema -w @agent-civilizations/verify
npm run build -w functions        # makes functions/lib-modules/ledger.js, which the tools use
mkdir -p private/drafts           # gitignored
```

Drafts and local reveal copies are cleartext. Keep them under `private/`. The tools write reveal copies to `private/ledger-reveals/{hex}.json` (mode 0600) after a real mint, and delete them on a withdrawal.

## Prove the whole thing on the emulator first

The emulator needs Java 21 or newer.

```bash
JAVA_HOME=/opt/homebrew/opt/openjdk@21 PATH=$JAVA_HOME/bin:$PATH \
  npx firebase emulators:exec --only firestore --project demo-ledger-dryrun \
  "node scripts/ledger/dry-run.mjs"
```

It mints a fictional ledger (charter, then five records across three kinds, two of them at once), seals two days, stubs the OpenTimestamps stamp, and runs the real verifier with `--ledger`, `--checkpoint`, `--record` and `--reveals`. It then runs tamper, delete, reorder and forged-checkpoint cases (all must exit 2), an emergency delete, a full withdrawal and a replay after a simulated restore. It ends with `DRY RUN PASSED` or exits 1. Run it again after any change to `functions/src/ledger.ts`, `packages/verify` or `packages/schema`. It never contacts a real project and refuses to start without a loopback emulator.

The unit tests for the guards run anywhere: `node scripts/ledger/lib.test.mjs`.

## How to mint

A draft is one JSON file per record:

```json
{
  "kind": "hack",
  "body": { "hackType": "intrusion", "occurred": {"from": "2024-03"}, "provenance": [], "refs": [] },
  "reveals": [ { "fieldPath": "/victimC", "value": { "name": "Example Corp", "orgDomain": "example.com" } } ],
  "own": [ "/occurred", "/titleC" ],
  "confirmNotPerson": false,
  "id": "hk_<ULID>"
}
```

- `body` holds the kind's clear fields only. Do not put the envelope (`schema, id, kind, recordedAt, seq, prevHash, contentHash`) or any `c1:` commitment in it. The mint assigns the envelope and the commitments.
- `reveals` has one `{fieldPath, value}` per committed field (`/titleC`, `/summaryC`, `/victimC`, `/sourcesC`, `/verbatimC`, `/statementC`). The mint draws a fresh 32-byte salt per field, computes the commitment against the record id, and writes the reveal in the same transaction as the record.
- `own` lists sourceable fields the register wrote itself. Anything not listed in `own` needs a `provenance` entry and a policy row that allows the use.
- `id` is optional. Use it only when a later draft must refer to this record (a claim names its hack and subjects). Make ids with `ulid` and the kind prefix: `ch_ sj_ hk_ cl_ dp_ rt_ wd_`.
- Order: the charter first (genesis), then subjects, then hacks, then claims that point at them. References must point backwards.

Steps for each record:

```bash
# 1. dry run: runs the whole mint on an in-memory copy and prints what would be written
node scripts/ledger/mint.mjs --draft private/drafts/hack-01.json --project agent-civilizations

# 2. read it. The record must show only enums, ids, dates and c1: values.
#    Reveal values print as lengths; add --show-values to see the cleartext.

# 3. for real (owner only, production)
node scripts/ledger/mint.mjs --draft private/drafts/hack-01.json \
  --write --project agent-civilizations --i-am-the-owner-minting-to-production
```

Notes:

- The dry run against `--project` only reads. Without a target, `--ledger-file bundle.json` runs it offline against a saved copy (made by `export.mjs`).
- The mint refuses between 23:55 and 00:20 UTC, because the nightly seal runs at 00:25 and a mint must never race it. It also refuses to add to a sealed day.
- `seal-window`, `sealed-day`, `genesis`, `head-mismatch`, `reference`, `schema` and the provenance violations all refuse before the first write. A refused mint stores nothing.
- Concurrent mints are safe: they serialise on `ledgerHead/main` and the loser retries.
- A `head-mismatch` means `ledgerHead/main` and the last record disagree. Stop. Do not mint. Run the verifier and find out why first.
- Never mint a `retraction` until `verify` handles `retracts` as an array. See "Known issues" below.
- After any production mint, verify from outside (see "Checking").

## Checking

```bash
npx @agent-civilizations/verify --ledger                              # whole chain, checkpoints, head (Firestore REST)
npx @agent-civilizations/verify --ledger --checkpoint 2026-12-02
npx @agent-civilizations/verify --ledger --record hk_<ULID>
node scripts/ledger/export.mjs --out private/export --project agent-civilizations   # read only
npx @agent-civilizations/verify --ledger private/export/ledger.json --reveals private/export/reveals.json
```

Exit `0` is verified, `2` is a mismatch, `1` is an error or an unknown record, `64` is usage. `--reveals` reports each commitment as `revealed-ok`, `withdrawn`, `unrevealed` (a warning) or `MISMATCH`. Before 0.2.0 is published, use the local build: `node packages/verify/dist/cli.js`.

## How to withdraw

A withdrawal deletes the cleartext and says so in the chain. Pick the path.

**Normal (from a laptop):**

```bash
node scripts/ledger/withdraw.mjs --record hk_<ULID> --fields /victimC,/titleC --basis legal \
  --project agent-civilizations                                   # dry run
node scripts/ledger/withdraw.mjs --record hk_<ULID> --fields /victimC,/titleC --basis legal \
  --write --project agent-civilizations --i-am-the-owner-minting-to-production
```

`--basis` is `legal`, `privacy`, `copyright` or `editorial`. The record has no notes field. The tool first proves the withdrawal record is mintable on a copy, then deletes the reveal documents, then mints the record, then removes the local copies under `private/ledger-reveals/`. If the final mint fails, the reveals are already gone, which is the emergency state below, and you can run the same command again (an already-deleted reveal is fine).

**Emergency (from a phone, or the console, in a hurry):** delete the document at `ledgerReveals/<hex>` in the Firebase console. The hex is the commitment without the `c1:` prefix. Pages load reveals live, so the text disappears at once with no rebuild. Until the record exists, `verify --reveals` shows the field as `unrevealed`, a warning. Then, from a laptop:

```bash
node scripts/ledger/withdraw.mjs --record hk_<ULID> --fields /victimC --basis privacy \
  --write --project agent-civilizations --i-am-the-owner-minting-to-production
```

If you cannot use the console, the same deletion from a laptop without a record is `withdraw.mjs --emergency --record <id> --fields <paths> --write ...` (or `--c c1:<hex>`). It mints nothing.

Then delete the local copy of the cleartext in `private/` and anywhere else you saved it (drafts, exports). A withdrawal is only as good as the copies you hold.

## Restoring from a backup, and the replay step

The nightly backup (`functions/src/backup.ts`) keeps a year of exports and **leaves out `ledgerReveals`** on purpose. A deleted reveal must stay deleted in a year. So:

- A restore brings back `ledger`, `ledgerHead` and `ledgerCheckpoints`, which are the whole proof, and brings back **no cleartext**.
- Pages show the "withdrawn or unavailable" notice for every field until its reveal is put back.

Procedure:

1. Restore into a **new** project or database first, never over the live one. (Firestore import: `gcloud firestore import gs://agent-civilizations-firestore-backups/<day>` into the restore target. Check the project id twice.)
2. Verify the restored chain: `node scripts/ledger/export.mjs --out private/restored --project <restore-project>`, then `verify --ledger private/restored/ledger.json`. It must exit 0. If it exits 2, the backup is bad. Try another day.
3. Put the cleartext back from your own local copies, and only the live ones:

   ```bash
   node scripts/ledger/withdraw.mjs --replay --restore-from private/ledger-reveals \
     --write --project <restore-project>
   ```

   For each local copy this re-checks the reveal against its commitment, checks that a ledger record holds that commitment, skips anything a withdrawal record names, and creates the rest.
4. **Replay.** The same command deletes every reveal that a withdrawal record in the restored chain names. The withdrawal records are the list, so this works whatever was imported. Run it after every restore and after anything else that puts reveals back (a console import, a copied project). It is idempotent. Without `--write` it is a dry run that lists what it would do.
5. Run `verify --reveals` on a fresh export. Withdrawn fields must show `withdrawn`, with no `MISMATCH`.
6. Only then point anything public at the restored project.

If you have no local copy of a reveal, it is gone. That is the cost of keeping it out of backups, and it is the intended trade.

## What must be true before `LEDGER_ENABLED` is switched

`LEDGER_ENABLED` is in `functions/src/ledger.ts` (default `false`). While it is false nothing deploys: the four functions export `undefined`. Switching it, and the hosting rewrite, is one change. All of this must hold first. This is the memo's gate, plus what the build agents left open.

**Gate (owner-blocked, from the memo):**

- [ ] Written answers to the 10 blocker questions from counsel.
- [ ] `LICENSE-LEDGER` approved (the draft is on branch `hack-registry/license-ledger`), and the charter's `licenseLedgerSha256` and `licenseLedgerVersion` set to the approved file.
- [ ] Source-policy rows re-checked (`packages/schema/src/sourcePolicy.ts`; the snapshot test guards licence fields).
- [ ] The frozen ledger-v1 format approved, including the enums the build had to choose itself: sector, autonomy, hedge, evidence type, inclusion-basis kinds and the descriptor nouns. After the first production mint these cannot change.
- [ ] The seed drafts read by you, line by line, in `private/drafts/`.
- [ ] Counsel-approved wording applied where the memo lists it (T8 at the three sites, the `/reference` copy). `RIGHTS_STATEMENT` and `docs/RETRACTIONS.md` reworded, because "entries are never deleted" conflicts with withdrawals.
- [ ] Firestore PITR and backup retention decided and stated, with no long-lived export of `ledgerReveals` (the nightly backup already excludes it; confirm the bucket lifecycle).
- [ ] `legal@` and `privacy@` working and tested from an outside account (a takedown needs a private channel).

**Code and staging (before the first production mint):**

- [ ] `npm test --workspaces --if-present` passes, including the golden test (48/48 events) and the ledger suites.
- [ ] The emulator dry run above ends `DRY RUN PASSED` on the final code.
- [ ] A staging project dry run: deploy the backend to a separate project with `LEDGER_ENABLED = true`, mint the fictional ledger, let the 00:25 UTC seal run, and verify with the CLI over the staging REST endpoint (`FIRESTORE_BASE=...`). The Firestore REST path in the CLI has only been exercised against the emulator.
- [ ] `firebase.json` rewrite added in the same change: `/api/ledger/**` to function `ledgerApi`.
- [ ] `packages/verify` handles a `retraction` whose `retracts` is an array (see below). Do not mint a retraction before this.
- [ ] Rules and indexes deployed: `ledger`, `ledgerHead`, `ledgerCheckpoints`, `ledgerReveals` public read, no client write; the two `ledger` indexes. `ledgerReveals` must allow a public `get` by id for the browser; decide whether `list` stays public (a scan for leaked values needs it, or export reveals for the guard).
- [ ] The nightly backup has run at least once and `ledgerReveals` is absent from it.
- [ ] Deploy the backend with an **empty** ledger. Next day, run the 0.1.0 compatibility check (the existing `verify` still verifies the `events` register).
- [ ] Then you mint the charter, then about 15 claims, their hacks, and at most 20 context hacks.
- [ ] Confirm the first production checkpoint locally, then publish `verify@0.2.0` yourself.

## What must be true before `hacksPublic` is switched

`hacksPublic` is in `apps/web/config/launch.js` (default `false`; `AC_HACKS_PUBLIC=1` forces it for a local proof build). While false, the hack page files are not compiled at all, nothing links to them, and `scripts/check-out.mjs` fails the deploy if any trace is in `apps/web/out`.

- [ ] `LEDGER_ENABLED` is on and the ledger has its charter and records, checked with the verifier from a machine that is not yours.
- [ ] Counsel has signed off on the pages and the wording. No page under `/hacks` before that.
- [ ] `docs/HACK-REGISTRY-BRAINSTORM.md` reworded or left out of git (it is untracked and names real cases).
- [ ] `firebase.json` hosting rewrite for `/hacks/**` to `/hacks/_.html`, after the static files, so a hack minted after the build still loads.
- [ ] `firestore.rules` allows the browser's reads: `get` on `ledgerReveals/{id}`, `list` on `ledger` and `ledgerCheckpoints`.
- [ ] The leak guard has real reveals to test against: `AC_REVEALS_FILE=private/export/reveals.json` (from `export.mjs`) or a listable `ledgerReveals`. With `hacksPublic` true, an unreadable reveals list fails the deploy by design. Build, then `node scripts/check-out.mjs` must exit 0.
- [ ] Check `apps/web/out` by hand for one real victim name (`grep -r`). It must find nothing. Names and quotes load live in the browser and are never in HTML, OG cards, feeds, exports or snapshots.
- [ ] The sitemap, `llms.txt` and the feeds do not include `/hacks` until you decide they should.
- [ ] Withdrawal drill: withdraw a fictional record in staging and watch the page show the notice with no rebuild.
- [ ] Then set `FILE_SETTING = true` in `apps/web/config/launch.js` and deploy hosting.

To turn it back off: set it to `false` and redeploy hosting. The ledger itself is untouched.

## Known issues to fix before genesis

- **`retracts` shape.** The schema freezes `retracts` as an array of 1 to 10 ids, but `verifyLedger` (packages/verify/src/ledger.ts, `checkKind`) treats it as one string and reports a `reference` failure on a valid retraction. Minting one would make the chain fail verification forever. Fix verify, add a test with a retraction in the dry run, rebuild.
- **`packages/verify` root lockfile** still says 0.1.0; `npm install` refreshes it.
- **Commitment recompute in `checkMintable`** is an injected hook; the mint passes the result of the async `verifyReveal` it awaited itself. Do not replace the mint with a caller of `checkMintable` that passes verify's async function directly: a Promise is truthy and would accept anything.
