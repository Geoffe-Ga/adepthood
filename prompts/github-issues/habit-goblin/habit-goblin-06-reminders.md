# Role
Senior scheduling engineer.

# Goal
Implement persisted owner/habit-scoped reminder schedules and an in-app inbox worker with correct quiet-hour, DST, restart, and lifecycle behavior.

# Context
Depends on lifecycle and today. Delivery exists only while the app/worker runs; do not claim OS/email/push delivery unless truly wired and tested.

# Output
Migrations, services, worker, inbox API, injectable clock, and scheduling/concurrency tests.

# Example
A repeated local time creates one occurrence keyed by schedule/date/local-time; restart delivers at most the newest eligible missed occurrence in 24 hours.

# Acceptance criteria
- Reminders start disabled and persist weekdays, local time, IANA zone, enabled/paused state, and optional half-open quiet hours.
- Nonexistent DST times skip; repeated times deliver once; retries cannot duplicate invitations.
- Worker checkpoint/restart behavior, 24-hour catch-up, actual-delivery quiet hours, and enable-from-now semantics pass.
- Pause/archive prevents future invitations without deleting history; invitations never fabricate events.

# Constraints / Done-Done
No overstated delivery claims. No bypasses. TDD with deterministic clocks and database uniqueness, backend check-all, diff review, exact-head CI/review, and `Closes #THIS` are required.
