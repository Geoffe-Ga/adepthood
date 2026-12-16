"""The vault pass tick: advance every due pass one step, from its durable row (#3879).

A pass outlives any web process (ADR 0011). So nothing a process holds in memory
may be what carries it: every ``vaultpipelinerun`` row that is still going
carries a ``next_check_at``, and this loop -- started in every worker's lifespan
beside the recovery loop -- claims the rows whose time has come and advances
each by one bounded step (:mod:`services.vault_pass_step`). A deploy cancels
nothing that matters: the next tick, in any worker, carries on from the rows.

**Claims.** Each row is taken by the existing compare-and-set lease, extended by
``next_check_at <= now``, under a fresh token per step, and released when the
step ends. A row a live in-process continuation is driving has a fresh,
heartbeated claim and is never touched; until that continuation is retired
(#3994) both owners exist, and the lease is what keeps them apart. Two workers
ticking at once never advance one row twice, and the orchestrator's own
account fence and refresh-before-send keep either from submitting a stage
twice.

**Isolation.** Rows are advanced :data:`VAULT_PASS_TICK_CONCURRENCY` at a time,
each under :data:`VAULT_PASS_STEP_BUDGET_SECONDS`, so one cold or slow vault
holds up at most one slot for at most that long. Each slot claims its next row
only when it is free, so a claim is never held while it waits its turn. The
loop runs its ticks one after another: a tick still running when the next is
due is not doubled up, its successor simply starts when it ends.

Every step runs keyless, exactly as a continuation resumed after a restart
does: a writer's relayed key ends with their request and is never persisted.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Final

from sqlalchemy import update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from domain.creek_vault import CreekVaultError, CreekVaultPipelineClient
from models.vault_pipeline_run import VaultPipelineRun
from services import creek_vault_pipeline_lease as pipeline_lease
from services.account_egress_barrier import account_is_live
from services.creek_vault_pipeline import (
    _DETACHED_DIAL,
    _RESUME_CLAIM_HEARTBEAT_SECONDS,
    _RESUME_CLAIM_STALE_AFTER,
    _STOOD_DOWN_FOR_A_GONE_ACCOUNT,
    VaultClientResolver,
    _AccountErasedMidClimbError,
    _order_one_detached_dial,
    _stands_down,
)
from services.creek_vault_pipeline_scope import FIRST_CHECK_SECONDS, KEEP_AWAKE_MAX_CHECK_SECONDS
from services.creek_vault_pipeline_unheard import resume_waits_for_vault
from services.creek_vault_pipeline_unresolved import (
    RunClientUnresolvedError,
    log_unresolved,
    resolve_run_client,
)
from services.creek_vault_pipeline_yield import yield_when_ordering_fails
from services.vault_pass_step import PassStep, advance_claimed_run

_LOGGER = logging.getLogger(__name__)

#: How often each worker looks for due rows. Five seconds is the first check of
#: a freshly submitted job, so a small pass lands within a tick or two of it.
VAULT_PASS_TICK_SECONDS: Final = FIRST_CHECK_SECONDS

#: How many rows one worker advances at once. About a hundred vaults each due at
#: most once a minute is under two rows a second; eight slots keep a handful of
#: slow vaults from queueing the rest behind them.
VAULT_PASS_TICK_CONCURRENCY: Final = 8

#: The most one step may spend on one row before its slot moves on. A step makes
#: at most one status read and one submit, and the longest submit is a
#: synchronous linker under its own sixty-second stage clock; the budget leaves
#: it room to end on that clock, recorded as timed out with its cooldown, rather
#: than be cut off here with nothing recorded.
VAULT_PASS_STEP_BUDGET_SECONDS: Final = 90.0

#: A claimed row is pushed this far ahead in the claim itself, so a step that
#: dies or errs without choosing the row's next check comes back on the slowest
#: keep-awake cadence rather than at once, and never twice in one tick.
_CLAIM_HOLD: Final = timedelta(seconds=KEEP_AWAKE_MAX_CHECK_SECONDS)

#: A row whose vault answered no handshake is set back one tick (#3900).
_SET_BACK_UNHEARD: Final = timedelta(seconds=FIRST_CHECK_SECONDS)

#: The lines a tick leaves, as event names with ids only.
STEP_OUTLIVED_EVENT: Final[str] = "creek vault pass step outlived its budget"
STEP_FAILED_EVENT: Final[str] = "creek vault pass step failed; its row is due again later"
CLAIM_FAILED_EVENT: Final[str] = "creek vault pass tick could not claim a due row"
TICK_FAILED_EVENT: Final[str] = "creek vault pass tick could not read its run log"
OWNER_ELSEWHERE_EVENT: Final[str] = "creek vault pass step stood down: another owner has the row"


async def tick_vault_passes(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    *,
    now: datetime | None = None,
    concurrency: int = VAULT_PASS_TICK_CONCURRENCY,
) -> None:
    """Claim every due row and advance each one step, ``concurrency`` at a time.

    ``now`` is the tick's clock, injectable so a test can drive a pass with
    nothing but ticks: it decides which rows are due and is the clock each step
    schedules from.
    """
    window = pipeline_lease.DueWindow.at(
        datetime.now(UTC) if now is None else now, _RESUME_CLAIM_STALE_AFTER
    )
    await asyncio.gather(*(_drain(factory, resolve_client, window) for _ in range(concurrency)))


async def run_vault_pass_ticks(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
) -> None:
    """Tick until cancelled; a tick that cannot reach the database is logged, and goes on."""
    while True:
        try:
            await tick_vault_passes(factory, resolve_client)
        except (OSError, RuntimeError, SQLAlchemyError):
            _LOGGER.warning(TICK_FAILED_EVENT)
        await asyncio.sleep(VAULT_PASS_TICK_SECONDS)


async def _drain(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    window: pipeline_lease.DueWindow,
) -> None:
    """One slot: claim the next due row when free, advance it, until none is due."""
    while (run := await _claim_next(factory, window)) is not None:
        await _advance_within_budget(factory, resolve_client, run, window.now)


async def _claim_next(
    factory: async_sessionmaker[AsyncSession], window: pipeline_lease.DueWindow
) -> VaultPipelineRun | None:
    """Lease one due row; losing a race to a peer is not the same as nothing due."""
    try:
        async with factory() as session:
            while True:
                run = await pipeline_lease.claim_one_due_run(
                    session, window, window.now + _CLAIM_HOLD
                )
                if run is not None or not await pipeline_lease.due_run_exists(session, window):
                    return run
    except (OSError, SQLAlchemyError):
        _LOGGER.warning(CLAIM_FAILED_EVENT)
        return None


async def _advance_within_budget(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    run: VaultPipelineRun,
    now: datetime,
) -> None:
    """Advance one claimed row under its budget and heartbeat; always release its lease."""
    claim_id = run.resume_claim_id
    if run.id is None or claim_id is None:
        raise RuntimeError("claimed vault pipeline run has no durable lease")
    heartbeat = asyncio.create_task(
        pipeline_lease.heartbeat_resume_claim(factory, claim_id, _RESUME_CLAIM_HEARTBEAT_SECONDS)
    )
    try:
        async with asyncio.timeout(VAULT_PASS_STEP_BUDGET_SECONDS):
            await yield_when_ordering_fails(
                _advance_one(factory, resolve_client, (run.user_id, run.id), claim_id, now),
                user_id=run.user_id,
            )
    except TimeoutError:
        _LOGGER.warning(STEP_OUTLIVED_EVENT, extra={"run_id": run.id, "user_id": run.user_id})
    except (CreekVaultError, SQLAlchemyError, RuntimeError):
        _LOGGER.warning(STEP_FAILED_EVENT, extra={"run_id": run.id, "user_id": run.user_id})
    finally:
        heartbeat.cancel()
        await asyncio.gather(heartbeat, return_exceptions=True)
        await pipeline_lease.release_resume_claim(factory, claim_id)


async def _advance_one(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    target: tuple[int, int],
    claim_id: str,
    now: datetime,
) -> None:
    """Resolve the row's vault, then take one step with every dial ordered and the lease held."""
    user_id, run_id = target
    async with factory() as session:
        if await _stands_down(session, user_id):
            return
        run = await session.get(VaultPipelineRun, run_id)
        if run is None:
            return
        client = await _client_for(session, resolve_client, run, now)
        if client is None:
            return
        ordering = _DETACHED_DIAL.set(partial(_order_one_detached_dial, factory, user_id))
        try:
            with pipeline_lease.owning_continuation(
                pipeline_lease.ContinuationLease(user_id, run_id, claim_id)
            ):
                await _step_or_stand_down(PassStep(session, client, claim_id, now), run)
        finally:
            _DETACHED_DIAL.reset(ordering)


async def _client_for(
    session: AsyncSession,
    resolve_client: VaultClientResolver,
    run: VaultPipelineRun,
    now: datetime,
) -> CreekVaultPipelineClient | None:
    """The row's vault, handshaken; or ``None``, with the row set back for a later tick.

    A vault whose client cannot be resolved is set aside for the stale horizon
    (#3897); one that answered no handshake while the row holds a job is set
    back one tick rather than polled and taken for lost (#3900).
    """
    run_id, user_id, job_id = run.id, run.user_id, run.job_id
    if run_id is None:
        raise RuntimeError("claimed vault pipeline run has no id")
    try:
        client = await resolve_run_client(resolve_client, session, run_id=run_id, user_id=user_id)
    except RunClientUnresolvedError as unresolved:
        await session.rollback()
        log_unresolved(unresolved)
        await _set_back(session, run_id, now + _RESUME_CLAIM_STALE_AFTER)
        return None
    await session.commit()
    await client.handshake()
    if resume_waits_for_vault(client, run_id=run_id, user_id=user_id, job_id=job_id):
        await _set_back(session, run_id, now + _SET_BACK_UNHEARD)
        return None
    return client


async def _set_back(session: AsyncSession, run_id: int, at: datetime) -> None:
    """Make one row due again at ``at``."""
    await session.execute(
        update(VaultPipelineRun).where(col(VaultPipelineRun.id) == run_id).values(next_check_at=at)
    )
    await session.commit()


async def _step_or_stand_down(step: PassStep, run: VaultPipelineRun) -> None:
    """Take the step, reading a lost lease or a vanished account as a stand-down, not a fault."""
    run_id, user_id = run.id, run.user_id
    try:
        await advance_claimed_run(step, run)
    except pipeline_lease.ContinuationOwnershipLostError:
        await step.session.rollback()
        _LOGGER.info(OWNER_ELSEWHERE_EVENT, extra={"run_id": run_id})
    except _AccountErasedMidClimbError:
        _LOGGER.info(_STOOD_DOWN_FOR_A_GONE_ACCOUNT)
    except SQLAlchemyError:
        await step.session.rollback()
        if await account_is_live(step.session, user_id):
            raise
        _LOGGER.info(_STOOD_DOWN_FOR_A_GONE_ACCOUNT)
