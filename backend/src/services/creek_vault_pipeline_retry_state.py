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
    VaultVoicePass,
)
from domain.vault_link_jobs import LINK_JOB_STAGES, CreekVaultLinkJobs
from models.vault_pipeline_run import VaultPipelineOutcome
from services.creek_vault_pipeline_hold import outlived_its_deadline, refused_busy
from services.creek_vault_pipeline_results import StageCounts

#: The rungs whose submit Creek answers with a durable job handle under contract
#: 0.14: the LLM classification pass and explicit embedding preparation. Creek
#: creates that job *before* it answers, so a submit cancelled mid-flight may
#: already have been accepted, and its handle is then lost for good (#2933).
#: The voice pass (#3816) is one too: its route answers only with a job.
#: Only these submits outlive the stage clock. Every other rung is synchronous,
#: has no handle to lose, and stays under the clock so a trickling linker cannot
#: stretch a foreground request to the adapter's much longer deadline -- unless
#: its vault admits it as a job too (:func:`admits_job`, contract 0.55, #3995).
JOB_ADMITTING_STAGES: frozenset[VaultPipelineStage] = frozenset(
    {VaultPipelineStage.CLASSIFY, VaultPipelineStage.VOICE, VaultPipelineStage.EMBEDDINGS}
)

#: The rungs a vault listing 0.55 admits as jobs as well: eddies and threads.
_LINK_JOB_RUNGS: Final = frozenset(VaultPipelineStage(stage.value) for stage in LINK_JOB_STAGES)


def admits_job(client: object, stage: VaultPipelineStage) -> bool:
    """Whether ``stage``'s submit to ``client``'s vault is answered with a durable job handle.

    Always for :data:`JOB_ADMITTING_STAGES`. For the clustering rungs, only when
    the adapter says its vault lists 0.55 (#3995); an adapter that cannot say
    (:class:`~domain.vault_link_jobs.CreekVaultLinkJobs`) keeps them
    synchronous, as every vault answered them before.
    """
    if stage in JOB_ADMITTING_STAGES:
        return True
    return (
        stage in _LINK_JOB_RUNGS
        and isinstance(client, CreekVaultLinkJobs)
        and client.admits_link_jobs()
    )


#: What a failed job that was lost reads as: no reason, or ``interrupted``.
_LOST_JOB_CODES: Final = frozenset({None, VaultJobFailureCode.INTERRUPTED})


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


def answered_busy(exc: BaseException, *, job: bool) -> bool:
    """Whether a synchronous rung's refusal was a busy answer, not a lost one.

    Only a synchronous linker: a job-admitting submit (``job``, from
    :func:`admits_job`) may have created its job before any answer, so its
    refusal stays unanswered -- an earlier admission may have landed labels.
    """
    return not job and refused_busy(exc)


def outlived(exc: BaseException, *, job: bool) -> bool:
    """Whether a synchronous linker ran out of time with the vault perhaps still at it."""
    return not job and outlived_its_deadline(exc)


def unanswered_or_busy(exc: BaseException, *, job: bool) -> RefusedBusy | OutlivedDeadline | None:
    """A resubmit that raised: answered ``busy``, a linker that timed out, or unanswered."""
    if answered_busy(exc, job=job):
        return REFUSED_BUSY
    return OUTLIVED_DEADLINE if outlived(exc, job=job) else None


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
    polled: VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob,
    state: Reconciliation,
) -> Reconciliation:
    """What the retry carries forward from a job that came back failed.

    ``busy`` when the vault named lock contention. ``lost`` when it named
    nothing, which is how a job lost to a dead worker reads, and that earns the
    long cooldown before the same pass is resubmitted (#3854). A job a
    restarted vault names ``interrupted`` (0.56, #3995) was lost the same way,
    only said so, and earns the same cooldown.
    """
    failed_job = polled if isinstance(polled, VaultPipelineJob) else None
    code = None if failed_job is None else failed_job.failure_code
    busy = code is VaultJobFailureCode.BUSY
    lost = failed_job is not None and code in _LOST_JOB_CODES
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
