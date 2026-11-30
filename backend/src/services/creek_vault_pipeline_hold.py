"""When a linker rung is held back rather than sent (the 13k-vault fixes).

Split out of :mod:`services.creek_vault_pipeline`, which keeps the scheduling;
this module answers the two questions it asks before each linker, and reads a
refusal as the busy answer it is. Nothing here records a row or owns a lease.

* **Is another pass holding the vault?** Creek's LLM classification holds the
  vault-wide content lock and the consumer's one job slot for its whole pass,
  so a linker sent beside it is answered ``503 temporarily_unavailable``. The
  vault's 0.34 status read lists its durable jobs; a detached climb waits one
  out, a request never does.
* **Is the embedding cache warm?** Eddies and threads fill it inside a
  45-second synchronous deadline when it is cold, and on a large vault time
  out; so they wait on a completed embeddings pass.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import (
    CreekVaultError,
    CreekVaultPipelineClient,
    CreekVaultRateLimitedError,
    CreekVaultUnavailableError,
    VaultErrorCode,
    VaultPipelineStage,
    VaultSendSuspendedError,
)
from domain.vault_pipeline_status import PIPELINE_STATUS_MIN_LIMIT, VaultStatusJobState
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline_join import StageContext, record
from services.creek_vault_pipeline_scope import LONG_JOB_POLL_CEILING_SECONDS
from services.creek_vault_telemetry import VaultCallTimedOutError

#: How long a detached climb waits out a pass the vault reports going: the same
#: multi-hour ceiling the pipeline polls its own durable job for.
FOREIGN_PASS_WAIT_SECONDS = float(LONG_JOB_POLL_CEILING_SECONDS)
FOREIGN_PASS_POLL_INITIAL_SECONDS = 0.25
FOREIGN_PASS_POLL_MAX_SECONDS = 30.0

#: The vault's job states that still hold its content lock.
GOING_JOB_STATES: frozenset[VaultStatusJobState] = frozenset(
    {VaultStatusJobState.QUEUED, VaultStatusJobState.RUNNING}
)

#: The clustering rungs, which read the embedding cache.
EMBEDDING_READERS: frozenset[VaultPipelineStage] = frozenset(
    {VaultPipelineStage.EDDIES, VaultPipelineStage.THREADS}
)

Dial = Callable[[], AbstractAsyncContextManager[None]]

_LOGGER = logging.getLogger(__name__)


def refused_busy(exc: BaseException) -> bool:
    """Whether the vault itself answered ``503 temporarily_unavailable``: busy, nothing written.

    That is an answer, not a lost one, so unlike a transport failure it leaves
    no doubt about whether the pass landed. A ``429`` from in front of the
    vault and an operator suspension are other refusals, not read as busy.
    """
    return (
        isinstance(exc, CreekVaultUnavailableError)
        and not isinstance(exc, (CreekVaultRateLimitedError, VaultSendSuspendedError))
        and exc.code is VaultErrorCode.TEMPORARILY_UNAVAILABLE
    )


def outlived_its_deadline(exc: BaseException) -> bool:
    """Whether a synchronous linker call ran out of time rather than being answered (#3866).

    Creek does not stop a link pass when its caller goes away -- it is a write
    with no deadline of its own -- so the vault may still be computing it. A
    resubmit seconds later lands on a vault doing the same whole-vault pass,
    which is why such a call waits out a whole-stage cooldown and an idle
    vault before it is sent again, where a named refusal keeps its short retry.
    """
    return isinstance(exc, (TimeoutError, VaultCallTimedOutError))


async def vault_reports_a_pass_going(client: CreekVaultPipelineClient, dial: Dial) -> bool:
    """Whether the vault's own status lists a durable job still queued or running.

    A vault that cannot answer the read -- too old, out, refusing -- says
    nothing either way, and the ladder goes on as it did before it could ask.
    """
    try:
        async with dial():
            status = await client.pipeline_status(PIPELINE_STATUS_MIN_LIMIT)
    except CreekVaultError:
        return False
    return any(job.state in GOING_JOB_STATES for job in status.jobs)


async def vault_clears(client: CreekVaultPipelineClient, *, wait: bool, dial: Dial) -> bool:
    """Whether the vault is free for a linker now -- or, off-request, within the wait."""
    deadline = time.monotonic() + (FOREIGN_PASS_WAIT_SECONDS if wait else 0.0)
    delay = FOREIGN_PASS_POLL_INITIAL_SECONDS
    while await vault_reports_a_pass_going(client, dial):
        if time.monotonic() + delay > deadline:
            return False
        await asyncio.sleep(delay)
        delay = min(delay * 2, FOREIGN_PASS_POLL_MAX_SECONDS)
    return True


async def embeddings_finished(session: AsyncSession, user_id: int) -> bool:
    """Whether this account's newest embeddings pass completed: the cache the clusters read."""
    result = await session.execute(
        select(col(VaultPipelineRun.outcome))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage) == VaultPipelineStage.EMBEDDINGS.value)
        .where(col(VaultPipelineRun.outcome) != VaultPipelineOutcome.DEFERRED.value)
        .order_by(col(VaultPipelineRun.id).desc())
        .limit(1)
    )
    outcome = result.scalar_one_or_none()
    await session.commit()
    return outcome == VaultPipelineOutcome.COMPLETED.value


async def linker_may_go(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    context: StageContext,
    *,
    wait: bool,
    dial: Dial,
) -> bool:
    """Whether one linker rung should be sent now, rather than held back.

    Eddies and threads wait on a finished embeddings pass; every linker waits
    on a vault that reports no other pass holding its lock.
    """
    if context.stage in EMBEDDING_READERS and not await embeddings_finished(
        session, context.user_id
    ):
        return False
    return await vault_clears(client, wait=wait, dial=dial)


async def defer_stages(
    session: AsyncSession,
    context: StageContext,
    stages: tuple[VaultPipelineStage, ...],
    *,
    dial: Dial,
) -> None:
    """Record each held-back rung as ``deferred``: unsent, unattempted, window left open."""
    async with dial():
        for stage in stages:
            record(
                session,
                StageContext(context.user_id, stage, context.trigger),
                VaultPipelineOutcome.DEFERRED,
            )
        await session.commit()
    _LOGGER.info(
        "creek vault pipeline held stages back",
        extra={"stages": [stage.value for stage in stages]},
    )
