# Retractions

Events in the ledger are immutable — that's what makes the hash chain meaningful. When an event is wrong, we do not edit or delete it. We publish a new event that supersedes it.

This page has two parts. The first is the `events` register. The second, "The hack ledger", is the separate `ledger-v1` chain, where a record is never deleted from the chain but its revealed text can be withdrawn.

## The retraction event

A retraction is a normal `Event` with two extra fields:

```ts
{
  ...,
  retracts: [oldEventId],
  retractionReason: "duplicate" | "source-retracted" | "misclassified" | "hoax",
  retractionNotes: string,      // human-readable explanation
}
```

A retracted entry carries a `Superseded` panel naming the date and reason, and linking to the entry that supersedes it; the retracting entry carries a `Supersedes` block pointing back. Both remain valid ledger entries and both verify — the chain does not care which of them is the correction.

## Why not delete?

Deletion breaks the hash chain and destroys the auditability that makes this project worth doing. A retraction leaves a public paper trail: what we said, when we said it, why we changed our mind, and what we now believe.

## Issuing one

`retractNow` is an authenticated callable, invoked the way the register's other governance functions are:

```bash
curl -X POST "$RETRACT_URL" \
  -H "Authorization: Bearer $(gcloud auth print-identity-token)" \
  -H "content-type: application/json" \
  -d '{"eventId":"01M...","reason":"misclassified","notes":"Why this entry was wrong, in plain words."}'
```

It refuses a reason outside the list above, a note shorter than twenty characters, an entry that does not exist, and an entry already retracted. It writes one entry, chained onto the head of the same file, and returns its id and `contentHash`. The next nightly root seals it and OpenTimestamps anchors it, so a retraction is exactly as permanent as the mistake it corrects.

## Who can retract?

MVP: maintainer only. Post-MVP with community submissions: a moderator-approved retraction PR.

---

# The hack ledger

The hack ledger (`ledger`, `ledgerHead`, `ledgerCheckpoints`) is a second chain with its own retraction record. It is minted by the owner's tools (`scripts/ledger/`), not by `retractNow`. The steps are in `docs/LEDGER-RUNBOOK.md`.

## The retraction record

```ts
{
  ...,                      // the envelope: id (rt_...), recordedAt, seq, prevHash, contentHash
  retracts: [recordId],     // 1 to 10 ids, no repeats
  reason: "duplicate" | "source-retracted" | "misclassified" | "hoax" | "provenance-error" | "takedown",
  supersededBy?: recordId,  // required for duplicate and provenance-error
}
```

There is no notes field: a record holds no free text. `supersededBy` is one earlier record of the same kind as the single target, and is never the target itself. It is valid only with exactly one target.

## Rules

- Mint the replacement first, then retract the old record, naming it in `supersededBy`.
- A retraction may target any earlier record except the charter, another retraction, a withdrawal, or an already retracted record. The first retraction stands. There is no un-retract: a restored fact is a new record.
- Disputes and withdrawals never cascade. A claim counts as retracted if it, its hack, or any subject it names is retracted.
- The mint refuses a misuse. The verifier hard-fails only on the charter and on unknown or later ids; it warns on a retraction it ignores and leaves it out of the effective set.

## Takedown and withdrawal

These are different acts and are used together when a request needs both.

- `reason: "takedown"` retracts a record on a legal or privacy request without saying which. It removes the record from the counts and the pages.
- A **withdrawal** deletes revealed text (a title, summary, victim identity, quote or source link) and says so in the chain, with a basis of `legal`, `privacy`, `copyright` or `editorial`. Retracting a record does not delete its text; withdraw each committed field as well.
- The chain keeps the record, its hash and its seal in every case. A subject name is clear text in the record and cannot be withdrawn.

Short form: a takedown for the record, withdrawals for the text.
