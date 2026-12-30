# Habit Goblin implementation map

Authoritative spec SHA-256: `fafce796208a6bca09c0e9f55bc3f7e2f9f0fdfbe2caaf0bbf901cb00d3f699d`

Outcome: expose Adepthood's owner-scoped habit domain through authenticated MCP tools while preserving the existing FastAPI/PostgreSQL and Expo/offline architecture. Adepthood remains the sole source of truth.

Sequence:

| # | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| 01 | [Contract and baseline (#3982)](habit-goblin-01-contract-baseline.md) | Contract/docs | — |
| 02 | [Lifecycle foundation (#3983)](habit-goblin-02-lifecycle.md) | Backend | 01 |
| 03 | [Event ledger and idempotency (#3984)](habit-goblin-03-events.md) | Backend | 02 |
| 04 | [Authoritative today calculation (#3985)](habit-goblin-04-today.md) | Backend | 02, 03 |
| 05 | [Atomic experiment reviews (#3986)](habit-goblin-05-reviews.md) | Backend | 02, 03 |
| 06 | [Persisted reminders (#3987)](habit-goblin-06-reminders.md) | Backend | 04 |
| 07 | [Official-SDK MCP transport (#3988)](habit-goblin-07-mcp.md) | Backend | 02–06 |
| 08 | [Habit UI and offline parity (#3989)](habit-goblin-08-ui-offline.md) | Full-stack | 02–07 |
| 09 | [Privacy acceptance and hardening (#3990)](habit-goblin-09-privacy-acceptance.md) | Full-stack | 01–08 |

```text
01 → 02 → 03 ─┬→ 04 → 06 ─┐
              └→ 05 ──────┼→ 07 → 08 → 09
                           ┘
```

Every slice preserves JWT owner isolation, uses shared domain services for UI/API/MCP, adds tests before behavior, registers user-facing journeys, runs the applicable side-specific `check-all.sh`, and requires exact-head CI plus reviewer clearance before merge.
