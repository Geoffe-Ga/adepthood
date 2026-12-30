# Role
Senior MCP/FastAPI integration engineer.

# Goal
Expose the complete authenticated `habit_*` tool surface over official MCP stdio, reusing the exact same owner-scoped domain services and database as Adepthood.

# Context
Depends on Issues 2–6. A user ID in tool arguments is never authorization. Transport remains separate from domain logic.

# Output
Official SDK server, auth configuration, explicit input/output schemas and
annotations, complete `docs/habit-goblin-mcp-contract.md`, connection example,
and real SDK client/transport tests.

# Example
An authenticated agent calls `habit_record_event`; the existing UI immediately reads the same event ID from Adepthood.

# Acceptance criteria
- Required tools: list/get/create/update/pause/resume/archive, event CRUD, history, today, review, reminder configure/list/delete, export, and full deletion; expose existing explicit habit delete if present.
- Envelopes, pagination, filters, timestamps, errors, idempotency, read/write/destructive annotations, and examples match the spec.
- MCP discovery and calls pass through an actual SDK client/stdio transport.
- Auth/owner isolation matches HTTP; failed or cross-owner calls cannot mutate data.

# Constraints / Done-Done
No replacement wire protocol, database, or invented upstream API. No bypasses. TDD, backend check-all, transport/security/diff review, exact-head CI/review, and `Closes #THIS` are required.
