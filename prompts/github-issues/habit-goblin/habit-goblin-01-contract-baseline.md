# Role
Senior Adepthood engineer establishing the Habit Goblin integration contract.

# Goal
Inventory every existing Habit-screen action, map it to MCP parity, document decisions/deletion rules, and land an executable contract skeleton with baseline evidence.

# Context
Authoritative spec: Orange Habit Goblin (`fafce796...`). Adepthood FastAPI/PostgreSQL and Expo services remain authoritative. Inspect existing auth, recurrence, APTITUDE, notification, offline queue, schema, and UI before changing contracts.

# Output
`docs/habit-goblin-acceptance.md`, ADR 0014, initial
`docs/habit-goblin-mcp-contract.md`, contract types/tests, and recorded baseline
commands/results. No disconnected database or invented APTITUDE/cadence
semantics.

# Example
The acceptance map explicitly links “create habit in UI” and `habit_create` to the same owner-scoped service and stable record ID.

# Acceptance criteria
- Every current Habit-screen action is inventoried and mapped to an MCP tool or documented compatibility adapter.
- Requirements, exclusions, migrations, privacy, auth, deletion, reminder limits, and pass/fail scenarios are traceable to tests/slices.
- MCP success/error envelope, pagination, timestamp, idempotency, and annotations are documented and schema-tested.
- Existing Habit backend and frontend tests plus applicable check-all gates are green with exact commands recorded.

# Constraints / Done-Done
Depends on no feature issue. Do not implement domain behavior assigned to later slices. No `noqa`, `# type: ignore`, `pylint: disable`, `eslint-disable`, or equivalent. Fix the root cause; any genuine third-party exception requires the documented four-line escape hatch and review date. TDD, applicable `scripts/<side>/check-all.sh`, clean diff review, exact-head CI/review, and `Closes #THIS` are required.
