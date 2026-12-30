# Habit Goblin acceptance and traceability

This document is the executable build map for the Orange Habit Goblin spec
(SHA-256 `fafce796208a6bca09c0e9f55bc3f7e2f9f0fdfbe2caaf0bbf901cb00d3f699d`).
Adepthood is authoritative: MCP, HTTP, and Expo must resolve the authenticated
owner and call the same domain services over the same PostgreSQL records.
The governing architecture boundaries are recorded in
[ADR 0014](adr/0014-habit-goblin-contract-boundaries.md).

> **Since 2026-12-28 the MCP front door is Habit Goblin over HTTP, not an stdio
> server here** ([ADR 0017](adr/0017-habit-goblin-for-linked-accounts.md)), and it
> looks and records only. The rows below are the earlier plan, kept as a record.

## Existing Habit action inventory

| Existing user action | Current authoritative path | MCP parity | Delivery issue |
| --- | --- | --- | --- |
| List active habits and tier goals | `GET /habits/` → `routers/habits.py`; `habitManager.loadHabits` | `habit_list` | #3988 |
| Read a habit and recent completions | `GET /habits/{id}` | `habit_get` | #3988 |
| Add/onboard/insert a habit with three tier goals | `POST /habits/`; `habitManager.addHabit`, `insertHabitAt`, `onboardingSave` | `habit_create` | #3983, #3988 |
| Edit name, icon, energy, stage, dates, ordering, reveal state, and notification fields | `PUT /habits/{id}`; Habit settings/reorder UI | `habit_update` | #3983, #3988, #3989 |
| Edit an individual tier goal | `PUT /goals/{id}`; Goal modal | `habit_update` compatibility projection | #3983, #3988 |
| Change the shared goal unit/cadence fields | `PUT /habits/{id}/goals/units` | `habit_update` with explicit effective date | #3983, #3988 |
| Log or backfill positive/negative units | `POST /goal-completions/`; `completed_on`; offline replay | `habit_record_event` | #3984, #3988 |
| Clear all completion history | `DELETE /habits/{id}/completions` | aggregate event deletion parity | #3984, #3988 |
| View story/history and descriptive streaks | `GET /habits/{id}/story`; Habit Story sheet/ledger | `habit_history` | #3984, #3988 |
| Configure device-local notification times/days | Habit settings; `useHabitNotifications` | `habit_configure_reminder`, `habit_list_reminders` | #3987, #3988, #3989 |
| Delete a habit and owned goals/completions | `DELETE /habits/{id}`; `habitManager.deleteHabit` | `habit_delete` | #3988 |
| Archive from Return triage | `Habit.archived_at`; Return triage route | `habit_archive` | #3983, #3988 |
| Reveal/unlock one habit | `Habit.revealed`; `habitManager.unlockHabit` | `habit_update` compatibility projection | #3983, #3988, #3989 |
| Reveal all or re-lock untouched habits | `habitManager.revealAllHabits`, `lockUntouchedHabits`; Habits drawer | preserve the explicit Expo compatibility workflow; no agent-side bulk bypass | #3989, #3990 |
| Link/unlink writing and practice habits | UI flags and user-practice services | preserved existing APIs; not silently widened into Habit MCP | compatibility regression in #3989/#3990 |
| Switch quick-log/edit mode, paginate, retry loading, open drawers/modals, inspect markers/tooltips | `HabitsScreen`, `HabitsDrawer`, `GoalModal` presentation state | presentation-only compatibility boundary; no server or MCP mutation | #3989 regression coverage |

Pause/resume, individual event correction/deletion, experiment reviews,
server-persisted reminders, export, and owner-scoped full deletion do not yet
exist as complete Habit workflows. They are additions, not aliases for weaker
existing behavior.

## Requirement-to-test checklist

| Requirement | Evidence required | Issue |
| --- | --- | --- |
| Validated lifecycle, APTITUDE stage, smallest unit, future-effective cadence revisions | service, migration, invalid-patch, history, owner-isolation tests | #3983 |
| Five effective-time event kinds; backfill/edit/delete; no fabricated misses | service/database CRUD and sensitive-deletion tests | #3984 |
| Concurrent idempotency replay/conflict/deletion receipt | real PostgreSQL race and restart tests | #3984 |
| User-zone `today`, cadence explanations, boundaries, pauses, revisions | recurrence fixtures for every supported cadence, midnight and both DST transitions | #3985 |
| Atomic keep/revise/pause/release review | transaction rollback, retry, and all-decision tests | #3986 |
| Persisted reminder inbox, quiet hours, DST/restart dedupe | injectable-clock worker and uniqueness tests | #3987 |
| Complete official-SDK MCP discovery and calls | real SDK client over stdio plus schema/annotation tests | #3988 |
| UI/MCP same-record parity and offline retries | seam-crossing journey tests and idempotency-key reuse | #3989 |
| JSON/CSV export and owner-only full deletion | artifact schema, cascades, cross-owner, backup-limit tests | #3990 |
| Existing-data compatibility and final completion gate | upgrade fixtures, all existing Habit regressions, full backend/frontend/E2E gates | #3990 |

## Cross-cutting pass/fail matrix

- [ ] Every UI action above has working MCP parity or an explicitly tested,
  documented compatibility boundary.
- [ ] Create through MCP is visible in Expo; edit through Expo is visible
  through MCP with the same stable record ID and owner.
- [ ] All supported recurrence types, local midnight, DST, start/end, pause,
  resume, backfill, and cadence revision fixtures pass without rewriting past
  meaning.
- [ ] Same-key concurrent writes create one event; changed payload conflicts;
  failed review effects roll back the review.
- [ ] All five event kinds and four review decisions pass create/correct/delete
  or defined transition tests.
- [ ] Pause/archive suppresses due reminders but retains history.
- [ ] Migration upgrades preserve existing data and downgrade/recovery limits
  are documented.
- [ ] Actual MCP SDK discovery/call tests, existing Habit tests, all applicable
  check-all scripts, CI, and exact-head review are green.

## Baseline at issue #3982 start

Repository head: `0d656c69dbcfbe6c8a6af5693d054518744a92a0`.

- Focused frontend Habit baseline: **398 passed** in 3 suites:

  ```shell
  cd frontend
  npm test -- --runInBand \
    src/features/Habits/hooks/__tests__/useHabitActions.test.tsx \
    src/features/Habits/services/__tests__/habitManager.test.ts \
    src/features/Habits/components/__tests__/HabitSettingsModal.test.tsx
  ```

- Focused backend Habit baseline: **83 passed**:

  ```shell
  source .venv/bin/activate
  ./scripts/backend/test.sh tests/test_habits_api.py
  ```

- Worktree was clean and equal to `origin/main` before the issue branch.
- A local full migration run requires a configured PostgreSQL `DATABASE_URL`;
  no unavailable migration result is reported as passing.
- No `green` executable or project marker exists. Repository-native
  `scripts/backend/check-all.sh`, `scripts/frontend/check-all.sh`, commit hooks,
  GitHub CI, journey ledger, and reviewer verdict are the quality gates.

The final issue replaces these baseline statements with exact final commands,
counts, SHAs, and outcomes.
