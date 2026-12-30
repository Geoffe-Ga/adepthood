# Role
Senior Expo/React Native engineer preserving Adepthood's design and offline model.

# Goal
Add only the missing Habit controls for lifecycle, event editing, reviews, reminders, and MCP/UI parity while preserving offline synchronization.

# Context
Depends on backend services and MCP contracts. Orange is an accent within existing visual conventions. Streaks remain descriptive and hidden by default for new users.

# Output
Accessible UI/client/offline queue changes, journey ledger entry, component tests, and seam-crossing E2E coverage.

# Example
Create via MCP and read in UI; edit in UI/offline queue and read through MCP with the same stable ID after sync.

# Acceptance criteria
- Existing Habit actions remain functional; missing pause/resume/archive, five-kind event correction/deletion, review, and reminder controls persist.
- Inputs are labeled/keyboard accessible with visible validation and useful empty states; no shame, diagnosis, or automatic reflection interpretation.
- Offline retries preserve idempotency keys and do not duplicate events/reviews.
- UI↔API↔database and UI↔MCP parity journeys cover same-record and owner behavior.

# Constraints / Done-Done
No decorative scope expansion or new general wellness platform. No bypasses. TDD, frontend check-all, targeted backend regressions, journey ledger/E2E, diff review, exact-head CI/review, and `Closes #THIS` are required.
