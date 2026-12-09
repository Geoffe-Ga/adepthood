# Habit Goblin implementation map

Authoritative spec SHA-256: `fafce796208a6bca09c0e9f55bc3f7e2f9f0fdfbe2caaf0bbf901cb00d3f699d`

Outcome: expose Adepthood's owner-scoped habit domain through authenticated MCP tools while preserving the existing FastAPI/PostgreSQL and Expo/offline architecture. Adepthood remains the sole source of truth.

Sequence:

1. Acceptance inventory, decisions, baseline, and contract skeleton.
2. Habit lifecycle schema and service foundation.
3. Effective-time event ledger and idempotency.
4. Timezone-aware authoritative due calculation.
5. Atomic experiment reviews.
6. Persisted reminder scheduling and delivery inbox.
7. Official-SDK MCP transport and complete tool surface.
8. Focused Habit UI controls and offline parity.
9. Export/deletion, migration compatibility, E2E, docs, and hardening.

Every slice preserves JWT owner isolation, uses shared domain services for UI/API/MCP, adds tests before behavior, registers user-facing journeys, runs the applicable side-specific `check-all.sh`, and requires exact-head CI plus reviewer clearance before merge.
