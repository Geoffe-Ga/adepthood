"""Advance one vault pass row by exactly one bounded step (#3879).

A vault pass used to be one asyncio task per account, alive for as long as the
pass -- hours, on a paced managed vault -- in whichever web worker took the
request, and cancelled by every deploy. This module is the alternative the
vault pass tick (:mod:`services.vault_pass_tick`) drives: given one row it has
claimed, do the one thing that row is waiting for, write down when it next
needs looking at, and return. No step sleeps. A wait is a value written to
``next_check_at``; the next tick, in any worker, carries on from it.

The decision table, by what the row holds:

* **queued** -- submit it. A linker first asks whether it may go: the
  clustering rungs wait on a finished embeddings pass (otherwise they are held
  back, ``deferred``, as before), and every linker waits while the vault reports
  another pass holding its lock -- as a row due again later, up to the
  lock-held ceiling, rather than a coroutine that waits.
* **attempted, with a job** -- read the job once. Still going: check again on
  the keep-awake cadence. Ended: land its counts and outcome, then submit the
  next rung of the ladder. Failed: the existing retry, cooldown and attempt
  bound decide, by writing the time of the next attempt.
* **attempted, no job** -- an admission that went unanswered or a job that
  failed: its cooldown has passed, so resubmit it under the attempt bound. A
  synchronous linker waits first while the vault reports a pass going, as a
  row, up to the lock-held ceiling; past it the row ends ``ambiguous`` (#4072).

Every dial goes through the orchestrator's own commit discipline -- ``attempted``
committed before the dial, the job id committed after it -- so a step cut off
anywhere leaves a row the next tick can take back, and a job-admitting submit is
never cancelled between Creek accepting it and its handle being committed. A
row whose job outlives its ceiling, measured from the row's own stamp, ends
``ambiguous`` as before. Every time this module writes to ``next_check_at`` is
read from :mod:`domain.vault_pass_waits` by stage and condition (#3996).

Bounded means: at most one read, one landing and one submit. A submit that is
the step's own action (a queued row, a resubmit) does not also climb on when it
answers at once; the rung after it is queued, due now, for the next step.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Final, TypeVar

from sqlalchemy import true, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from domain.creek_vault import CreekVaultPipelineClient, VaultPipelineJob, VaultPipelineStage
from domain.dates import ensure_aware
from domain.vault_pass_waits import PassCondition, attempts_spent, pass_wait, retry_delay
from domain.vault_voice_profiles import offers_voice_profiles
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline import (
    _ADMISSION_ONLY_BUDGET_SECONDS,
    _BACKGROUND_STAGE_BUDGET_SECONDS,
    _finish_exhausted_run,
    _latest_attempt_per_stage,
    _ordered_dial,
    _poll_job_once,
    _resubmit_once,
    _rungs_after,
    _settle_polled_job,
    _stamps_by_stage,
    _start_queued_run,
)
from services.creek_vault_pipeline_hold import (
    EMBEDDING_READERS,
    defer_stages,
    embeddings_finished,
    vault_reports_a_pass_going,
)
from services.creek_vault_pipeline_join import (
    StageContext,
    active_classification,
    join_active_classification,
    record,
)
from services.creek_vault_pipeline_results import (
    classification_allows_progress,
    job_from_run,
    pending_job,
)
from services.creek_vault_pipeline_retry_state import (
    Reconciliation,
    RunResult,
    admits_job,
    continue_after_retry,
    first_reconciliation,
)
from services.creek_vault_pipeline_scope import (
    VaultPipelineTrigger,
    due_stages,
    offered_rungs,
)

_LOGGER = logging.getLogger(__name__)

#: The line a job left past its ceiling leaves, with ids only.
CEILING_EVENT: Final[str] = "creek vault pipeline job stayed non-terminal through its ceiling"
#: The line a rung another pass already holds leaves, with ids only.
RUNG_HELD_EVENT: Final[str] = "creek vault pipeline tick found the next rung already in flight"
#: The line a resubmit left waiting on a held vault lock past its ceiling leaves (#4072).
LOCK_CEILING_EVENT: Final[str] = (
    "creek vault pipeline resubmit waited on a held vault lock through its ceiling"
)


@dataclass(frozen=True)
class PassStep:
    """What one step of one claimed row works with: its session, vault, lease and clock."""

    session: AsyncSession
    client: CreekVaultPipelineClient
    claim_id: str
    now: datetime


# The awaited result type a shielded submit hands back unchanged. A TypeVar, not
# PEP 695 syntax, because the backend still runs on Python 3.11 (backend-compat).
_T = TypeVar("_T")


async def advance_claimed_run(step: PassStep, run: VaultPipelineRun) -> None:
    """Advance ``run``, which ``step.claim_id`` leases, by exactly one bounded step."""
    stage = VaultPipelineStage(run.stage)
    if run.outcome == VaultPipelineOutcome.QUEUED.value:
        await _start_queued(step, run, stage, submit_next=False)
        return
    job = job_from_run(run, stage)
    if job is None:
        await _resubmit(step, run, stage)
        return
    await _check_job(step, run, stage, job)


async def _finish_despite_cancellation(  # noqa: UP047  # backend-compat runs 3.11
    work: Awaitable[_T],
) -> _T:
    """Let a job-admitting submit reach its own answer even when the step's budget expires.

    Creek creates a job before it answers, so cancelling the submit, or the commit
    of the handle it returns, can lose an accepted job and admit a second one
    later (#2933, #2674). The submit is bounded by the adapter's own deadline;
    the cancellation is re-raised once it has ended.
    """
    task = asyncio.ensure_future(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait([task])
        raise


def _age(step: PassStep, run: VaultPipelineRun) -> timedelta:
    """How long ago this row was recorded, by the step's clock."""
    return step.now - ensure_aware(run.ran_at)


async def _schedule(
    step: PassStep, run: VaultPipelineRun, at: datetime, *, unanswered: bool = False
) -> None:
    """Write when this row is next due, only while this step still holds it."""
    await step.session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == run.id)
        .where(col(VaultPipelineRun.resume_claim_id) == step.claim_id)
        .values(
            next_check_at=at,
            admission_unanswered=true()
            if unanswered
            else col(VaultPipelineRun.admission_unanswered),
        )
    )
    await step.session.commit()


async def _check_job(
    step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage, job: VaultPipelineJob
) -> None:
    """Read the row's job once and act on what it says."""
    going = pass_wait(stage, PassCondition.JOB_GOING)
    if going.outlived(_age(step, run)):
        await _end_at_ceiling(step, run, stage, CEILING_EVENT)
        return
    await step.session.commit()
    polled = await _poll_job_once(step.client, job)
    if polled is None or pending_job(polled) is not None:
        await _schedule(step, run, step.now + going.delay(age=_age(step, run)))
        return
    state = Reconciliation(job=job, ambiguous=run.admission_unanswered)
    settled = await _settle_polled_job(step.session, run, polled, state)
    await _after(step, run, stage, settled, submit_next=True)


async def _end_at_ceiling(
    step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage, event: str
) -> None:
    """Close an attempted row that waited past its ceiling ``ambiguous``, and climb on."""
    _LOGGER.warning(event, extra={"stage": stage.value, "run_id": run.id})
    outcome = await _finish_exhausted_run(
        step.session, run, Reconciliation(job=None, ambiguous=True)
    )
    await _after_terminal(step, run, stage, outcome, submit_next=False)


async def _after(
    step: PassStep,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    settled: VaultPipelineOutcome | Reconciliation,
    *,
    submit_next: bool,
) -> None:
    """Climb on from a terminal outcome, or schedule what an open run waits for."""
    if isinstance(settled, VaultPipelineOutcome):
        await _after_terminal(step, run, stage, settled, submit_next=submit_next)
        return
    await _after_unsettled(step, run, stage, settled, submit_next=submit_next)


async def _after_unsettled(
    step: PassStep,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    state: Reconciliation,
    *,
    submit_next: bool,
) -> None:
    """A job just admitted is checked soon; a failure waits its cooldown, or spends the run."""
    if state.job is not None:
        first_check = pass_wait(stage, PassCondition.JOB_GOING).first
        await _schedule(step, run, step.now + first_check, unanswered=state.ambiguous)
        return
    if attempts_spent(stage, run.attempt_count):
        outcome = await _finish_exhausted_run(step.session, run, state)
        await _after_terminal(step, run, stage, outcome, submit_next=submit_next)
        return
    lost = state.lost or state.timed_out
    delay = retry_delay(stage, run.attempt_count, lost=lost)
    await _schedule(step, run, step.now + delay, unanswered=state.ambiguous)


async def _resubmit(step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage) -> None:
    """Send an unanswered or failed rung again, its cooldown already waited out."""
    job = admits_job(step.client, stage)
    if not job and await _resubmit_held(step, run, stage):
        return
    state = Reconciliation(job=None, ambiguous=run.admission_unanswered)
    resubmit = _resubmit_once(step.session, step.client, run, stage, state)
    retried = await (_finish_despite_cancellation(resubmit) if job else resubmit)
    if isinstance(retried, VaultPipelineOutcome):
        await _after_terminal(step, run, stage, retried, submit_next=False)
        return
    await _after(step, run, stage, continue_after_retry(retried, state), submit_next=False)


async def _resubmit_held(step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage) -> bool:
    """Wait as a row while the vault reports a pass going, up to the lock-held ceiling.

    A linker that timed out may still be running there (#3866), so it is not
    sent again while the vault is busy. Past the ceiling, whether that linker
    ran is past knowing (#4072): the row ends ``ambiguous``. True when the
    step is done with the row, either way.
    """
    if not await vault_reports_a_pass_going(step.client, _ordered_dial):
        return False
    held = pass_wait(stage, PassCondition.LOCK_HELD)
    if held.outlived(_age(step, run)):
        await _end_at_ceiling(step, run, stage, LOCK_CEILING_EVENT)
        return True
    await _schedule(step, run, step.now + held.delay(age=_age(step, run)))
    return True


async def _start_queued(
    step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage, *, submit_next: bool
) -> None:
    """Admit a queued rung through the orchestrator's compare-and-set, if it may go."""
    if stage is not VaultPipelineStage.CLASSIFY and not await _linker_may_start(step, run, stage):
        return
    job = admits_job(step.client, stage)
    budget = _ADMISSION_ONLY_BUDGET_SECONDS if job else _BACKGROUND_STAGE_BUDGET_SECONDS
    admission = _start_queued_run(step.session, step.client, run, stage, budget=budget)
    started = await (_finish_despite_cancellation(admission) if job else admission)
    await _after_admission(step, run, stage, started, submit_next=submit_next)


async def _after_admission(
    step: PassStep,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    started: RunResult | None,
    *,
    submit_next: bool,
) -> None:
    """Follow what the admission compare-and-set left: a peer's handle, an end, or a job."""
    if started is None:
        # Another step admitted it first under its own lease, so this row
        # follows the handle that step committed.
        await _schedule(step, run, step.now + pass_wait(stage, PassCondition.JOB_GOING).first)
        return
    if started.outcome is not VaultPipelineOutcome.ATTEMPTED:
        await _after_terminal(step, run, stage, started.outcome, submit_next=submit_next)
        return
    await step.session.refresh(run)
    state = first_reconciliation(job_from_run(run, stage), started)
    await _after_unsettled(step, run, stage, state, submit_next=submit_next)


async def _linker_may_start(
    step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage
) -> bool:
    """Hold a linker back on a cold cache, or wait as a row while another pass holds the vault."""
    if stage in EMBEDDING_READERS and not await embeddings_finished(step.session, run.user_id):
        await _defer_from(step, run, stage)
        return False
    if not await vault_reports_a_pass_going(step.client, _ordered_dial):
        return True
    held = pass_wait(stage, PassCondition.LOCK_HELD)
    if held.outlived(_age(step, run)):
        await _defer_from(step, run, stage)
        return False
    await _schedule(step, run, step.now + held.delay(age=_age(step, run)))
    return False


def _trigger_of(run: VaultPipelineRun) -> VaultPipelineTrigger:
    """The scope a claimed row climbs under; the tick claims only rows that record one."""
    if run.trigger is None:
        raise RuntimeError("claimed vault pipeline run has no trigger")
    return VaultPipelineTrigger(run.trigger)


async def _defer_from(step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage) -> None:
    """Close this queued rung ``deferred`` and hold back the due rungs after it, as before."""
    trigger = _trigger_of(run)
    later = await _due_successors(step, run.user_id, stage, trigger)
    await step.session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == run.id)
        .where(col(VaultPipelineRun.outcome) == VaultPipelineOutcome.QUEUED.value)
        .values(outcome=VaultPipelineOutcome.DEFERRED.value)
    )
    await defer_stages(
        step.session, StageContext(run.user_id, stage, trigger), later, dial=_ordered_dial
    )


async def _after_terminal(
    step: PassStep,
    run: VaultPipelineRun,
    stage: VaultPipelineStage,
    outcome: VaultPipelineOutcome,
    *,
    submit_next: bool,
) -> None:
    """Queue the next rung a settled one allows, and submit it when the step has room."""
    if not classification_allows_progress(stage, outcome):
        return
    successor = await _queue_successor(step, run, stage)
    if successor is not None and submit_next:
        await _start_queued(step, successor, VaultPipelineStage(successor.stage), submit_next=False)


async def _queue_successor(
    step: PassStep, run: VaultPipelineRun, stage: VaultPipelineStage
) -> VaultPipelineRun | None:
    """Record the next due rung ``queued`` under this step's lease, due now."""
    trigger = _trigger_of(run)
    if await _classification_goes_first(step, run.user_id, stage, trigger):
        return None
    successors = await _due_successors(step, run.user_id, stage, trigger)
    if not successors:
        return None
    successor = record(
        step.session,
        StageContext(run.user_id, successors[0], trigger, resume_claim_id=step.claim_id),
        VaultPipelineOutcome.QUEUED,
    )
    successor.next_check_at = step.now
    try:
        await step.session.commit()
    except IntegrityError:
        await step.session.rollback()
        _LOGGER.info(RUNG_HELD_EVENT, extra={"stage": successors[0].value})
        return None
    return successor


async def _classification_goes_first(
    step: PassStep, user_id: int, stage: VaultPipelineStage, trigger: VaultPipelineTrigger
) -> bool:
    """Whether a classification queued or admitted meanwhile must run before any linker.

    A finished classification may have queued its joined-write successor; a
    linker climb folds its scope into whatever classification is going, whose
    terminalizer queues one successor at least this deep. Either way that
    classification is handed to the tick and this climb stops here.
    """
    active = await active_classification(step.session, user_id)
    await step.session.commit()
    if active is None:
        return False
    if stage is not VaultPipelineStage.CLASSIFY:
        joined = await join_active_classification(step.session, user_id, trigger)
        active = joined.queued or active
    await _make_due(step, active)
    return True


async def _make_due(step: PassStep, run: VaultPipelineRun) -> None:
    """Hand a row no tick has been given yet to the tick, due now; never shorten a wait."""
    await step.session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == run.id)
        .where(col(VaultPipelineRun.next_check_at).is_(None))
        .values(next_check_at=step.now)
    )
    await step.session.commit()


async def _due_successors(
    step: PassStep, user_id: int, stage: VaultPipelineStage, trigger: VaultPipelineTrigger
) -> tuple[VaultPipelineStage, ...]:
    """The rungs above ``stage`` this scope permits whose own windows are open, in order.

    A rung the step's vault does not offer -- the voice pass, on a vault without
    the model-judged ``voice-profiles`` (#3816) -- is never queued.
    """
    stamps = _stamps_by_stage(await _latest_attempt_per_stage(step.session, user_id))
    await step.session.commit()
    due = due_stages(trigger, stamps, step.now)
    rungs = offered_rungs(_rungs_after(stage, trigger), voice=offers_voice_profiles(step.client))
    return tuple(rung for rung in rungs if rung in due)
