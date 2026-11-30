"""How one stage run's retries remember the way its last attempt ended.

Split out of :mod:`services.creek_vault_pipeline`, which keeps the clocks and
the wire; this module is only the vocabulary its reconciliation loop carries
between attempts. An attempt ends answered (counts, a job handle, a refusal),
answered *busy* -- the vault wrote nothing and said so -- or unanswered. A
synchronous linker that ran out of time is unanswered with one more fact
attached (#3866): the vault may still be computing it, so its resubmit waits
for a whole-stage cooldown and an idle vault rather than a second or two.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from domain.creek_vault import (
    VaultClassificationPass,
    VaultJobFailureCode,
    VaultLinkPass,
    VaultPipelineJob,
    VaultPipelineStage,
)
from models.vault_pipeline_run import VaultPipelineOutcome
from services.creek_vault_pipeline_hold import outlived_its_deadline, refused_busy
from services.creek_vault_pipeline_results import StageCounts

#: The rungs whose submit Creek answers with a durable job handle under contract
#: 0.14: the LLM classification pass and explicit embedding preparation. Creek
#: creates that job *before* it answers, so a submit cancelled mid-flight may
#: already have been accepted, and its handle is then lost for good (#2933).
#: Only these submits outlive the stage clock. Every other rung is synchronous,
#: has no handle to lose, and stays under the clock so a trickling linker cannot
#: stretch a foreground request to the adapter's much longer deadline.
JOB_ADMITTING_STAGES: frozenset[VaultPipelineStage] = frozenset(
    {VaultPipelineStage.CLASSIFY, VaultPipelineStage.EMBEDDINGS}
)


@dataclass(frozen=True)
class RunResult:
    """The persisted identity and current outcome of one logical stage run."""

    run_id: int
    outcome: VaultPipelineOutcome
    #: The attempt left in flight was refused ``busy``: Creek answered, and
    #: wrote nothing, so the run is not ambiguous for it.
    busy: bool = False
    #: The attempt left in flight was a synchronous linker that outlived its
    #: deadline: the vault may still be computing it (#3866).
    timed_out: bool = False


def answered_busy(exc: BaseException, stage: VaultPipelineStage) -> bool:
    """Whether a synchronous rung's refusal was a busy answer, not a lost one.

    Only a synchronous linker: a job-admitting submit (:data:`JOB_ADMITTING_STAGES`)
    may have created its job before any answer, so its refusal stays
    unanswered -- an earlier admission may have landed labels.
    """
    return stage not in JOB_ADMITTING_STAGES and refused_busy(exc)


def outlived(exc: BaseException, stage: VaultPipelineStage) -> bool:
    """Whether a synchronous linker ran out of time with the vault perhaps still at it."""
    return stage not in JOB_ADMITTING_STAGES and outlived_its_deadline(exc)


def unanswered_or_busy(
    exc: BaseException, stage: VaultPipelineStage
) -> RefusedBusy | OutlivedDeadline | None:
    """A resubmit that raised: answered ``busy``, a linker that timed out, or unanswered."""
    if answered_busy(exc, stage):
        return REFUSED_BUSY
    return OUTLIVED_DEADLINE if outlived(exc, stage) else None


@dataclass(frozen=True)
class Reconciliation:
    """The mutable facts carried between bounded reconciliation attempts."""

    job: VaultPipelineJob | None
    ambiguous: bool
    #: The latest answer -- a failed job or a refused resubmit -- said ``busy``.
    busy: bool = False
    #: The latest answer was an admitted job that came back failed with no
    #: reason -- how a job lost to a dead worker reads (#3854).
    lost: bool = False
    #: The latest attempt was a synchronous linker that ran out of time (#3866).
    timed_out: bool = False


class RefusedBusy:
    """The marker a resubmit the vault refused ``busy`` answers with."""


REFUSED_BUSY: Final = RefusedBusy()


class OutlivedDeadline:
    """The marker a synchronous linker resubmit that ran out of time answers with."""


OUTLIVED_DEADLINE: Final = OutlivedDeadline()


def continue_after_retry(
    retried: tuple[VaultPipelineOutcome, StageCounts]
    | VaultPipelineJob
    | RefusedBusy
    | OutlivedDeadline
    | None,
    state: Reconciliation,
) -> VaultPipelineOutcome | Reconciliation:
    """Advance after the retry already published its handle or terminal answer."""
    if retried is None or isinstance(retried, OutlivedDeadline):
        return Reconciliation(job=None, ambiguous=True, timed_out=retried is not None)
    if isinstance(retried, RefusedBusy):
        return Reconciliation(job=None, ambiguous=state.ambiguous, busy=True)
    if isinstance(retried, VaultPipelineJob):
        return Reconciliation(job=retried, ambiguous=state.ambiguous)
    return retried[0]


def after_failed_poll(
    polled: VaultClassificationPass | VaultLinkPass | VaultPipelineJob, state: Reconciliation
) -> Reconciliation:
    """What the retry carries forward from a job that came back failed.

    ``busy`` when the vault named lock contention. ``lost`` when it named
    nothing, which is how a job lost to a dead worker reads, and that earns the
    long cooldown before the same pass is resubmitted (#3854).
    """
    failed_job = polled if isinstance(polled, VaultPipelineJob) else None
    busy = failed_job is not None and failed_job.failure_code is VaultJobFailureCode.BUSY
    lost = failed_job is not None and failed_job.failure_code is None
    return Reconciliation(job=None, ambiguous=state.ambiguous, busy=busy, lost=lost)


def first_reconciliation(
    job: VaultPipelineJob | None, left_in_flight: RunResult | None
) -> Reconciliation:
    """Where reconciliation starts: a lost answer is ambiguous; a busy refusal was an answer.

    ``None`` is an attempt nobody watched end -- a row resumed after a restart
    -- and reads as lost.
    """
    busy = left_in_flight is not None and left_in_flight.busy
    return Reconciliation(
        job=job,
        ambiguous=job is None and not busy,
        busy=busy,
        timed_out=left_in_flight is not None and left_in_flight.timed_out,
    )
