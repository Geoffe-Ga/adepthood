# ADR 0014: Habit Goblin shares Adepthood's ownership and data boundaries

- **Status:** Accepted
- **Date:** 2026-12-09
- **Issue:** [#3982](https://github.com/Geoffe-Ga/adepthood/issues/3982)
- **Amended:** 2026-12-30. D4's front door is replaced by
  [ADR 0017](0017-habit-goblin-for-linked-accounts.md); see the note at the end.
- **Related:** [#3983](https://github.com/Geoffe-Ga/adepthood/issues/3983)
  through [#3990](https://github.com/Geoffe-Ga/adepthood/issues/3990)

## Context

Orange Habit Goblin adds an MCP surface to the existing Habit experience.
The integration must preserve the repository's owner-scoped FastAPI,
PostgreSQL, Expo, offline, and notification behavior while later slices add
lifecycle, event, review, reminder, export, and deletion capabilities. These
decisions define the shared boundaries that those slices must not reinterpret.

## Decision

### D1 — Adepthood remains authoritative

Habit MCP is an adapter over Adepthood's authenticated owner-scoped services
and PostgreSQL records. It does not receive a second database, accept `user_id`
as authorization, or call an invented upstream API. HTTP, Expo, and MCP share
validation and transactions below their transports.

### D2 — Extend the current domain without reinterpreting history

Existing Habit, Goal, and GoalCompletion IDs remain stable. New lifecycle,
event, review, schedule-revision, reminder, and idempotency records are added by
migration where the current models cannot represent the required semantics.
Compatibility adapters preserve current HTTP/Expo shapes. Cadence changes are
effective-dated; historical observations retain the rule active when recorded.

### D3 — Owner identity comes from the authenticated MCP connection

The MCP connection resolves an Adepthood principal using existing authentication
and authorization services. Tool arguments never select an owner. Every domain
query includes that resolved owner, and cross-owner misses use non-disclosing
errors consistent with existing HTTP behavior.

### D4 — MCP is stdio first and transport-only

The MVP uses the official MCP SDK over stdio. Tool handlers translate SDK input
and structured results, then delegate to shared services. Protocol errors are
reserved for malformed MCP requests; domain outcomes use the documented
`{ok,data}` / `{ok,error}` envelope.

### D5 — Persist reminders; describe delivery honestly

Existing Expo notifications are device-local and cannot satisfy agent parity,
restart catch-up, or server-side uniqueness. The MVP adds persisted schedules
and an in-app reminder inbox worker. It claims delivery only while the
application worker runs; it does not claim closed-app, push, email, or OS
delivery. Existing device behavior remains a compatibility concern until the
focused UI slice deliberately reconciles it.

### D6 — Sensitive prose is payload, never operational metadata

Event notes and review answers are excluded from logs, URLs, idempotency
receipts, and metadata-only correction records. Receipts retain hashes and
record/deletion identifiers needed for replay, not hidden copies of prose.
Exports are explicit local artifacts. Application-managed deletion purges
content-bearing children, indexes, revisions, and caches; external exports and
operator backups remain outside immediate erasure and are documented honestly.

### D7 — Streaks are optional description

Existing streak calculation remains compatibility data, not authority or moral
judgment. New-user presentation defaults it out of the primary workflow. No
missing day creates an event, and partial/rest/skip/miss copy remains neutral.

## Consequences

- HTTP, Expo, and MCP converge on shared owner-scoped services and stable
  Adepthood record IDs rather than synchronizing separate stores.
- Later slices may extend the model through migrations and compatibility
  adapters, but they may not weaken owner isolation or rewrite historical
  meaning.
- Reminder and deletion claims stay limited to behavior the application can
  actually prove; sensitive prose is not copied into operational metadata.
- The tool surface remains transport-neutral until the official-SDK stdio
  adapter lands in #3988.

## Note, 2026-12-30 — D4's front door is replaced by ADR 0017

D4 says the MVP is an MCP server in this repository, spoken to over stdio. The
owner decided otherwise on 2026-12-28 ([#4025](https://github.com/Geoffe-Ga/adepthood/issues/4025)):
the MCP front door is **Habit Goblin**, the Workshop connector people already
have, and it reaches this app's habits over HTTP at `/agents/habits/*`.
[ADR 0017](0017-habit-goblin-for-linked-accounts.md) records that decision, the
options it was weighed against, and whose word this app takes about who is asking.
There is no stdio server here, and that decision needs none. D4 above is kept as it
was written.

What stands:

- **D1.** Adepthood stays the record of its accounts' habits, and Habit Goblin
  keeps no copy of them.
- **D6.** What a person wrote about a habit stays out of logs and receipts.
- **D7.** Streaks stay optional description.
- D3's rule stands too: the owner is never a tool argument. The principal now comes
  from the account service's signed note, as ADR 0017 describes.

This note decides nothing about the slices planned under this record
([#3983](https://github.com/Geoffe-Ga/adepthood/issues/3983) through
[#3990](https://github.com/Geoffe-Ga/adepthood/issues/3990)). Which of them are
still wanted is [#4033](https://github.com/Geoffe-Ga/adepthood/issues/4033).
