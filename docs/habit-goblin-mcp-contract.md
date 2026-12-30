# Habit MCP contract

Status: contract inventory for issue #3982. The transport and domain bindings
land in dependency order through issues #3983–#3990; this document must not be
read as a claim that unmerged tools already run.
Ownership, persistence, reminder, deletion, and sensitive-content boundaries
are fixed by [ADR 0014](adr/0014-habit-goblin-contract-boundaries.md).

> **Since 2026-12-28 the front door is Habit Goblin over HTTP, not an stdio server
> here** ([ADR 0017](adr/0017-habit-goblin-for-linked-accounts.md)). What follows is
> the earlier plan, kept as a record.

## Connection and identity

The server uses official MCP stdio. Authentication resolves an Adepthood owner
outside tool arguments; no tool accepts `user_id`. The final connection example
will invoke the repository's `mcp` entry point with credentials supplied only by
the runtime environment, never command-line values or committed files.

## Shared wire rules

- Success: `{"ok": true, "data": ...}`.
- Failure: `{"ok": false, "error": {"code": "...", "message": "...", "field": null}}`.
- Domain codes: `VALIDATION_ERROR`, `NOT_FOUND`, `CONFLICT`, `NO_MATCH`,
  `INTEGRATION_UNAVAILABLE`, and `UNAUTHORIZED`.
- List calls accept `limit` (default 50, maximum 100) and opaque `cursor`, and
  return `{"items": [...], "next_cursor": null|string}` in deterministic order
  with ID as the final tie-breaker.
- Range starts are inclusive and ends exclusive.
- Writes require a caller-generated `idempotency_key`, scoped by authenticated
  owner and operation. Exact replay returns the current record and
  `replayed: true`; changed payload conflicts; deleted replay returns a
  content-free deletion receipt.
- Offset-bearing ISO 8601 instants are required. Local calendar fields are
  explicit dates paired with an IANA timezone where interpretation requires it.
- Create/update/state changes return authoritative saved records. Deletes return
  `{id, deleted: true}`.

## Tool inventory

The executable inventory is `backend/src/habit_mcp/contract.py`.

| Tool | Purpose | Important arguments | Annotation |
| --- | --- | --- | --- |
| `habit_list` | Page authoritative habits by active/paused/archived state | `state?`, pagination | read |
| `habit_get` | Read one owned habit | `habit_id` | read |
| `habit_create` | Create a habit and smallest completion unit | required habit fields, `idempotency_key` | write, idempotent |
| `habit_update` | Patch fields; cadence changes require effective date | `habit_id`, `patch`, `cadence_effective_date?`, key | write, idempotent |
| `habit_pause` / `habit_resume` / `habit_archive` | Explicit safe lifecycle transitions | `habit_id`, key | write, idempotent |
| `habit_delete` | Existing explicit personal-content deletion parity | `habit_id`, key | destructive, idempotent |
| `habit_record_event` | Record one of five effective-time event kinds | `habit_id`, kind/time/quantity/unit/note, key | write, idempotent |
| `habit_update_event` | Correct an event without rewriting creation time | `event_id`, partial patch, key | write, idempotent |
| `habit_delete_event` | Delete event and private content | `event_id`, key | destructive, idempotent |
| `habit_history` | Page events, reviews, and schedule revisions | `habit_id`, range/kind filters, pagination | read |
| `habit_today` | Explain due habits in an explicit/user timezone | `local_date?`, `timezone?` | read |
| `habit_review_experiment` | Atomically store reflection and explicit effect | habit/reflections/decision/revision patch/key | write, idempotent |
| `habit_configure_reminder` | Create/update a persisted schedule | habit/schedule/quiet-hour fields/key | write, idempotent |
| `habit_list_reminders` | Page schedules and state | `habit_id?`, pagination | read |
| `habit_delete_reminder` | Delete one schedule | `reminder_id`, key | destructive, idempotent |
| `habit_export_data` | Create a local JSON or CSV artifact | `format: json|csv` | read |
| `habit_delete_all_data` | Delete authenticated owner's Habit data | `confirmation: DELETE_ALL_USER_DATA`, key | destructive, idempotent |

Every tool's final schema, defaults, errors, complete result, and copy-pastable
valid example are completion criteria for #3988/#3990. The table establishes
names and semantic boundaries; later issues may add fields required by the
authoritative Adepthood model but may not silently remove or weaken these.

## MCP annotation mapping

The executable `read_only`, `destructive`, and `idempotent` contract fields map
to the official SDK's `readOnlyHint`, `destructiveHint`, and `idempotentHint`
tool annotations. Read tools set `readOnlyHint: true`; every mutation sets
`readOnlyHint: false` and `idempotentHint: true`; only the four explicit delete
tools set `destructiveHint: true`. The contract tests hold that inventory and
those combinations stable. The #3988 transport must emit these hints rather
than relying on SDK defaults and must set `openWorldHint: false` because Habit
tools operate only on the authenticated owner's Adepthood records or an
explicit local export artifact, not arbitrary external systems.
