# ADR 0012: A reflection the phone gave up on is delivered late

- **Status:** Accepted
- **Date:** 2026-12-02
- **Issue:** [#3915](https://github.com/Geoffe-Ga/adepthood/issues/3915)
- **Related:** [#3871](https://github.com/Geoffe-Ga/adepthood/issues/3871)
  (the phone's 45 s wait for a reflection),
  [#3916](https://github.com/Geoffe-Ga/adepthood/issues/3916) and
  [#3920](https://github.com/Geoffe-Ga/adepthood/issues/3920) (server
  budgets the phone's waits cover)

## Context

`POST /journal/{id}/resonance` commits a server-paid charge before it dials
the vault or the provider (`_run_admitted_resonance` in
`backend/src/routers/journal.py`). The commit comes first on purpose: no pooled
connection is held across the dial, and two concurrent asks cannot both spend
the same credit.

A client that stops waiting does not stop the handler. Neither uvicorn nor
Starlette's `BaseHTTPMiddleware` cancels an endpoint when the peer goes away.
So when the phone gives up on a reflection, the server still finishes the pass,
saves its notes and keeps the charge. The writer sees "took too long" and has
been charged. `backend/tests/test_reflection_late_delivery.py` reproduces this.

Since #3871, #3916 and #3920 the phone waits longer than the server's own
budget for the call, so this case needs the server to run over its margin. It
is rarer, but it still happens.

Issue #3915 listed three ways to handle it:

1. **Deliver late.** The reflection is saved and shown on the next open, so the
   charge pays for something the writer receives.
2. **Credit back.** Refund the charge when the client is gone before the answer
   is returned.
3. **Pre-flight.** Check for a disconnect after the dial and before charging.

## Decision

**Deliver late.** A pass the phone gave up on keeps its charge only because
its reflection reaches the writer anyway.

This holds because of two rules, both already true and now pinned by tests:

- **A charge stands only when notes were saved.** `_persist_settle_commit`
  keeps the charge only for a pass that persisted notes. An empty pass and a
  demo pass are refunded in the same commit. A pass that fails before that
  commit is credited back by `_refund_failed_pass`.
- **Saved notes are read back by the phone.** The journal entry screen reads
  `GET /journal/{id}/marginalia` each time the entry opens (`useHydrateOnOpen`
  in `frontend/src/features/Journal/useResonance.ts`). When a pass times out on
  the phone, the margin now reads the same route, and the entry's suggestions,
  straight away and merges what the server saved. The message no longer asks
  the writer to try again; it says the reflection will appear in the margin,
  here or on the next open, if it finishes (`LATE_REFLECTION_MESSAGE`).

## Consequences

- No server change, no migration, no new state. The wallet ordering
  (charge, then dial) stays as it is.
- A writer who gave up sees the late reflection when the timed-out pass is
  re-read or the entry next opens. The charge pays for that reflection.
- The phone does not invite another pass after a timeout. A second pass would
  be charged and answered on its own, so it would not double-charge one
  reflection. But it would be asked for only because the writer believed the
  first one had failed.
- **Credit back** was rejected. It needs the server to tell "the answer was
  not delivered" from "the answer was delivered and the ack was lost". Over
  HTTP that cannot be done reliably, so it would refund delivered reflections
  or charge undelivered ones. It would also give away a reflection that is then
  shown on the next open anyway.
- **Pre-flight** was rejected. The charge is committed before the dial, so a
  check after the dial cannot stop it. Moving the charge after the dial would
  undo the ordering that keeps the pool free and stops a double spend.
  Polling for a disconnect also cannot see a phone that has given up but kept
  its socket open.
- Letters (`POST /journal/marginalia/{id}/essay`) follow the same
  charge-then-dial order. This record covers reflections only.
