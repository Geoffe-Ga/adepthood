# ADR 0014: Habit Goblin shares Adepthood's ownership and data boundaries

- **Status:** Accepted. [ADR 0015](0015-habit-goblin-fronts-adepthood-habits.md),
  proposed on 2026-12-18, replaces D4: the MCP transport lives in Habit Goblin.
  The other decisions stand.
- **Date:** 2026-12-09
- **Issue:** [#3982](https://github.com/Geoffe-Ga/adepthood/issues/3982)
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
