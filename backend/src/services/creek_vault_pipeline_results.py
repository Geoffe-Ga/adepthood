"""Read Creek's counts and opaque job answers into the durable pipeline vocabulary.

These projections contain no network, scheduling or credential state. Keeping
result interpretation apart from orchestration makes partial classification,
real link loss and recoverable job identity explicit at their wire boundary.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Final
from uuid import UUID

from domain.creek_vault import (
    VaultClassificationPass,
    VaultJobFailureCode,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
    VaultVoicePass,
)
from domain.vault_job_failure import failure_code_is_final
from domain.vault_model_only import (
    CreekVaultClassifierRefusedError,
    CreekVaultLinkerModelUnavailableError,
    model_praxis_count,
)
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun

_LOGGER = logging.getLogger(__name__)


def classification_outcome(result: VaultClassificationPass) -> VaultPipelineOutcome:
    """Read a classification pass as the outcome it is.

    ``complete: false`` is not a failure. The pass is resumable and short-circuits
    on what it already stamped, so an incomplete run means the honest next step is
    to call again — and the labels it did write are real, which is why the stages
    that read them are still allowed to run in the same pass.

    Every pass that reaches here was answered by the model: an answer naming any
    other classifier is refused at the wire (#3817) and never becomes a
    :class:`VaultClassificationPass`, so no keyword sort can be read as partly
    done.
    """
    return VaultPipelineOutcome.COMPLETED if result.complete else VaultPipelineOutcome.INCOMPLETE


@dataclass(frozen=True)
class StageCounts:
    """What one rung reached, in the one vocabulary both routes are read through.

    Creek answers a classification pass and a linker stage in different fields,
    and the scheduler that records them does not care which route answered: what
    it needs is how much was looked at, how much was acted on, and how much was
    lost. Defaulting all three to zero is what lets a failed attempt be recorded
    with the same call as a successful one -- a stage that did not land reached
    nothing, and saying so is more honest than leaving the row's counts to a
    sentinel.

    Attributes:
        seen: Fragments the stage loaded or visited; for the voice pass, the
            voice profiles it wrote (#3816).
        touched: Fragments it rewrote, or links it emitted; for the voice
            pass, the register samples it wrote.
        lost: Fragments it dropped to noise. Only a clustering stage can lose
            any; the classification pass loses nothing. For the voice pass,
            the stale samples it removed: copies whose fragment left the
            corpus, which is the pass keeping ``07-Voice/`` true, not a loss
            of writing.
        praxis_marked: Fragments a classification pass raised to a stronger
            praxis potential, when the vault vouched the count as the model's
            (:func:`~domain.vault_model_only.vouch_praxis_count`, #3814).
            ``None`` for every linker stage, every failure, and a pass whose
            count may be keyword-made.
        failure_code: Why a failed stage failed, when the vault published a
            reason (Creek contract 0.26+). A *final* reason (a refused key) is
            landed rather than re-admitted, because retrying cannot change the
            answer; a transient one (``busy``, 0.29) joins the bounded retry
            like an unnamed failure (:func:`poll_needs_reconciliation`,
            :func:`~domain.vault_job_failure.failure_code_is_final`,
            :data:`~domain.vault_job_failure.TRANSIENT_JOB_FAILURE_CODES`).
    """

    seen: int = 0
    touched: int = 0
    lost: int = 0
    failure_code: VaultJobFailureCode | None = None
    praxis_marked: int | None = None

    @property
    def stored_failure_code(self) -> str | None:
        """The reason in the row's persisted vocabulary: its wire value, or ``NULL``."""
        return None if self.failure_code is None else self.failure_code.value


#: What a pass no model ran reached: nothing, and the closed reason for it.
NO_MODEL_RAN: Final = StageCounts(failure_code=VaultJobFailureCode.INFERENCE_UNAVAILABLE)

#: What a refused rung reached when the refusal names no reason.
_NOTHING_REACHED: Final = StageCounts()

#: The operator's log event for a classification answer no model gave.
CLASSIFIER_REFUSED_EVENT: Final = "creek vault classification was not answered by a model"


def classifier_refused(exc: BaseException) -> bool:
    """Whether a refusal is the vault answering with a classifier that is not the model."""
    return isinstance(exc, CreekVaultClassifierRefusedError)


def refusal_counts(exc: BaseException) -> StageCounts:
    """What a definitively refused rung records: nothing, plus the reason when there is one.

    A classification answered by anything but the model (#3817) is the vault
    having no model to run the pass on, whatever its contract calls that
    today, so it is recorded with the same closed reason Creek-Vault#2152
    publishes for it. So is a linker that answered it has no model to link
    with (#3813). Every other refusal stays uncoded.
    """
    no_model = classifier_refused(exc) or isinstance(exc, CreekVaultLinkerModelUnavailableError)
    return NO_MODEL_RAN if no_model else _NOTHING_REACHED


def note_link_loss(stage: VaultLinkStage, result: VaultLinkPass) -> None:
    """Log real partial data loss, in enum values and integers alone.

    Fragments dropped to noise carry no link at all, and Creek publishes the
    count rather than folding it away precisely so a caller cannot read a lossy
    pass as a clean one. The record is content-free by construction: a stage
    name from a closed set of our own, and two numbers.
    """
    if result.oversized_discarded:
        _LOGGER.warning(
            "creek vault link stage dropped fragments to noise",
            extra={
                "stage": stage.value,
                "fragments_lost": result.oversized_discarded,
                "fragments_seen": result.fragment_count,
            },
        )


def counts_from_result(
    result: VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob,
) -> tuple[VaultPipelineOutcome, StageCounts]:
    """Read either published counts-only result, or a failed job, into the persisted vocabulary.

    A job only reaches here once polling has stopped on it, which means it
    failed: it reached nothing, and keeps whatever reason it published.
    """
    if isinstance(result, VaultPipelineJob):
        return VaultPipelineOutcome.FAILED, failed_job_counts(result)
    if isinstance(result, VaultClassificationPass):
        return classification_outcome(result), StageCounts(
            seen=result.total,
            touched=result.classified,
            praxis_marked=model_praxis_count(result),
        )
    if isinstance(result, VaultVoicePass):
        # Profiles written, samples written, stale samples removed (#3816):
        # the row's three counts, read through the voice pass's own vocabulary.
        return VaultPipelineOutcome.COMPLETED, StageCounts(
            seen=result.profiles,
            touched=result.samples_written,
            lost=result.samples_removed,
        )
    note_link_loss(result.stage, result)
    return VaultPipelineOutcome.COMPLETED, StageCounts(
        seen=result.fragment_count,
        touched=result.link_count,
        lost=result.oversized_discarded,
    )


def persisted_counts(run: VaultPipelineRun) -> tuple[VaultPipelineOutcome, StageCounts]:
    """Reuse a terminal answer another admitted worker has already published."""
    return VaultPipelineOutcome(run.outcome), StageCounts(
        seen=run.fragments_seen,
        touched=run.fragments_touched,
        lost=run.fragments_lost,
        failure_code=stored_failure_code(run.failure_code),
        praxis_marked=run.praxis_marked,
    )


def stored_failure_code(raw: str | None) -> VaultJobFailureCode | None:
    """Read a persisted reason back, treating anything unrecognised as none."""
    known = {code.value: code for code in VaultJobFailureCode}
    return None if raw is None else known.get(raw)


def failed_job_counts(job: VaultPipelineJob) -> StageCounts:
    """What a failed job reached: nothing, plus the reason it published, if any."""
    return StageCounts(failure_code=job.failure_code)


def poll_needs_reconciliation(
    run: VaultPipelineRun,
    outcome: VaultPipelineOutcome,
    counts: StageCounts | None = None,
) -> bool:
    """A failed status can retry; an admission refusal or a final reason is not.

    A final reason the vault published (``counts.failure_code``) says the
    writer, not time, has to change something -- a refused key is refused
    again -- so such a failure is landed now instead of being handed to the
    bounded retry. A transient reason (``busy``: another writer held the
    vault's lock) is retried exactly as an unnamed failure is.
    """
    final = counts is not None and failure_code_is_final(counts.failure_code)
    return (
        outcome is VaultPipelineOutcome.FAILED
        and run.outcome == VaultPipelineOutcome.ATTEMPTED.value
        and not final
    )


def lands_polled_job(
    polled: VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob,
    *,
    attempts_spent: bool,
    ambiguous: bool,
) -> bool:
    """Whether a continuation lands a terminal poll now rather than handing it to the retry.

    Counts land, and so does a failure naming a final reason. A failure naming a
    *transient* reason (``busy``) is retried -- unless it arrived on the last
    allowed admission of a run whose every admission answered, the one point
    where the reason is still known and worth recording. An ambiguous run is
    never landed this way: an earlier admission went unanswered and may have
    landed labels, so the spent retry closes it ``ambiguous`` and uncoded.
    """
    if not isinstance(polled, VaultPipelineJob) or failure_code_is_final(polled.failure_code):
        return True
    return polled.failure_code is not None and attempts_spent and not ambiguous


def job_from_run(run: VaultPipelineRun, stage: VaultPipelineStage) -> VaultPipelineJob | None:
    """Rebuild a validated opaque handle from one persisted in-flight row."""
    if run.job_id is None:
        return None
    try:
        job_id = UUID(run.job_id)
    except ValueError:
        return None
    return VaultPipelineJob(
        job_id=job_id,
        stage=stage,
        state=VaultPipelineJobState.QUEUED,
    )


def pending_admission_event(run: VaultPipelineRun, stage: VaultPipelineStage) -> str:
    """An accepted durable handle is distinct from an unanswered admission."""
    if job_from_run(run, stage) is not None:
        return "creek vault pipeline job admitted; polling deferred"
    return "creek vault pipeline admission unconfirmed"


def failed_job(job: VaultPipelineJob, refusal: BaseException | None = None) -> VaultPipelineJob:
    """Return the content-free terminal handle used for definitive status faults.

    ``refusal`` is the fault that ended the poll; the handle carries its closed
    reason when it names one (:func:`refusal_counts`), so a job answered by a
    keyword sort lands final instead of being re-admitted.
    """
    return VaultPipelineJob(
        job_id=job.job_id,
        stage=job.stage,
        state=VaultPipelineJobState.FAILED,
        failure_code=None if refusal is None else refusal_counts(refusal).failure_code,
    )


def pending_job(
    result: VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob,
) -> VaultPipelineJob | None:
    """Return the next pending handle, or ``None`` for a terminal answer."""
    if isinstance(result, VaultPipelineJob) and (result.state is not VaultPipelineJobState.FAILED):
        return result
    return None


def classification_allows_progress(
    stage: VaultPipelineStage,
    outcome: VaultPipelineOutcome,
) -> bool:
    """Whether this outcome leaves classification's downstream labels usable."""
    return stage is not VaultPipelineStage.CLASSIFY or outcome in {
        VaultPipelineOutcome.COMPLETED,
        VaultPipelineOutcome.INCOMPLETE,
    }
