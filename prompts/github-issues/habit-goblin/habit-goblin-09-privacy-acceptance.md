# Role
Senior full-stack release engineer completing Habit Goblin acceptance.

# Goal
Implement owner-scoped export/full deletion, prove migration compatibility and all pass/fail scenarios, and finish runbooks/acceptance evidence.

# Context
Depends on all prior slices. JSON and CSV exports include habits, events, reviews, revisions, reminders, settings, and stable relationships but no secrets.

# Output
Artifact export services/tools/UI, confirmed full deletion, cascade tests, final docs/setup/run/test instructions, completed acceptance checklist, and final hardening.

# Example
`habit_delete_all_data("DELETE_ALL_USER_DATA")` deletes only the authenticated owner's Habit data after distinct confirmation and returns a content-free receipt.

# Acceptance criteria
- JSON has schema version and all owner records/settings/relationships; CSV bundle has one file/entity and stable foreign keys; artifacts are local and documented.
- Full deletion clears owner Habit content/settings/reminders/indexes/caches without affecting other users; exports/backups limitations are documented.
- Existing-data migration, restart persistence, UI/MCP parity, recurrence, concurrency/idempotency, all event/review decisions, lifecycle-reminder integration, schemas, and actual transport scenarios pass.
- Setup, MCP connection, run/test/export/deletion, storage/at-rest facts, rollback/recovery, and reminder limitations are accurate.
- Full applicable backend/frontend/E2E/security/type/build/pre-commit gates and exact-main post-merge checks are green.

# Constraints / Done-Done
Do not claim deployment, encryption, upstream connectivity, notification delivery, or a check without evidence. No bypasses. Final diff/security/privacy review, exact-head CI/review, and `Closes #THIS` are required.
