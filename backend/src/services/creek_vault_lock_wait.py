"""How long a call onto one of Creek's content-lock participants listens (#3860).

Creek's content-lock participants -- the journal write and withdrawal, the
Voice Draft write and delete, and every pipeline admission -- wait
``creek._fslock.DEFAULT_LOCK_TIMEOUT_SECONDS`` (10 s) for the lock and then
refuse with ``503 temporarily_unavailable`` and a ``Retry-After``. The pooled
client's standing ``read`` phase is that same 10 s, so the two timers raced and
the busy answer landed just after adepthood stopped listening: on 2026-11-29
journal writes logged ``vault_timeout`` from 17:43 to 17:53 while uploads held
the lock, so every attempt was mislabelled and the wait Creek named was lost.

A lock participant with no deadline of its own therefore runs to the standing
whole-request deadline on both clocks, as a reflection does (#3493). The
whole-request bound does not move; only the ``read`` phase reaches it.
"""

from __future__ import annotations


def call_budget(
    deadline: float | None, *, waits_on_content_lock: bool, standing: float
) -> float | None:
    """The deadline a call widens both clocks to, or ``None`` for the standing ones.

    Args:
        deadline: The call's own whole-request budget, when it names one; it
            always wins, so a longer stage budget is never narrowed.
        waits_on_content_lock: Whether the route is a content-lock participant.
        standing: The standing whole-request deadline, passed in by the caller
            at call time so moving it moves every lock participant with it.

    Returns:
        ``deadline`` when named, else ``standing`` for a lock participant, else
        ``None`` for a call that keeps the pooled client's phase budgets.
    """
    if deadline is not None:
        return deadline
    return standing if waits_on_content_lock else None
