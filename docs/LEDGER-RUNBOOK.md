# Hack ledger runbook (owner)

This is for the owner, on a laptop. It covers minting, withdrawing, restoring from a backup, and what must be true before the two switches are flipped. All examples use fictional names. Real names live only in `private/` (gitignored) and in Firestore.

The design is in `docs/HACK-REGISTRY-DECISIONS.md` (kept out of git, with the D-numbered decisions at its end). This runbook does not repeat it.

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

It mints a fictional ledger (charter, then five records across three kinds, two of them at once), seals two days, stubs the OpenTimestamps stamp, and runs the real verifier with `--ledger`, `--checkpoint`, `--record` and `--reveals`. It then runs tamper, delete, reorder and forged-checkpoint cases (all must exit 2), an emergency delete, a full withdrawal and a replay after a simulated restore. It ends with `DRY RUN PASSED` or exits 1. Run it again after any change to `functions/src/ledger.ts`, `packages/verify` or `packages/schema`. `rehearse.mjs` does the same with your real drafts, and `preview.mjs` prints what each record will say. It never contacts a real project and refuses to start without a loopback emulator.

The unit tests for the guards run anywhere: `node scripts/ledger/lib.test.mjs`.

## How to mint

A draft is one JSON file per record:

```json
{
  "kind": "hack",
  "body": { "hackType": "intrusion", "occurred": {"from": "2024-03"}, "provenance": [], "refs": [] },
  "reveals": [ { "fieldPath": "/victimC", "value": { "name": "Example Corp", "orgDomain": "example.com" } } ],
  "own": [ "/occurred", "/titleC" ],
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
- A **subject** name is clear text in the hash and can never be withdrawn. A subject draft carries `confirmSubject`, which must equal the folded name the dry run prints. A name that looks like a person also needs `confirmNotPerson: true`. A name on the reviewed seed list (`packages/schema/src/subjectSeed.ts`) mints without confirmation. Threat actors are limited to vendor-assigned cluster designations. Approve each subject individually.
- Instants (`recordedAt` and every other date-time field) are exactly `YYYY-MM-DDTHH:MM:SS.mmmZ`, three digits. The mint always writes that form.
- A **production** `--write` mint is refused (`not-approved`, exit 1) without two local artifacts: a clean `preflight.mjs --phase mint` stamp for this exact commit, under 24 hours old, and an approval bound to the SHA-256 of the exact draft bytes (`preview.mjs`, then `approve.mjs`). Change one byte of the draft and the approval is void. This guards against mistakes, not against the owner: the Admin SDK bypasses the rules. `withdraw.mjs` is never gated.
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

## Before each switch: run preflight

Two switches exist. `LEDGER_ENABLED` is in `functions/src/ledger.ts` (default `false`; while false nothing deploys, the four functions export `undefined`). `hacksPublic` is in `apps/web/config/launch.js` (default `false`; `AC_HACKS_PUBLIC=1` forces it for a local proof build; while false the hack pages are not compiled and `scripts/check-out.mjs` fails the deploy if any trace is in `apps/web/out`). `hacksListed` (same file) only controls links to the pages.

The old hand checklists are replaced by one program. It asserts every gate it can, prints each miss, and exits non-zero on any of them. A clean full run writes a stamp under `private/gate/`.

```bash
node scripts/ledger/preflight.mjs --phase landing   # before pushing the ledger code to main (both flags off)
node scripts/ledger/preflight.mjs --phase backend   # on the flip commit, before anything is deployed (LEDGER_ENABLED true)
node scripts/ledger/preflight.mjs --phase live      # after rules, indexes, functions and hosting are deployed (empty ledger)
node scripts/ledger/preflight.mjs --phase mint      # before a production mint (the legal gate); the mint tool needs this stamp
node scripts/ledger/preflight.mjs --phase public    # before hacksPublic goes true
node scripts/ledger/preflight.mjs --mark-reviewed   # you: the drafts in private/drafts were read
node scripts/ledger/preflight.mjs --mark-frozen     # you: the frozen ledger-v1 files, as they are now, are approved
```

(`npm run ledger:preflight -- --phase <x>` is the same.) The legal items cannot be proven by code. Their evidence can: counsel's written answers, the `LICENSE-LEDGER` hash and signed tag, the format-freeze hash, the mailbox test, the PITR decision, the pages sign-off and the withdrawal drill live in `private/gate/*` and the checks read them. The gcloud, Firebase rules, storage, scheduler, GitHub and MX checks use your own login and have not been run against production yet: expect one round of fixes the first time you run `--phase live`.

Companion checks:

```bash
node scripts/ledger/check-wiring.mjs     # LEDGER_ENABLED, firebase.json rewrites, hacksPublic and the built functions agree
node scripts/ledger/rules-check.mjs      # what firestore.rules lets an anonymous browser do (run inside the emulator)
node scripts/ledger/smoke.mjs            # read-only smoke test of the public surface; add --nonempty once a record exists
node scripts/ledger/verify-compat.mjs --old npm    # is verify@0.2.0 safe over 0.1.0
node scripts/ledger/release-gate.mjs --drafts private/drafts/release-0 --release 0
```

There is no staging Firebase project. In its place: an emulator rehearsal of your real drafts across fake days (`rehearse.mjs --drafts private/drafts --days 3`), the empty-ledger production deploy plus read-only `smoke.mjs`, and a real-network OpenTimestamps test on fictional data only. The emulator does not enforce composite indexes, so `smoke.mjs` on the deployed empty ledger is what catches a missing one.

## The flip-day sequence

Three flips, kept apart so each gets a night of real operation. B publishes nothing. M is the only irreversible one. P is reversible. Times are UTC. The mint refuses 23:55 to 00:20, the seal runs at 00:25 and the nightly refresh at 02:00, so mint between 09:00 and 15:00.

Order constraints: deploy functions before the `/api/ledger/**` rewrite reaches main (a rewrite to a function that does not exist fails the hosting deploy); deploy rules before `hacksPublic` (the build reads `ledger` and `ledgerCheckpoints` over REST); `/api/ledger/head` is 404 while the ledger is empty, so probe `/api/ledger/records?limit=1`.

**B, backend with an empty ledger (does not wait for counsel)**

- **B1.** One flip commit: `LEDGER_ENABLED = true` in `functions/src/ledger.ts`, and the `/api/ledger/**` rewrite to `ledgerApi` in `firebase.json`. `npm run build -w functions && node scripts/ledger/check-wiring.mjs` must say consistent, then `preflight.mjs --phase backend`. Push (owner-run), CI green.
- **B2.** Once: grant the GitHub deploy service account `roles/datastore.viewer` so the nightly leak check can export reveals. Look at what it holds first.
- **B3.** `firebase deploy --only firestore` (rules and indexes). Wait until `preflight.mjs --phase live` shows both indexes READY.
- **B4.** `firebase deploy --only functions`. Expect four new functions (`ledgerApi`, `nightlyLedgerSeal`, `upgradeLedgerOts`, `sealLedgerDayManual`). Deploying functions a few days early, with the flag still false, gives the two live-path edits (`opentimestamps.ts`, `backup.ts`) a night of operation. Do not use `npm run deploy`.
- **B5.** Hosting: `gh workflow run refresh.yml`. `curl -s 'https://agentcivilizations.org/api/ledger/records?limit=1'` must return an empty list, then `preflight.mjs --phase live` and `smoke.mjs` pass.
- **B6.** Next morning: the `nightlyLedgerSeal` log shows a clean empty run, `verify-compat.mjs` again with `--days 1`, and the existing `verify` still verifies the `events` register.

**M, the first mint (needs counsel, your approval and `--phase mint`)**

- **M1.** Governance commit: run `node scripts/ledger/governance.mjs --date YYYY-MM-DD` (stamps the `LICENSE-LEDGER` Effective date, pins its hash in `scripts/ledger/license-ledger.sha256`, writes `private/gate/license-ledger.json`, prints the signed-tag command), then the counsel-approved wording, and the signed tag `license-ledger-v1`. Fill `private/gate/*`, run `--mark-reviewed` and `--mark-frozen`, then `preflight.mjs --phase mint`.
- **M2.** Mint one record per call: preview, approve, dry run, then `--write` with the production flags. Order: charter, subjects, hacks, claims. After each, `npx @agent-civilizations/verify --ledger` (or the local build) must exit 0.
- **M3.** The day after, once 00:25 has sealed: `verify --ledger --checkpoint <day>` exits 0 from a machine that is not yours. Only then publish `verify@0.2.0` (`--tag next`, clean-room test, promote to `latest`; rollback is `npm dist-tag add @agent-civilizations/verify@0.1.0 latest`).

**P, pages (needs counsel's sign-off on the pages and a verified seal)**

- **P1.** One commit: `FILE_SETTING = true` in `apps/web/config/launch.js`, and the `/hacks/**` to `/hacks/_.html` rewrite in `firebase.json`. Keep `hacksListed` false.
- **P2.** Local proof with a fresh export: `node scripts/ledger/export.mjs --out private/export --project agent-civilizations`, then `AC_REVEALS_FILE=$PWD/private/export/reveals.json node scripts/check-out.mjs` exits 0, then `grep -ri` for one real victim name in `apps/web/out` finds nothing, then `preflight.mjs --phase public`. With `hacksPublic` true the nightly deploy fails closed unless `refresh.yml` exports reveals, which needs the B2 grant.
- **P3.** Push, `gh workflow run refresh.yml`, watch it. Smoke: `/hacks` returns 200 with `x-robots-tag: noindex, nofollow`. Delete `private/export` (cleartext).
- **Soak unlisted for about 7 to 10 days** (no nav link, sitemap, feed or `llms.txt`), then set `hacksListed`. Keep `noindex` on every page, and `noindex, nofollow, noarchive, nosnippet, noimageindex` on `/hacks/[id]` permanently. Never assign `document.title` in a hack component. Keep announcement text and counts in sentence form, with no hero tile.

To turn the pages back off: set `hacksPublic` to false and redeploy hosting. The ledger is untouched.

**The day order**

- **D-1.** Deploy the backend with an empty ledger (B3 to B5). Run `smoke.mjs`.
- **D0, 09:00 to 15:00.** Mint the charter alone, then `verify --ledger` from a second machine. No synthetic record is ever minted: a fake record is permanent. The real charter exercises the production write, the REST reads, the first seal and the OpenTimestamps stamp.
- **D+1, after 00:25.** Checkpoint D0 exists (seq 0, one record) with a proof, and `verify --ledger --checkpoint <D0>` exits 0. Then mint Release 0 in one sitting.
- **D+2, after 00:25.** Checkpoint D+1 links to D0, and `verify --ledger --record <claim id>` exits 0. Then `verify@0.2.0`.

## Release 0 content

Three claims. Each is a government report or a lab's own disclosure. There is no named victim, no natural person, no third-party quote and no third-party dataset. The candidates are a lab's own evaluation-escape disclosure, a national AI safety institute's incident report and a national CERT's advisory on a malware family that calls a model. Drop any whose primary you cannot confirm line by line. The fallback is government-only. `release-gate.mjs` refuses a draft that breaks these rules. Subject names are still permanent clear text, and counsel should see that sentence in plain words. The split put to counsel (a proposal, not a legal conclusion) is five questions before the charter (licence, Q1, Q3, Q10) and five before claims and pages (vendor as actor, reply process, takedown matrix).

## Correcting a record

The chain is append-only. A correction is a new record.

1. **A wrong record.** Mint the replacement first, then mint a `retraction` of the old record with a `reason` and `supersededBy`. `duplicate` and `provenance-error` require `supersededBy`, which must be an earlier record of the same kind, and only with one target. `source-retracted`, `misclassified`, `hoax` and `takedown` do not need it.
2. **A restored fact is a new record.** There is no un-retract. The first retraction wins; a later one against the same record is refused.
3. **What a retraction may not target:** the charter, another retraction, a withdrawal, or an already directly retracted record. The mint refuses these. The verifier hard-fails only on the charter and on unknown or later ids, and otherwise warns on an ignored retraction and leaves it out of the effective set.
4. **Cascade.** A claim is effectively retracted if it, its hack, or any subject it names is retracted. Disputes and withdrawals never cascade.
5. **Takedown for text.** `takedown` removes the record from the counts and the pages without saying why. The text itself is a separate step: a `withdrawal` for each committed field, from `withdraw.mjs`. Do both when a request needs both. A subject name cannot be withdrawn, so it is the only text a takedown cannot remove.

Details and a worked example are in `docs/RETRACTIONS.md`.

## Freezing the format

Once the first record is minted these are permanent. Before then, `--mark-frozen` records your approval of the files as they are, and any later edit voids it.

- Enums (sector, autonomy, hedge, evidence type, inclusion-basis kinds, descriptor nouns, retraction reasons, withdrawal bases) are **append-only**. A new value needs a verifier release, because older verifiers reject unknown values.
- Rule versions on the charter (`ai-grade-v1`, `agent-count-v1`, `ledger-inclusion-v1`) cannot change without a new schema version. A rule amendment is recorded in the docs plus a git tag, not on chain.
- Do not pin `LICENSE-DATA` in the charter. `deployerId` stays required on a counted claim.

## Incident

Reveal text and pages are reversible. The chain is not. Work down this list and stop at the first step that is enough. Print it.

1. **Delete the reveal documents** (`ledgerReveals/<hex>`, Firebase console). The text is gone at once, with no rebuild.
2. **Block all reveals:** in the console rules editor set `allow get: if false` on `ledgerReveals`.
3. **Roll back hosting** (console, one click) **and disable the nightly refresh** so it does not redeploy.
4. **Revert the flip commit** (set `hacksPublic` false) and redeploy hosting.
5. **Later, from a laptop:** mint the withdrawal (`withdraw.mjs`) and, if the record should go, a `takedown` retraction.

Leave the backend (API and seal) running throughout. Anything public for a time T should be assumed copied, which is why the first set is small, `noindex` and unlisted. After step 2, remember the console edit leaves the deployed rules out of step with the repo until the next `firebase deploy --only firestore`: `preflight.mjs --phase live` catches it, if run. Rehearse steps 1 to 3 once from a phone before the pages go public.

## Known limits

- Fields in `own` (the register's own wording) are declared outside the hash. They are not on chain, so their origin cannot be verified later.
- Reveals are fetched live. They are deletable, but they are not mirror-proof: a copy taken while they were up stays a copy.
- The first Bitcoin attestation of a checkpoint arrives on the weekly upgrade run (Wednesday 06:30 UTC) or later. Do not say "anchored" until `verify --ledger --checkpoint <day>` reports a block height. Say "timestamped, Bitcoin attestation pending".
- The `firebaserules`, storage and scheduler preflight checks were written from API documentation and have not been run against production.

## Monitoring

`/api/health.json` carries a ledger and backup section and an `alerts` array, and returns 503 on any error-level alert. The watchdog logs `LEDGER UNHEALTHY` and `BACKUP STALE`, and the nightly seal logs `LEDGER SEAL FAILED` before rethrowing. Add those three strings to the Cloud Monitoring log alert filter and notification channel (yours to do). `ledger-verify.yml` verifies the public chain nightly from GitHub, outside Google.

## Notes for maintainers

- **Commitment recompute in `checkMintable`** is an injected hook; the mint passes the result of the async `verifyReveal` it awaited itself. Do not replace the mint with a caller of `checkMintable` that passes verify's async function directly: a Promise is truthy and would accept anything.
- Keep `private/` on an encrypted disk with a private backup, and never `git add` it. `docs/HACK-REGISTRY-BRAINSTORM.md`, `docs/HACK-REGISTRY-DECISIONS.md` and the capacity memo stay out of git. Do not run `git add -A`.
