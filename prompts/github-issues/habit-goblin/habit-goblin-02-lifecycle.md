# Role
Senior FastAPI/PostgreSQL engineer extending Adepthood's authoritative Habit domain.

# Goal
Implement validated habit creation/revision and pause/resume/archive lifecycle with schedule history and migration safety.

# Context
Depends on Issue 1. Preserve existing IDs, JWT owner isolation, Goal/Habit compatibility, authoritative APTITUDE definitions, and recurrence names.

# Output
Migrations, service methods, API compatibility adapters, schemas, and unit/integration/migration tests.

# Example
A cadence change requires an explicit effective local date, creates a revision, and leaves earlier events interpreted by the old cadence.

# Acceptance criteria
- Name, intention, cadence, local start, nullable end/review date, authoritative APTITUDE stage, and smallest completion unit validate at the service boundary.
- Pause/resume/archive are history-preserving; repeated same-state requests are safe no-ops.
- Cadence revisions are future-effective and retain schedule history.
- Migration upgrades existing data safely with rollback/recovery notes and compatibility tests.
- Cross-owner access is rejected and invalid patches are atomic.

# Constraints / Done-Done
No MCP transport or reminder worker yet. No bypass comments or weakened gates; fix root causes. TDD, backend check-all, migration tests, diff review, exact-head CI/review, and `Closes #THIS` are required.
