# Role
Senior domain engineer specializing in calendrical recurrence.

# Goal
Implement deterministic `today`/due calculations using the user's IANA timezone and Adepthood's authoritative cadence semantics.

# Context
Depends on lifecycle and events. Never derive the user's calendar date from server local time. Archived/paused/out-of-bound habits are not due.

# Output
Injectable-clock domain service, API adapter, rule explanations, and recurrence fixture suite.

# Example
At a UTC instant spanning local midnight, America/Los_Angeles and Asia/Tokyo can return different due dates with an explicit rule explanation.

# Acceptance criteria
- Fixtures cover every supported cadence, local midnight, both DST transitions, start/end boundaries, pause/resume, backfill, and cadence revision.
- Optional local date/timezone overrides validate; defaults come from authenticated user settings.
- Results explain the authoritative rule and never reinterpret prior events.
- Archived habits and paused periods are excluded without inventing misses.

# Constraints / Done-Done
Do not invent cadence types. No bypasses. TDD, backend check-all, deterministic fixture review, exact-head CI/review, and `Closes #THIS` are required.
