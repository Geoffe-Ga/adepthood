"""Driving a connected vault's corpus from inert to ontologized.

Adepthood hands a vault two kinds of writing — journal entries as they are
saved, documents as they are imported — and a vault files both as fragments.
Filing is not ontologizing. A fragment nobody classified carries no APTITUDE
frequency, no Archetypal Wavelength phase and no links, so the vault-backed
reflection, the wheel read and the invitation engine all run over a corpus that
looks empty while being full. Creek's remedy is a pair of batch routes; this
module is the thing that calls them, and the decisions about *when* are the
whole content of the file.

**The ladder.** Semantic classification first, then durable embedding
preparation, eddies and threads. The order is not stylistic. Classification
writes the labels the thread stage reads; the explicit embedding job keeps the
two cluster passes from discovering a cold vector cache inside a synchronous
request.

**A model, or nothing (#3817).** Every rung is a judgment a model makes. A
classification answered by a keyword sort is recorded ``failed`` with the closed
reason ``inference_unavailable`` and never as progress, and Creek's ``temporal``
linker -- a hand-weighted score that wrote nothing -- is not a rung at all.

**Why a rung is skipped is a stamp, not a flag.** Every stage carries its own
minimum interval and its own row in ``vaultpipelinerun``, and a stage runs only
when its last attempt is older than that interval. Per stage rather than per
run, because the cheap half and the expensive half want intervals two orders of
magnitude apart, and a single whole-run debounce makes them interfere: a user
who journals every ten minutes would keep resetting one window and never reach
the stages that only a document import asks for.

That same per-stage stamp is what keeps a failing rung from starving the ones
below it. One logical row follows the stage through bounded retries, and a
terminal or explicitly ambiguous outcome closes its window before independent
successor stages continue.

**Long work has a durable handle.** Contract 0.14 answers LLM classification and
embedding preparation with a consumer-bound job id. The id is committed before
anything reads it, and no process holds a pass in memory (#3994): every row
still going carries a ``next_check_at``, and the vault pass tick
(:mod:`services.vault_pass_tick`), in whichever worker reaches it first,
advances it one bounded step at a time (#3879). Each step takes an atomic
run/account lease first and releases it when the step ends, so exactly one
worker reads or submits a row at a time and none holds it between steps. A
timeout is therefore ambiguity, never proof that Creek failed. Admissions are
retried at most three times, each after its back-off has passed as a row due
later; exhausting them records ``ambiguous`` rather than inventing a failure.

**What a request costs.** The request that asks for a pass takes its first
step and returns (:mod:`services.vault_pass_start`): it submits the first rung,
or records that it waits behind a pass already going, and leaves the row due.
It never waits on a vault job.

This module keeps the decisions -- which rungs a pass may climb, how one
admission is made and committed, how an answer lands -- and the steps that
take them are the tick's.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import AbstractAsyncContextManager, asynccontextmanager, nullcontext, suppress
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Final

from sqlalchemy import func, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultAuthError,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultPipelineClient,
    CreekVaultUnavailableError,
    VaultClassificationPass,
    VaultJobFailureCode,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
    VaultSendSuspendedError,
    VaultVoicePass,
)
from domain.dates import ensure_aware
from domain.vault_model_only import (
    CreekVaultLinkerModelUnavailableError,
    linker_found_no_model,
)
from domain.vault_pass_waits import CLAIM_STALE_AFTER, UNOWNED_GRACE, attempts_spent
from domain.vault_voice_profiles import CreekVaultVoiceProfiles
from models.vault_pipeline_follow_up import VaultPipelineFollowUp
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline_lease as pipeline_lease
from services.account_egress_barrier import account_is_live, hold_account
from services.creek_vault_pipeline_join import NOTHING_REACHED as _NOTHING_REACHED
from services.creek_vault_pipeline_join import StageContext as _StageContext
from services.creek_vault_pipeline_join import active_classification as _active_classification
from services.creek_vault_pipeline_join import consume_follow_up as _consume_follow_up
from services.creek_vault_pipeline_join import (
    intent_for_queued_stage as _intent_for_queued_stage,
)
from services.creek_vault_pipeline_join import (
    join_active_classification as _join_active_classification,
)
from services.creek_vault_pipeline_join import (
    lock_classification_scheduler as _lock_classification_scheduler,
)
from services.creek_vault_pipeline_join import pending_follow_up as _pending_follow_up
from services.creek_vault_pipeline_join import pipeline_pass_in_flight
from services.creek_vault_pipeline_join import record as _record
from services.creek_vault_pipeline_lease import ensure_owned_run as _ensure_owned_run
from services.creek_vault_pipeline_lease import refresh_owned_run as _refresh_owned_run
from services.creek_vault_pipeline_lease import (
    verify_continuation_lease as _verify_continuation_lease,
)
from services.creek_vault_pipeline_results import (
    CLASSIFIER_REFUSED_EVENT as _CLASSIFIER_REFUSED_EVENT,
)
from services.creek_vault_pipeline_results import StageCounts as _StageCounts
from services.creek_vault_pipeline_results import classifier_refused as _classifier_refused
from services.creek_vault_pipeline_results import counts_from_result as _counts_from_result
from services.creek_vault_pipeline_results import failed_job as _failed_job
from services.creek_vault_pipeline_results import job_from_run as _job_from_run
from services.creek_vault_pipeline_results import lands_polled_job as _lands_polled_job
from services.creek_vault_pipeline_results import (
    pending_admission_event as _pending_admission_event,
)
from services.creek_vault_pipeline_results import persisted_counts as _persisted_counts
from services.creek_vault_pipeline_results import (
    poll_needs_reconciliation as _poll_needs_reconciliation,
)
from services.creek_vault_pipeline_results import refusal_counts as _refusal_counts
from services.creek_vault_pipeline_retry_state import OutlivedDeadline as _OutlivedDeadline
from services.creek_vault_pipeline_retry_state import Reconciliation as _Reconciliation
from services.creek_vault_pipeline_retry_state import RefusedBusy as _RefusedBusy
from services.creek_vault_pipeline_retry_state import RunResult as _RunResult
from services.creek_vault_pipeline_retry_state import admits_job as _admits_job
from services.creek_vault_pipeline_retry_state import after_failed_poll as _after_failed_poll
from services.creek_vault_pipeline_retry_state import answered_busy as _answered_busy
from services.creek_vault_pipeline_retry_state import outlived as _outlived
from services.creek_vault_pipeline_retry_state import (
    unanswered_or_busy as _unanswered_or_busy,
)
from services.creek_vault_pipeline_scope import (
    LADDER,
    WINDOW_FREE_TRIGGERS,
    VaultPipelineTrigger,
    stages_to_run,
)
from services.creek_vault_pipeline_scope import STAGES_BY_TRIGGER as _STAGES_BY_TRIGGER
from services.creek_vault_pipeline_scope import strongest_trigger as _strongest_trigger
from services.creek_vault_relay import noting_key_sends
from services.vault_classification_key import (
    classification_submit_key,
    forget_if_rejected,
    relaying,
)

#: Re-exported: the ladder and its occasions moved to
#: :mod:`services.creek_vault_pipeline_scope` (#3773), and every caller that
#: drives a pass names them from here.
__all__ = ["LADDER", "VaultPipelineTrigger", "pipeline_pass_in_flight"]

_LOGGER = logging.getLogger(__name__)

#: Said in one place, because a tick's step can reach the same verdict at two
#: points: before it reconciles anything, and before each dial it would make.
_STOOD_DOWN_FOR_A_GONE_ACCOUNT: Final[str] = (
    "creek vault pipeline stood down: the account no longer exists"
)


class _AccountErasedMidClimbError(Exception):
    """The account vanished between two dials of a tick's step for it.

    Raised by the ordering below and caught once, where the tick takes the
    step. An exception rather than a return code because the dial sites it is
    raised from are six frames below the only function that can decide to stop,
    and every frame between them is shared with the request path.
    """


#: How a tick's step orders each of its own dials against the erasure of the
#: account it is stepping for. ``None`` -- the value on every request path --
#: means the caller already holds that account's barrier for its whole region and
#: must not take it again, because neither half of it is reentrant.
#:
#: A context variable rather than a parameter threaded through
#: :func:`_start_queued_run`, :func:`_resubmit_once`, :func:`_poll_job_once` and
#: the frames below them: every one of those is shared with the request path,
#: so a parameter would have to be spelled, and defaulted, in all of them to say
#: one thing about the outermost caller.
_DETACHED_DIAL: ContextVar[Callable[[], AbstractAsyncContextManager[None]] | None] = ContextVar(
    "creek_vault_pipeline_detached_dial",
    default=None,
)


async def _settle_despite_cancellation(read: Awaitable[bool]) -> bool:
    """Let one database round trip finish even when the caller's clock expires.

    Cancelling a read mid-flight does not abort it cleanly: when the
    ``CancelledError`` lands between SQLAlchemy's aiosqlite ``execute`` and its
    ``fetchall``, the statement is left stepped and never finalized on the
    pooled connection. That is a SQLite SHARED lock the pool's
    reset-on-return rollback does not release, and every later commit on the
    file then waits out its whole busy timeout and fails ``database is locked``
    (#3216). Shielded, the read runs to its own end -- it is one bounded query --
    and the cancellation is re-raised only once it has, so the caller's clock
    still expires exactly as it would have.
    """
    task = asyncio.ensure_future(read)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait([task])
        raise


@asynccontextmanager
async def _order_one_detached_dial(
    factory: async_sessionmaker[AsyncSession], user_id: int
) -> AsyncIterator[None]:
    """Hold this account's egress barrier across exactly one outbound dial.

    On a session of its own, never the step's. A step runs under the tick's
    step budget, and that clock can expire in the middle of anything inside it:
    a cancellation landing on the liveness read would otherwise leave the
    step's own session mid-transaction. The read commits before the dial, so
    the extra session holds no pooled connection across it.

    Per dial, never across the step. A step may spend up to
    :data:`_BACKGROUND_STAGE_BUDGET_SECONDS` on one synchronous linker, and a
    tick holding this account's barrier for that long would make the account's
    *own* next journal write -- and its own deletion -- wait out a rung nobody
    asked it about. Per dial is all the ordering needs: an erasure either wins
    the barrier before a dial, and the liveness read below stands the step down
    before it transmits, or after one, and that dial preceded the receipt.

    The liveness read runs under :func:`_settle_despite_cancellation`, because
    every dial this orders sits inside the step's clock, which may expire while
    the read is still in flight.
    """
    async with factory() as gate_session, hold_account(gate_session, user_id):
        if not await _settle_despite_cancellation(account_is_live(gate_session, user_id)):
            raise _AccountErasedMidClimbError
        await _settle_despite_cancellation(_verify_continuation_lease(gate_session))
        yield


def _ordered_dial() -> AbstractAsyncContextManager[None]:
    """Order this dial when a tick's step asked for it, and otherwise not."""
    ordering = _DETACHED_DIAL.get()
    return nullcontext() if ordering is None else ordering()


#: The outcomes that mean a classification pass actually put labels in the
#: vault. ``ATTEMPTED`` is absent deliberately -- it records a call that was
#: made, not one that answered -- and so is ``FAILED``.
_LABELS_LANDED: tuple[str, ...] = (
    VaultPipelineOutcome.COMPLETED.value,
    VaultPipelineOutcome.INCOMPLETE.value,
)

#: How each rung of the ladder is spelled on Creek's linker route. A table rather
#: than a branch: classification has no entry, so "classification is not a link
#: stage" is a fact about this mapping rather than a condition somebody could
#: invert, and a stage added to either vocabulary without the other notices here.
LINK_STAGE_BY_PIPELINE_STAGE: Mapping[VaultPipelineStage, VaultLinkStage] = {
    VaultPipelineStage.EMBEDDINGS: VaultLinkStage.EMBEDDINGS,
    VaultPipelineStage.EDDIES: VaultLinkStage.EDDIES,
    VaultPipelineStage.THREADS: VaultLinkStage.THREADS,
}


# A job admission waits only for submission and the durable handle commit;
# reading the job belongs to the tick. As with every job admission, the
# adapter's own deadline still bounds the submit.
_ADMISSION_ONLY_BUDGET_SECONDS: Final = 0.0


#: How long an unclaimed row is presumed to be a live request's (#3864); the
#: recovery loop waits it out. Re-exported from :mod:`domain.vault_pass_waits`,
#: which decides every wait a pass makes (#3996).
VAULT_PIPELINE_UNOWNED_GRACE: Final = UNOWNED_GRACE

# The clock one synchronous linker submit runs under inside a step. Not a wait
# between steps -- those are all in :mod:`domain.vault_pass_waits` -- but the
# bound on one dial that answers inside its request.
_BACKGROUND_STAGE_BUDGET_SECONDS = 60.0

VaultClientResolver = Callable[[AsyncSession, int], Awaitable[CreekVaultPipelineClient]]


def _stamps_by_stage(rows: list[VaultPipelineRun]) -> dict[str, datetime]:
    """The instant each stage was last attempted, keyed by stage."""
    return {row.stage: ensure_aware(row.ran_at) for row in rows}


async def _latest_attempt_per_stage(session: AsyncSession, user_id: int) -> list[VaultPipelineRun]:
    """The newest attempt at each stage: at most one row per rung.

    A grouped ``max(id)`` rather than "the newest N rows overall", and the
    difference is the difference between a debounce that holds and one that
    quietly stops holding. A row-count window looks equivalent and is not: the
    cheap stages run every fifteen minutes on an active account, so within an
    hour they fill any small window entirely and push the clustering stages'
    rows off the end -- and a stage whose last attempt has fallen out of the
    read is indistinguishable from one that never ran, so its six-hour interval
    reopens early on an account that merely journals often.

    Asking the database for the maximum per group has no such horizon and needs
    no bound chosen against an assumed write rate. It answers at most one row
    per rung, whatever the account's history, and the composite index over
    ``(user_id, stage, id)`` is the one it walks.

    A ``deferred`` row is not an attempt -- nothing was sent -- so it is not
    read here, and a held-back rung stays due.
    """
    newest = (
        select(func.max(col(VaultPipelineRun.id)))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.outcome) != VaultPipelineOutcome.DEFERRED.value)
        .group_by(col(VaultPipelineRun.stage))
    )
    result = await session.execute(
        select(VaultPipelineRun).where(col(VaultPipelineRun.id).in_(newest))
    )
    return list(result.scalars().all())


async def _classification_has_landed(session: AsyncSession, user_id: int) -> bool:
    """Whether any classification pass has ever put labels in this vault.

    Its own query rather than a read of the rows above, because the two ask
    different questions across different spans of history. "Is this stage due?"
    is about the *latest* attempt; "may the clustering stages run at all?" is
    about whether one ever succeeded -- and an account whose most recent
    classification failed may still be carrying the labels a pass wrote last
    week. Reading the second off the first would stand those accounts down for
    good.

    ``INCOMPLETE`` counts, and should: a pass that skipped some fragments still
    labelled the rest, and the labels it wrote are not provisional. ``ATTEMPTED``
    does not: it is a call whose answer never arrived, so whether it wrote a
    single label is precisely what nobody knows.
    """
    result = await session.execute(
        select(col(VaultPipelineRun.id))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value)
        .where(col(VaultPipelineRun.outcome).in_(_LABELS_LANDED))
        .limit(1)
    )
    return result.first() is not None


#: Why a voice rung reached an adapter that cannot run it: a static message, no content.
_VOICE_UNOFFERED_MESSAGE: Final = "creek vault does not offer the voice pass"

#: What a retry-exhausted run reached when its last answer said ``busy``.
_BUSY_THROUGHOUT = _StageCounts(failure_code=VaultJobFailureCode.BUSY)


async def _perform(
    client: CreekVaultPipelineClient, stage: VaultPipelineStage
) -> tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob:
    """Run one rung against the vault and read its answer into the row vocabulary.

    The caller holds the account ordering through both this send and durable
    publication of its answer. Keeping this helper bare avoids taking the
    non-reentrant account barrier twice during a guarded retry.
    """
    if stage is VaultPipelineStage.CLASSIFY:
        classification_result = await client.classify_corpus()
        return (
            classification_result
            if isinstance(classification_result, VaultPipelineJob)
            else _counts_from_result(classification_result)
        )
    if stage is VaultPipelineStage.VOICE:
        return await _perform_voice(client)
    wire_stage = LINK_STAGE_BY_PIPELINE_STAGE[stage]
    link_result = await client.link_corpus(wire_stage)
    return (
        link_result
        if isinstance(link_result, VaultPipelineJob)
        else _counts_from_result(link_result)
    )


async def _perform_voice(client: CreekVaultPipelineClient) -> VaultPipelineJob:
    """Ask for the voice pass from an adapter that can say its vault offers it (#3816).

    A voice rung is only ever queued for such an adapter, so one that cannot is
    refused as a capability the vault never offered -- a definitive refusal,
    recorded once -- rather than sent anything.
    """
    if not isinstance(client, CreekVaultVoiceProfiles):
        raise CreekCapabilityUnsupportedError(_VOICE_UNOFFERED_MESSAGE)
    return await client.voice_corpus()


def _finish_run(
    session: AsyncSession,
    run: VaultPipelineRun,
    outcome: VaultPipelineOutcome,
    counts: _StageCounts,
) -> None:
    """Stage terminal fields without overwriting a joined-write marker.

    SQLAlchemy flushes only these dirty attributes. That column-scoped update is
    what lets the join transaction change ``follow_up_trigger`` while a worker
    that admitted the job earlier lands its terminal counts; neither writer
    replaces the other's fields.
    """
    run.outcome = outcome.value
    run.fragments_seen = counts.seen
    run.fragments_touched = counts.touched
    run.fragments_lost = counts.lost
    run.failure_code = counts.stored_failure_code
    run.praxis_marked = counts.praxis_marked
    session.add(run)


async def _classification_completion_target(
    session: AsyncSession,
    run: VaultPipelineRun,
    *,
    admitted: bool = False,
) -> tuple[VaultPipelineRun, VaultPipelineFollowUp | None] | None:
    """Lock and refresh one classification row plus its independent intent."""
    await _lock_classification_scheduler(session, run.user_id)
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == run.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    locked = result.scalars().one()
    if not admitted:
        _ensure_owned_run(locked)
    if locked.outcome != VaultPipelineOutcome.ATTEMPTED.value:
        await session.commit()
        return None
    pending = await _pending_follow_up(session, locked.user_id, for_update=True)
    return locked, pending


async def _completion_target(
    session: AsyncSession,
    run: VaultPipelineRun,
    *,
    admitted: bool = False,
) -> tuple[VaultPipelineRun, VaultPipelineFollowUp | None] | None:
    """Return the row and marker a terminal result is allowed to mutate."""
    if run.stage == VaultPipelineStage.CLASSIFY.value:
        return await _classification_completion_target(session, run, admitted=admitted)
    await session.refresh(run, with_for_update=True)
    if not admitted:
        _ensure_owned_run(run)
    return run, None


def _follow_up_scope(
    run: VaultPipelineRun,
    pending: VaultPipelineFollowUp | None,
) -> VaultPipelineTrigger | None:
    """Resolve the strongest scope only when a later snapshot is required."""
    if run.follow_up_trigger is None and pending is None:
        return None
    return _strongest_trigger(
        run.trigger,
        run.follow_up_trigger,
        None if pending is None else pending.trigger,
    )


async def _queue_follow_up(
    session: AsyncSession,
    run: VaultPipelineRun,
    pending: VaultPipelineFollowUp | None,
) -> None:
    """Move a run/intent marker onto one unadmitted successor, due for the tick now."""
    scope = _follow_up_scope(run, pending)
    if scope is None:
        return
    successor = _record(
        session,
        _StageContext(
            user_id=run.user_id,
            stage=VaultPipelineStage.CLASSIFY,
            trigger=scope,
            resume_claim_id=run.resume_claim_id,
        ),
        VaultPipelineOutcome.QUEUED,
    )
    successor.next_check_at = datetime.now(UTC)
    await _consume_follow_up(session, run.user_id)


async def _commit_finished_run(
    session: AsyncSession,
    run: VaultPipelineRun,
    outcome: VaultPipelineOutcome,
    counts: _StageCounts,
    *,
    admitted: bool = False,
) -> None:
    """Land a terminal result and atomically queue any joined-write follow-up.

    Classification reloads its row under a write lock because the network wait
    deliberately held no database transaction.  A write may have attached a
    content-free follow-up scope during that wait; refreshing under the lock is
    what keeps the worker's older ORM snapshot from erasing or overlooking it.

    The current row becomes terminal before the successor is inserted so the
    partial unique index always sees at most one active classification.  Both
    changes share one commit: a killed process therefore leaves either the old
    recoverable attempt or the new recoverable queued row, never a silent gap.
    """
    target = await _completion_target(session, run, admitted=admitted)
    if target is None:
        # Keep this helper's return contract clean on every path, including
        # a classification another worker already terminalized.
        await session.commit()
        return
    locked, pending = target
    _finish_run(session, locked, outcome, counts)
    await forget_if_rejected(session, locked.user_id, counts.failure_code)
    await session.flush()
    await _queue_follow_up(session, locked, pending)
    await session.commit()


async def _submit(
    client: CreekVaultPipelineClient,
    stage: VaultPipelineStage,
    budget: float,
) -> tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob:
    """Make one stage's submit, under the stage clock unless it admits a job.

    A synchronous linker the vault answers ``unavailable`` has no model to link
    with: that is raised as the definitive refusal it is (#3813), so it is
    recorded once rather than retried into ``ambiguous``.
    """
    if _admits_job(client, stage):
        return await _perform(client, stage)
    try:
        async with asyncio.timeout(budget):
            return await _perform(client, stage)
    except CreekVaultUnavailableError as exc:
        if linker_found_no_model(exc):
            raise CreekVaultLinkerModelUnavailableError from None
        raise


@dataclass(frozen=True)
class _Admission:
    """The non-secret stage clock and uncertainty at one send boundary."""

    stage: VaultPipelineStage
    budget: float
    ambiguous: bool = False


def _refused_admission_outcome(admission: _Admission, exc: Exception) -> VaultPipelineOutcome:
    """A suspension refuses this send but cannot settle an earlier lost answer."""
    return (
        VaultPipelineOutcome.AMBIGUOUS
        if admission.ambiguous and isinstance(exc, VaultSendSuspendedError)
        else VaultPipelineOutcome.FAILED
    )


async def _submit_noting_key(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    admission: _Admission,
) -> tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob:
    """Submit with the account's key where the stage spends one, and note if it went (#4156).

    The note lands with whatever the caller commits for an answer. A submit that
    raised may be committed nowhere else -- an unanswered one leaves the row as
    it was -- so its note is committed here.
    """
    stored = await classification_submit_key(session, client, run.user_id, admission.stage)
    with relaying(stored), noting_key_sends() as sends:
        try:
            result = await _submit(client, admission.stage, admission.budget)
        except (CreekVaultError, TimeoutError):
            run.keyed = sends.sent
            await session.commit()
            raise
    run.keyed = sends.sent
    return result


async def _submit_and_record(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    admission: _Admission,
) -> tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob:
    """Submit under the caller's account fence and publish before releasing it."""
    try:
        if not client.supports(CreekCapability.PIPELINE):
            await client.handshake()
        result = await _submit_noting_key(session, client, run, admission)
    except _DEFINITIVE_REFUSALS as exc:
        _log_refusal(exc, admission.stage)
        outcome = _refused_admission_outcome(admission, exc)
        counts = _refusal_counts(exc)
        await _commit_finished_run(session, run, outcome, counts, admitted=True)
        return outcome, counts
    if isinstance(result, VaultPipelineJob):
        run.job_id = str(result.job_id)
        session.add(run)
        await session.commit()
    else:
        # An accepted synchronous answer is durable even if a stale-lease
        # takeover happened during the send. The new owner waits for this
        # account fence, then observes it; this sender may not climb afterward.
        await _commit_finished_run(session, run, *result, admitted=True)
    return result


async def _admit_or_reuse(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    budget: float,
) -> tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob:
    """Inspect committed truth, then publish one admission under the account fence."""
    async with _ordered_dial():
        # A detached worker may have waited behind the keyed request that now
        # owns this same row. Inspect committed truth before deciding to send.
        await _refresh_owned_run(session, run)
        if run.outcome != VaultPipelineOutcome.ATTEMPTED.value:
            terminal = _persisted_counts(run)
            await session.commit()
            return terminal
        job = _job_from_run(run, stage)
        if job is None and run.attempt_count > 1:
            # A recovery worker has already moved beyond this initial owner.
            # It owns the bounded retries; this stale submit must not add one.
            await session.commit()
            raise TimeoutError
        await session.commit()
        return job or await _submit_and_record(session, client, run, _Admission(stage, budget))


#: Failures that are a definitive answer, recorded FAILED on the first attempt
#: rather than retried. :class:`VaultSendSuspendedError` is listed first because
#: it subclasses the transient :class:`CreekVaultUnavailableError`: the operator's
#: vault-send switch refused it before the request was built (#3075), so it
#: provably never left the process and "ambiguous" would be false. A linker with
#: no model to link with (#3813) is the vault's own answer that no retry helps.
_DEFINITIVE_REFUSALS: tuple[type[Exception], ...] = (
    VaultSendSuspendedError,
    CreekVaultLinkerModelUnavailableError,
    CreekCapabilityUnsupportedError,
    CreekVaultAuthError,
    CreekVaultContractError,
    CreekVaultPayloadError,
)


def _refusal_event(exc: Exception) -> str:
    """The log event for a definitive refusal, naming an operator suspension apart."""
    if isinstance(exc, VaultSendSuspendedError):
        return "creek vault pipeline stage suspended by operator"
    return "creek vault pipeline stage was refused"


def _log_refusal(exc: Exception, stage: VaultPipelineStage) -> None:
    """Log one definitive refusal, in a stage name alone.

    A classification no model answered is a warning for the operator (#3817):
    the vault has no model to run on, and nothing was recorded as progress.
    """
    if _classifier_refused(exc):
        _LOGGER.warning(_CLASSIFIER_REFUSED_EVENT, extra={"stage": stage.value})
        return
    _LOGGER.info(_refusal_event(exc), extra={"stage": stage.value})


async def _attempt_committed_run(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    budget: float,
) -> _RunResult:
    """Make the wire attempt represented by an already committed active row.

    A job the vault admitted leaves the row ``attempted`` with its handle
    committed: nothing here waits on it. The vault pass tick reads it on its
    own cadence (#3879, #3994).
    """
    if run.id is None:
        raise RuntimeError("persisted vault pipeline run has no id")
    try:
        answered = await _admit_or_reuse(session, client, run, stage, budget)
    except _DEFINITIVE_REFUSALS as exc:
        _log_refusal(exc, stage)
        await _commit_finished_run(
            session,
            run,
            VaultPipelineOutcome.FAILED,
            _refusal_counts(exc),
        )
        return _RunResult(run_id=run.id, outcome=VaultPipelineOutcome.FAILED)
    except (CreekVaultError, TimeoutError) as exc:
        _LOGGER.info(
            _pending_admission_event(run, stage),
            extra={"stage": stage.value},
        )
        job = _admits_job(client, stage)
        return _RunResult(
            run_id=run.id,
            outcome=VaultPipelineOutcome.ATTEMPTED,
            busy=_answered_busy(exc, job=job),
            timed_out=_outlived(exc, job=job),
        )
    return await _settle_admission(session, run, stage, answered)


async def _settle_admission(
    session: AsyncSession,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    answered: tuple[VaultPipelineOutcome, _StageCounts] | VaultPipelineJob,
) -> _RunResult:
    """Record what an admission answered: a job left ``attempted``, or an inline result.

    An inline result the row cannot yet trust stays ``attempted`` for the tick
    to reconcile; any other is committed as the row's finished outcome.
    """
    if run.id is None:
        raise RuntimeError("persisted vault pipeline run has no id")
    if isinstance(answered, VaultPipelineJob):
        _LOGGER.info(_pending_admission_event(run, stage), extra={"stage": stage.value})
        return _RunResult(run_id=run.id, outcome=VaultPipelineOutcome.ATTEMPTED)
    outcome, counts = answered
    if _poll_needs_reconciliation(run, outcome, counts):
        return _RunResult(run_id=run.id, outcome=VaultPipelineOutcome.ATTEMPTED)
    await _commit_finished_run(session, run, outcome, counts)
    return _RunResult(run_id=run.id, outcome=outcome)


async def _consume_pending_for_claim(
    session: AsyncSession,
    run: VaultPipelineRun | None,
    pending: VaultPipelineFollowUp | None,
) -> None:
    """Clear an intent only when this worker actually admitted its queue."""
    if run is not None and pending is not None:
        await _consume_follow_up(session, run.user_id)


async def _start_queued_run(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    *,
    budget: float | None = None,
) -> _RunResult | None:
    """Atomically own one queued promise before opening its first socket.

    Two steps -- a request's and a tick's, say -- can briefly hold ORM
    snapshots of the same queued row. The compare-and-swap makes exactly one
    of them the admitting worker; the loser returns without touching Creek.
    ``budget=None`` keeps a synchronous rung's ordinary stage clock; a job
    admission passes the admission-only budget, so only its handle is waited
    for.
    """
    if run.id is None:
        raise RuntimeError("persisted vault pipeline run has no id")
    await _lock_classification_scheduler(session, run.user_id)
    pending = await _intent_for_queued_stage(session, run.user_id, stage, run.trigger)
    trigger = _strongest_trigger(
        run.trigger,
        None if pending is None else pending.trigger,
    )
    result = await session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == run.id)
        .where(col(VaultPipelineRun.outcome) == VaultPipelineOutcome.QUEUED.value)
        .values(
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            attempt_count=1,
            trigger=trigger.value,
        )
        .returning(VaultPipelineRun)
    )
    claimed = result.scalars().one_or_none()
    await _consume_pending_for_claim(session, claimed, pending)
    await session.commit()
    if claimed is None:
        return None
    return await _attempt_committed_run(
        session,
        client,
        claimed,
        stage,
        _BACKGROUND_STAGE_BUDGET_SECONDS if budget is None else budget,
    )


async def _poll_job_once(
    client: CreekVaultPipelineClient,
    job: VaultPipelineJob,
) -> VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob | None:
    """Make one status read; ``None`` means the vault is transiently absent."""
    try:
        async with _ordered_dial():
            return await client.pipeline_job(job)
    except (
        CreekCapabilityUnsupportedError,
        CreekVaultAuthError,
        CreekVaultContractError,
        CreekVaultPayloadError,
    ) as exc:
        if _classifier_refused(exc):
            _LOGGER.warning(_CLASSIFIER_REFUSED_EVENT, extra={"stage": job.stage.value})
        return _failed_job(job, exc)
    except CreekVaultUnavailableError:
        async with _ordered_dial():
            await client.handshake()
        return None


async def _resubmit_once(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    state: _Reconciliation,
) -> _RetryResult:
    """Recheck and publish one admission under the account fence, without waiting first.

    The back-off is the caller's: the vault pass tick has already waited it out
    as the row's ``next_check_at``.
    """
    async with _ordered_dial():
        await _refresh_owned_run(session, run)
        if run.outcome != VaultPipelineOutcome.ATTEMPTED.value:
            outcome = VaultPipelineOutcome(run.outcome)
            await session.commit()
            return outcome
        job = _job_from_run(run, stage)
        if job is not None:
            await session.commit()
            return job
        if attempts_spent(stage, run.attempt_count):
            return await _finish_exhausted_run(session, run, state)
        run.attempt_count += 1
        run.job_id = None
        session.add(run)
        await session.commit()
        try:
            return await _submit_and_record(
                session,
                client,
                run,
                _Admission(stage, _BACKGROUND_STAGE_BUDGET_SECONDS, state.ambiguous),
            )
        except (CreekVaultUnavailableError, TimeoutError) as exc:
            return _unanswered_or_busy(exc, job=_admits_job(client, stage))


async def _land_result(
    session: AsyncSession,
    run: VaultPipelineRun,
    result: VaultClassificationPass
    | VaultLinkPass
    | VaultVoicePass
    | VaultPipelineJob
    | tuple[VaultPipelineOutcome, _StageCounts],
) -> VaultPipelineOutcome:
    """Persist a synchronous or job-produced terminal result and its real counts."""
    outcome, counts = result if isinstance(result, tuple) else _counts_from_result(result)
    await _commit_finished_run(session, run, outcome, counts)
    return outcome


_RetryResult = (
    tuple[VaultPipelineOutcome, _StageCounts]
    | VaultPipelineJob
    | VaultPipelineOutcome
    | _RefusedBusy
    | _OutlivedDeadline
    | None
)


async def _clear_job(session: AsyncSession, run: VaultPipelineRun) -> None:
    """Forget a terminal or lost handle before considering fresh admission."""
    async with _ordered_dial():
        await _refresh_owned_run(session, run)
        run.job_id = None
        session.add(run)
        await session.commit()


async def _finish_exhausted_run(
    session: AsyncSession,
    run: VaultPipelineRun,
    state: _Reconciliation,
) -> VaultPipelineOutcome:
    """Close a retry-exhausted row without inventing certainty, or losing a reason.

    An unanswered attempt anywhere in the run leaves it ``ambiguous`` and
    uncoded. Otherwise it failed, and when the last answer was ``busy`` the
    row says so, so the dashboard can say the Corpus was busy rather than
    nothing at all.
    """
    if state.ambiguous:
        await _commit_finished_run(session, run, VaultPipelineOutcome.AMBIGUOUS, _NOTHING_REACHED)
        return VaultPipelineOutcome.AMBIGUOUS
    counts = _BUSY_THROUGHOUT if state.busy else _NOTHING_REACHED
    await _commit_finished_run(session, run, VaultPipelineOutcome.FAILED, counts)
    return VaultPipelineOutcome.FAILED


async def _settle_polled_job(
    session: AsyncSession,
    run: VaultPipelineRun,
    polled: VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob,
    state: _Reconciliation,
) -> VaultPipelineOutcome | _Reconciliation:
    """Land a job's terminal answer, or retire its handle for the bounded retry."""
    spent = attempts_spent(VaultPipelineStage(run.stage), run.attempt_count)
    if _lands_polled_job(polled, attempts_spent=spent, ambiguous=state.ambiguous):
        return await _land_result(session, run, polled)
    await _clear_job(session, run)
    return _after_failed_poll(polled, state)


def _session_factory_for(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Build background sessions against the same engine as the trigger session."""
    if session.bind is None:
        raise RuntimeError("vault pipeline session is not bound")
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


async def _stands_down(session: AsyncSession, user_id: int) -> bool:
    """Whether this account is gone, read under its own egress barrier.

    Taken and released around the read alone. The answer is only ever acted on
    by widening it -- an account found gone stays gone -- so nothing is lost by
    releasing before the caller acts on a ``False``.
    """
    async with hold_account(session, user_id):
        if await account_is_live(session, user_id):
            return False
    _LOGGER.info(_STOOD_DOWN_FOR_A_GONE_ACCOUNT)
    return True


async def _materialize_orphaned_follow_ups(session: AsyncSession) -> None:
    """Turn crash-surviving intent rows without an active run into queues."""
    result = await session.execute(select(col(VaultPipelineFollowUp.user_id)))
    user_ids = tuple(result.scalars().all())
    await session.commit()
    for user_id in user_ids:
        await _lock_classification_scheduler(session, user_id)
        pending = await _pending_follow_up(session, user_id, for_update=True)
        active = await _active_classification(session, user_id)
        if pending is not None and active is None:
            queued = _record(
                session,
                _StageContext(
                    user_id=user_id,
                    stage=VaultPipelineStage.CLASSIFY,
                    trigger=VaultPipelineTrigger(pending.trigger),
                ),
                VaultPipelineOutcome.QUEUED,
            )
            queued.next_check_at = datetime.now(UTC)
            await _consume_follow_up(session, user_id)
        await session.commit()


def _rungs_after(
    stage: VaultPipelineStage, trigger: VaultPipelineTrigger
) -> tuple[VaultPipelineStage, ...]:
    """The rungs above ``stage`` that ``trigger`` permits, in ladder order."""
    permitted = _STAGES_BY_TRIGGER[trigger]
    return tuple(
        candidate for candidate in LADDER[LADDER.index(stage) + 1 :] if candidate in permitted
    )


async def resume_vault_pipeline_runs(
    factory: async_sessionmaker[AsyncSession],
    *,
    now: datetime | None = None,
    unowned_grace: timedelta = timedelta(0),
) -> None:
    """Hand every persisted in-flight run nobody is driving any more to the vault pass tick.

    Run on the recovery loop's every tick (#3864), so a chain whose task died
    while its process lived is taken back within one interval of its claim
    going stale. Nothing is dialled here and no task is started (#3879): an
    orphaned row is made due now, and the tick -- in whichever worker reaches
    it first -- advances it one step at a time from there. ``unowned_grace`` is
    how long an unclaimed row is left to the request that may still be driving
    it: the loop passes :data:`VAULT_PIPELINE_UNOWNED_GRACE`; ``now`` is the
    scan's clock, injectable so a test can step past a horizon without waiting
    it.
    """
    async with factory() as session:
        await _materialize_orphaned_follow_ups(session)
        # Read after the queues above exist, so a scan without grace takes them.
        window = pipeline_lease.ResumeWindow.at(
            datetime.now(UTC) if now is None else now, CLAIM_STALE_AFTER, unowned_grace
        )
        await pipeline_lease.hand_orphans_to_tick(session, window)


async def _evaluate_pipeline_stages(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> tuple[tuple[VaultPipelineStage, ...], bool]:
    """Evaluate the independent stage clocks and classification prerequisite."""
    stamps = _stamps_by_stage(await _latest_attempt_per_stage(session, user_id))
    landed = await _classification_has_landed(session, user_id)
    return (
        stages_to_run(
            trigger,
            stamps,
            datetime.now(UTC),
            classification_landed=landed,
        ),
        landed,
    )


@dataclass(frozen=True)
class _PipelinePlan:
    """Either the due stages this occasion earned, or one durable queue this caller can start."""

    stages: tuple[VaultPipelineStage, ...] = ()
    queued: VaultPipelineRun | None = None


async def _settle_pipeline_recheck(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
    stages: tuple[VaultPipelineStage, ...],
    *,
    landed: bool,
) -> _PipelinePlan:
    """Finish the race recheck, preserving a newly active shared pass's scope."""
    if stages:
        await session.commit()
        return _PipelinePlan(stages=stages)
    if landed:
        await session.commit()
    else:
        joined = await _join_active_classification(session, user_id, trigger)
        if joined.joined:
            return _PipelinePlan(queued=joined.queued)
        await session.commit()
    return _PipelinePlan()


async def _recheck_first_classification(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
    *,
    classification_landed: bool,
) -> _PipelinePlan:
    """Close the initial-classification race for a deep import trigger."""
    if trigger is not VaultPipelineTrigger.DOCUMENT_IMPORT or classification_landed:
        await session.commit()
        return _PipelinePlan()
    joined = await _join_active_classification(session, user_id, trigger)
    if joined.joined:
        return _PipelinePlan(queued=joined.queued)
    stages, landed = await _evaluate_pipeline_stages(session, user_id, trigger)
    return await _settle_pipeline_recheck(
        session,
        user_id,
        trigger,
        stages,
        landed=landed,
    )


async def _pipeline_stages(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> _PipelinePlan:
    """Join active classification or resolve the stages this write made due."""
    joined = await _join_active_classification(session, user_id, trigger)
    if joined.joined:
        return _PipelinePlan(queued=joined.queued)
    stages, landed = await _evaluate_pipeline_stages(session, user_id, trigger)
    if stages:
        await session.commit()
        return _PipelinePlan(stages=stages)
    return await _recheck_first_classification(
        session,
        user_id,
        trigger,
        classification_landed=landed,
    )


async def _bulk_pipeline_plan(
    session: AsyncSession, user_id: int, trigger: VaultPipelineTrigger
) -> _PipelinePlan:
    """Durably queue one window-free pass, or fold it into the classification going.

    A bulk pass is the whole ladder over a whole upload, which is minutes on a
    cold vault, so it goes straight to the durable queue the tick carries.

    An admitted classification already going cannot see what this upload
    landed, so the join records a ``bulk_import`` follow-up on it and its
    terminalizer queues the pass; a queued one not yet admitted simply takes
    the deeper scope. With nothing active, the queued row is written here,
    under the same scheduler lock, carrying any intent another write left.

    ``trigger`` is one of :data:`WINDOW_FREE_TRIGGERS`: a drained upload's
    ``bulk_import``, the ``on_demand`` pass an owner pressed, or the
    ``on_demand_stage`` classification pressed from its own row, which queues
    the same way, climbs nothing after it, and leaves another write's intent
    standing for that write's own pass (#3874).
    """
    joined = await _join_active_classification(session, user_id, trigger)
    if joined.joined:
        return _PipelinePlan(queued=joined.queued)
    await _lock_classification_scheduler(session, user_id)
    pending = await _intent_for_queued_stage(
        session, user_id, VaultPipelineStage.CLASSIFY, trigger.value
    )
    queued = _record(
        session,
        _StageContext(user_id=user_id, stage=VaultPipelineStage.CLASSIFY, trigger=trigger),
        VaultPipelineOutcome.QUEUED,
    )
    if pending is not None:
        await _consume_follow_up(session, user_id)
    await session.commit()
    return _PipelinePlan(queued=queued)


async def _plan_for(
    session: AsyncSession, user_id: int, trigger: VaultPipelineTrigger
) -> _PipelinePlan:
    """Plan a window-free pass onto the durable queue, and every other occasion as before."""
    if trigger in WINDOW_FREE_TRIGGERS:
        return await _bulk_pipeline_plan(session, user_id, trigger)
    return await _pipeline_stages(session, user_id, trigger)


async def _recover_scheduler_conflict(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> VaultPipelineRun | None:
    """Join the winner after a stale scheduler loses the active-row insert."""
    _LOGGER.warning("creek vault pipeline could not record its pass")
    await session.rollback()
    try:
        joined = await _join_active_classification(session, user_id, trigger)
        if not joined.joined:
            await session.commit()
    except SQLAlchemyError:
        await session.rollback()
        return None
    else:
        return joined.queued
