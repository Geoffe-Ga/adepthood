"""Every wait a vault pass makes, as one table (#3996).

A vault pass is advanced one bounded step at a time from its durable row
(#3879, #3994): no step sleeps, and a wait is only ever a value written to the
row's ``next_check_at``. That value is always computed here, from the row's
stage and the condition it is waiting on:

* :attr:`PassCondition.JOB_GOING` -- the vault reports the row's job
  ``queued`` or ``running``. It is checked first after :data:`TICK`, then as
  often as the time already spent, capped at a minute, and given up
  ``ambiguous`` six hours after the row was recorded.
* :attr:`PassCondition.LOCK_HELD` -- the vault reports another pass holding
  its lock. The linker waits as a row, on the job's cadence and ceiling: a
  queued linker past it is held back ``deferred``, a resubmitted one ends
  ``ambiguous``.
* :attr:`PassCondition.TRANSIENT` -- a refused or unanswered dial, or a job
  that failed ``busy``: resubmitted in seconds.
* :attr:`PassCondition.JOB_LOST` -- a job that failed with no reason or
  ``interrupted``, or a synchronous linker that timed out: the vault may have
  just restarted out of memory (#3854), so it is resubmitted in minutes.
* :attr:`PassCondition.VAULT_UNHEARD` -- the vault answered no handshake while
  the row holds a job: set back one tick, never polled and taken for lost
  (#3900).
* :attr:`PassCondition.CLIENT_UNRESOLVED` -- no client could be built for the
  row's account: set aside for the claim's stale horizon (#3897).

A run's submissions are counted across ``TRANSIENT`` and ``JOB_LOST``, so the
two share one attempt bound (:func:`attempts_spent`). The lease that carries a
row between workers is timed here too, because its horizons are waits the
pass makes as well.

No I/O: the table is data, and the steps that write ``next_check_at`` read it.
"""

from __future__ import annotations

import enum
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta
from types import MappingProxyType
from typing import Final

from domain.creek_vault import VaultPipelineStage


class PassCondition(enum.StrEnum):
    """What a row is waiting on when a step writes its ``next_check_at``."""

    JOB_GOING = "job_going"
    LOCK_HELD = "lock_held"
    TRANSIENT = "transient"
    JOB_LOST = "job_lost"
    VAULT_UNHEARD = "vault_unheard"
    CLIENT_UNRESOLVED = "client_unresolved"


class Pacing(enum.Enum):
    """How a rule's delay grows.

    Attributes:
        BY_AGE: The time the row has already spent, between ``first`` and
            ``cap``: a check at ``t`` is followed by one at ``2t``, read off
            the row's own stamp, so no process remembers the last one.
        BY_ATTEMPT: ``first`` doubled per earlier attempt, up to ``cap``.
        FIXED: Always ``first``.
    """

    BY_AGE = enum.auto()
    BY_ATTEMPT = enum.auto()
    FIXED = enum.auto()


@dataclass(frozen=True)
class WaitRule:
    """Check again after this long, at most this many times or for this long."""

    pacing: Pacing
    first: timedelta
    cap: timedelta
    #: Submissions a run may make before it ends; ``None`` for no bound.
    attempts: int | None = None
    #: The row's age past which it stops waiting; ``None`` for no ceiling.
    ceiling: timedelta | None = None

    def delay(self, *, age: timedelta = timedelta(0), attempt: int = 1) -> timedelta:
        """The wait before the next check of a row ``age`` old, after attempt ``attempt``."""
        if self.pacing is Pacing.BY_AGE:
            return min(max(age, self.first), self.cap)
        if self.pacing is Pacing.BY_ATTEMPT:
            return min(self.first * (1 << (attempt - 1)), self.cap)
        return self.first

    def outlived(self, age: timedelta) -> bool:
        """Whether a row ``age`` old has waited past this rule's ceiling."""
        return self.ceiling is not None and age >= self.ceiling


#: How often each worker's tick looks for due rows, and how soon a freshly
#: submitted job is first checked: a single document's pass lands within
#: seconds of the request that started it.
TICK: Final = timedelta(seconds=5)

#: The longest a job that is still going goes unchecked (#3879). Each check is
#: proxied traffic to the vault, and Fly's proxy auto-stops a Machine about four
#: minutes (240 s) after proxied traffic stops, seeing nothing of the work
#: inside it. Sixty seconds leaves room for three missed or late ticks inside
#: that window, so a check that finds the vault still working is also what
#: keeps it from being stopped mid-pass. Raise it only once the vault keeps
#: itself up for its own job (Geoffe-Ga/Creek-Vault#2204).
KEEP_AWAKE_MAX_CHECK: Final = timedelta(seconds=60)

#: How long a job the vault still reports going is followed before its run is
#: recorded ``ambiguous`` and its slot let go. A ~13,000-fragment managed
#: vault's LLM classification ran past the old thirty-minute ceiling, and the
#: keep-awake checks would stop a long pass's vault mid-pass if this were short;
#: it is still a bound, so a job Creek lost track of cannot hold an account, or
#: keep its vault awake, for ever.
JOB_CEILING: Final = timedelta(hours=6)

#: Submissions one stage run may make, the first included, before it ends.
STAGE_ATTEMPTS: Final = 3

#: A transient answer's retry: one second, doubling, capped at thirty, so a
#: sick vault is neither hammered nor allowed to turn into a request-rate loop.
_TRANSIENT_FIRST: Final = timedelta(seconds=1)
_TRANSIENT_CAP: Final = timedelta(seconds=30)

#: A lost job's cooldown. On 2026-11-29 a whole-corpus classification ran a
#: 1 GB vault out of memory, and a one-second retry resubmitted the same pass
#: onto the restarted, still-starved vault 53 seconds later (#3854): five
#: minutes, doubling, capped at thirty.
_LOST_FIRST: Final = timedelta(minutes=5)
_LOST_CAP: Final = timedelta(minutes=30)

#: How long a claim goes without a heartbeat before another worker may take its
#: row back, and so how long a row whose client cannot be resolved is set aside.
CLAIM_STALE_AFTER: Final = timedelta(minutes=2)

#: How often a step beats its claim while it runs.
CLAIM_HEARTBEAT: Final = timedelta(seconds=30)

#: How far ahead a claim pushes its row, so a step that dies before choosing the
#: row's next check brings it back on the slowest keep-awake cadence.
CLAIM_HOLD: Final = KEEP_AWAKE_MAX_CHECK

#: How long an unclaimed row is presumed to be a live request's (#3864): a
#: request records its first rung before it claims it.
UNOWNED_GRACE: Final = CLAIM_STALE_AFTER

_JOB_GOING: Final = WaitRule(Pacing.BY_AGE, TICK, KEEP_AWAKE_MAX_CHECK, ceiling=JOB_CEILING)

#: The rule each condition is waited out under, before it is spread over stages.
_RULE_BY_CONDITION: Final[Mapping[PassCondition, WaitRule]] = {
    PassCondition.JOB_GOING: _JOB_GOING,
    PassCondition.LOCK_HELD: _JOB_GOING,
    PassCondition.TRANSIENT: WaitRule(
        Pacing.BY_ATTEMPT, _TRANSIENT_FIRST, _TRANSIENT_CAP, attempts=STAGE_ATTEMPTS
    ),
    PassCondition.JOB_LOST: WaitRule(
        Pacing.BY_ATTEMPT, _LOST_FIRST, _LOST_CAP, attempts=STAGE_ATTEMPTS
    ),
    PassCondition.VAULT_UNHEARD: WaitRule(Pacing.FIXED, TICK, TICK),
    PassCondition.CLIENT_UNRESOLVED: WaitRule(Pacing.FIXED, CLAIM_STALE_AFTER, CLAIM_STALE_AFTER),
}

#: Every wait a pass makes, by stage and condition. Today every stage waits
#: alike; the key is the stage so that a rung that needs its own schedule gets
#: an entry here rather than a branch at a call site.
PASS_WAITS: Final[Mapping[tuple[VaultPipelineStage, PassCondition], WaitRule]] = MappingProxyType(
    {
        (stage, condition): rule
        for stage in VaultPipelineStage
        for condition, rule in _RULE_BY_CONDITION.items()
    }
)


def pass_wait(stage: VaultPipelineStage, condition: PassCondition) -> WaitRule:
    """The rule a ``stage`` row waiting on ``condition`` is scheduled by."""
    return PASS_WAITS[stage, condition]


def retry_delay(stage: VaultPipelineStage, attempt_count: int, *, lost: bool) -> timedelta:
    """How long a run that has made ``attempt_count`` submissions waits before the next."""
    condition = PassCondition.JOB_LOST if lost else PassCondition.TRANSIENT
    return pass_wait(stage, condition).delay(attempt=attempt_count)


def attempts_spent(stage: VaultPipelineStage, attempt_count: int) -> bool:
    """Whether a run that has made ``attempt_count`` submissions may make no more."""
    bound = pass_wait(stage, PassCondition.TRANSIENT).attempts
    return bound is not None and attempt_count >= bound
