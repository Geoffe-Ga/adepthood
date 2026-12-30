# Role
Senior transactional-domain engineer.

# Goal
Persist experiment reflections and atomically apply keep, revise, pause, or release.

# Context
Depends on lifecycle. Reflection text is sensitive and never interpreted automatically.

# Output
Review migration/service/API, idempotency, deletion semantics, and transactional tests.

# Example
If a supplied revise patch is invalid, neither the review nor any habit mutation commits.

# Acceptance criteria
- Energy/friction answers plus explicit decision persist for all four decisions.
- keep changes no lifecycle state; revise applies only the explicit patch; pause pauses; release archives.
- Review and effect commit atomically, including concurrent retries and failures.
- History returns reviews without leaking private text to logs/errors; deletion/clearing purges managed copies.

# Constraints / Done-Done
Never infer decisions or meaning. No bypasses. TDD, transaction/owner-isolation tests, backend check-all, diff review, exact-head CI/review, and `Closes #THIS` are required.
