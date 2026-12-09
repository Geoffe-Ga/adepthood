# Habit Goblin decisions

## D1 — Adepthood remains authoritative

Habit MCP is an adapter over Adepthood's authenticated owner-scoped services
and PostgreSQL records. It does not receive a second database, accept `user_id`
as authorization, or call an invented upstream API. HTTP, Expo, and MCP share
validation and transactions below their transports.

## D2 — Extend the current domain without reinterpreting history

Existing Habit, Goal, and GoalCompletion IDs remain stable. New lifecycle,
event, review, schedule-revision, reminder, and idempotency records are added by
migration where the current models cannot represent the required semantics.
Compatibility adapters preserve current HTTP/Expo shapes. Cadence changes are
effective-dated; historical observations retain the rule active when recorded.

## D3 — Owner identity comes from the authenticated MCP connection

The MCP connection resolves an Adepthood principal using existing authentication
and authorization services. Tool arguments never select an owner. Every domain
query includes that resolved owner, and cross-owner misses use non-disclosing
errors consistent with existing HTTP behavior.

## D4 — MCP is stdio first and transport-only

The MVP uses the official MCP SDK over stdio. Tool handlers translate SDK input
and structured results, then delegate to shared services. Protocol errors are
reserved for malformed MCP requests; domain outcomes use the documented
`{ok,data}` / `{ok,error}` envelope.

## D5 — Persist reminders; describe delivery honestly

Existing Expo notifications are device-local and cannot satisfy agent parity,
restart catch-up, or server-side uniqueness. The MVP adds persisted schedules
and an in-app reminder inbox worker. It claims delivery only while the
application worker runs; it does not claim closed-app, push, email, or OS
delivery. Existing device behavior remains a compatibility concern until the
focused UI slice deliberately reconciles it.

## D6 — Sensitive prose is payload, never operational metadata

Event notes and review answers are excluded from logs, URLs, idempotency
receipts, and metadata-only correction records. Receipts retain hashes and
record/deletion identifiers needed for replay, not hidden copies of prose.
Exports are explicit local artifacts. Application-managed deletion purges
content-bearing children, indexes, revisions, and caches; external exports and
operator backups remain outside immediate erasure and are documented honestly.

## D7 — Streaks are optional description

Existing streak calculation remains compatibility data, not authority or moral
judgment. New-user presentation defaults it out of the primary workflow. No
missing day creates an event, and partial/rest/skip/miss copy remains neutral.
