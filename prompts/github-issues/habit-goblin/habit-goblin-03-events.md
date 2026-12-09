# Role
Senior backend engineer implementing the habit observation ledger.

# Goal
Add effective-time create/update/delete for completion, partial, intentional_rest, skip, and miss with durable concurrent idempotency.

# Context
Depends on lifecycle foundation. Notes are sensitive; correction history may retain metadata but never deleted/cleared note content.

# Output
Event models/migration/services/API adapter and concurrency, validation, persistence, deletion, and owner-isolation tests.

# Example
Two concurrent `habit_record_event` calls with the same owner/operation/key/payload create one event; a changed payload returns `CONFLICT`.

# Acceptance criteria
- All five kinds support backfill, correction, and deletion without fabricated events.
- Offset-bearing `occurred_at` is stored in UTC; ambiguous timestamps, invalid quantities/enums/unknown fields are rejected atomically.
- Same-key replay returns the authoritative current record or deletion receipt with `replayed: true`; changed payload conflicts.
- Creation time is immutable under backfill and content deletion purges application-managed copies.

# Constraints / Done-Done
No transport-specific business logic. No lint/type/test bypasses. TDD including real PostgreSQL concurrency/restart coverage, backend check-all, security/diff review, exact-head CI/review, and `Closes #THIS` are required.
