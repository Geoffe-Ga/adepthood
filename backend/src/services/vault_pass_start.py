"""Start a vault pass in the request that asks for one, then leave it to the tick (#3994).

Every way a pass starts -- a document import, a drained bulk upload, a backlog
sort's nudge, "Try to fix now", one stage pressed on its own -- comes through
here. The request records the first rung the occasion earned, takes exactly one
step on it (:func:`services.vault_pass_step.advance_claimed_run`), and returns.
That step submits the rung, or finds it must wait -- behind a pass the vault
reports going, or behind a classification already admitted -- and either way
leaves the row with a ``next_check_at``. Everything after it is the vault pass
tick's (:mod:`services.vault_pass_tick`), in whichever worker reaches the row
first; nothing a request starts outlives it, and no request waits on a job.

**Why the request takes the first step at all.** A writer's own provider key
rides only on the request that carries it (#3437): a classification admitted
here relays it, and only its job id outlives the reply. Every later submit --
the tick's -- is keyless, exactly as a pass resumed after a restart always was.
No key is written anywhere to change that.

**Ownership.** The step runs under the same lease the tick takes, claimed on
the row with a fresh token and released when the step ends, so a tick in
another worker never advances the row while the request is stepping it, and
the request never holds it afterwards. The claim pushes the row's check a
keep-awake interval ahead, so a step cut off before it chose one leaves the
row due again then rather than never.

Best-effort and silent: this runs after the caller's write is committed, so
nothing here may cost it; :func:`drive_vault_pipeline` never raises.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from typing import Final, cast
from uuid import uuid4

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultError,
    CreekVaultPipelineClient,
)
from domain.vault_pass_waits import CLAIM_HOLD, CLAIM_STALE_AFTER
from domain.vault_voice_profiles import offers_voice_profiles
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline_lease as pipeline_lease
from services.creek_vault_pipeline import (
    _plan_for,
    _recover_scheduler_conflict,
    _session_factory_for,
)
from services.creek_vault_pipeline_join import (
    StageContext,
    lock_classification_scheduler,
    record,
)
from services.creek_vault_pipeline_scope import VaultPipelineTrigger, offered_rungs
from services.vault_pass_step import PassStep
from services.vault_pass_tick import VAULT_PASS_STEP_BUDGET_SECONDS
from services.vault_pass_tick import _step_or_stand_down as step_or_stand_down

_LOGGER = logging.getLogger(__name__)

#: The lines a request's step leaves, as event names with ids only.
FIRST_STEP_HELD_EVENT: Final[str] = "creek vault pass first step found its row already held"
FIRST_STEP_OUTLIVED_EVENT: Final[str] = "creek vault pass first step outlived its budget"
FIRST_STEP_FAILED_EVENT: Final[str] = (
    "creek vault pass first step failed; its row is due again later"
)


async def drive_vault_pipeline(
    session: AsyncSession,
    client: CreekVaultClient,
    *,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> None:
    """Record the first rung this occasion earned, take its first step, and return.

    The capability gate is read **first**: it is a pure read of the handshake
    the caller already made, so an account with no vault, or one that does not
    advertise the pipeline, spends no network call, no database read and no
    row here.

    An occasion that finds a classification already going folds its scope into
    it (:func:`services.creek_vault_pipeline_join.join_active_classification`)
    and records nothing of its own: that row is already the tick's. One that
    finds nothing due records nothing at all.
    """
    if not client.supports(CreekCapability.PIPELINE):
        return
    # ``PIPELINE`` is the wire-level discriminator: every production adapter
    # advertising it implements the narrower polling protocol.
    pipeline_client = cast("CreekVaultPipelineClient", client)
    try:
        run = await _first_rung(session, user_id, trigger, voice=offers_voice_profiles(client))
    except SQLAlchemyError:
        # The deliberate loser path when two schedulers race real inserts: the
        # partial active-run index accepts one, and this one joins the winner.
        run = await _recover_scheduler_conflict(session, user_id, trigger)
    if run is not None:
        await take_first_step(session, pipeline_client, run)


async def _first_rung(
    session: AsyncSession, user_id: int, trigger: VaultPipelineTrigger, *, voice: bool
) -> VaultPipelineRun | None:
    """The queued row this request should step: one it joined, or the first rung it records.

    ``voice`` is whether the vault offers the voice pass: a vault that does not
    never has a voice rung recorded, first or later (#3816).
    """
    plan = await _plan_for(session, user_id, trigger)
    stages = offered_rungs(plan.stages, voice=voice)
    if plan.queued is not None or not stages:
        return plan.queued
    return await queue_rung(session, StageContext(user_id, stages[0], trigger))


async def queue_rung(session: AsyncSession, context: StageContext) -> VaultPipelineRun:
    """Record one rung ``queued`` under the account's scheduler lock, committed.

    A classification picks up any joined-write intent when it is admitted
    (:func:`services.creek_vault_pipeline._start_queued_run`), not here. A
    second active row for the same account and stage violates the partial
    unique index; the caller decides what that means.
    """
    await lock_classification_scheduler(session, context.user_id)
    run = record(session, context, VaultPipelineOutcome.QUEUED)
    await session.commit()
    return run


async def take_first_step(
    session: AsyncSession, client: CreekVaultPipelineClient, run: VaultPipelineRun
) -> None:
    """Lease ``run``, advance it by one step inside this request, and release it.

    A row another worker is already stepping is left to it. Whatever the step
    leaves -- a job checked again in five seconds, a back-off, a rung held back,
    a successor queued due now -- is a row the tick carries on from.
    """
    run_id, user_id = run.id, run.user_id
    if run_id is None:
        raise RuntimeError("persisted vault pipeline run has no id")
    now = datetime.now(UTC)
    claim = pipeline_lease.StepClaim(
        claim_id=str(uuid4()),
        now=now,
        stale_after=CLAIM_STALE_AFTER,
        hold_until=now + CLAIM_HOLD,
    )
    if not await _claimed(session, pipeline_lease.LeaseTarget(user_id, run_id), claim):
        _LOGGER.info(FIRST_STEP_HELD_EVENT, extra={"run_id": run_id})
        return
    try:
        await session.refresh(run)
        await session.commit()
        async with asyncio.timeout(VAULT_PASS_STEP_BUDGET_SECONDS):
            with pipeline_lease.owning_continuation(
                pipeline_lease.ContinuationLease(user_id, run_id, claim.claim_id)
            ):
                await step_or_stand_down(PassStep(session, client, claim.claim_id, now), run)
    except TimeoutError:
        _LOGGER.warning(FIRST_STEP_OUTLIVED_EVENT, extra={"run_id": run_id})
    except (CreekVaultError, SQLAlchemyError, RuntimeError):
        await session.rollback()
        _LOGGER.warning(FIRST_STEP_FAILED_EVENT, extra={"run_id": run_id})
    finally:
        await pipeline_lease.release_resume_claim(_session_factory_for(session), claim.claim_id)


async def _claimed(
    session: AsyncSession, target: pipeline_lease.LeaseTarget, claim: pipeline_lease.StepClaim
) -> bool:
    """Whether this request took the row's lease; a database fault takes nothing."""
    try:
        return await pipeline_lease.claim_run_for_step(session, target, claim)
    except SQLAlchemyError:
        await session.rollback()
        _LOGGER.warning(FIRST_STEP_FAILED_EVENT, extra={"run_id": target.run_id})
        return False
