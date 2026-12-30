# Journal revisions 0.52

Creek contract 0.52 (Creek-Vault#2233, merged as #2246) lets a consumer stamp
each journal write and withdrawal of an entry with a per-entry `revision`:

- `PUT /v1/journal-entries/{external_id}` takes `revision` in its body, a JSON
  integer from 1 to 2^53 - 1 (`schemas/JournalUpsertRequest.schema.json`).
- `DELETE /v1/journal-entries/{external_id}?revision=N` records a durable,
  content-free tombstone that only ever rises, and always erases
  (`schemas/JournalWithdrawQuery.schema.json`).
- A write at or below the tombstone, or at or below the last revision applied,
  is refused `409 stale_revision`, terminal (`retry-policy.json`,
  `schemas/ErrorEnvelope.schema.json`).
- The handshake carries `journal_revisions: true`
  (`examples/capabilities/success.json`).

A request that carries no revision is served exactly as before, and a caller
declaring a minor below 0.52 that sends one is refused `invalid_request`.

These files are copied byte-for-byte from the pinned Creek-Vault commit in
`vendor.json`. The base `creek_v1` bundle and the 0.22 pin stay unchanged:
adepthood declares 0.52 on a journal write or withdrawal only when it sends a
revision, and sends one only to a vault whose handshake lists 0.52 in
`supported_contract_minors` and says `journal_revisions: true`. Every other
call keeps its own minor. Refresh this snapshot only from a reviewed immutable
commit.

The recorded SHA256 values are public artifact digests, not secrets.
