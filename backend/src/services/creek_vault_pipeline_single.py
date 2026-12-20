"""One linker rung on its own: the single-stage half of the durable pipeline.

Split out of :mod:`services.creek_vault_pipeline`, which keeps the ladder. A
whole pass queues a classification and climbs from it; a stage pressed alone
from the Corpus dashboard (:mod:`services.vault_pipeline_stage_now`) either
*is* that classification -- queued through the driver under
:attr:`~services.creek_vault_pipeline_scope.VaultPipelineTrigger.ON_DEMAND_STAGE`,
which climbs nothing after it -- or is one linker, which this module queues on
a row of its own and steps once, like any other pass, before the tick carries
it.

Nothing here invents an ordering. :func:`linker_prerequisites_met` asks the two
questions the ladder already asks before a linker, for a rung with no climb
around it to ask them.
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import CreekVaultPipelineClient, VaultPipelineStage
from services.creek_vault_pipeline import _classification_has_landed
from services.creek_vault_pipeline_hold import EMBEDDING_READERS, embeddings_finished
from services.creek_vault_pipeline_join import StageContext
from services.creek_vault_pipeline_scope import VaultPipelineTrigger
from services.vault_pass_start import queue_rung, take_first_step


async def linker_prerequisites_met(
    session: AsyncSession, user_id: int, stage: VaultPipelineStage
) -> bool:
    """Whether what one linker rung reads is already in this account's vault.

    The two prerequisites the ladder itself enforces, asked for a rung pressed
    on its own: a classification has landed at some point
    (:func:`~services.creek_vault_pipeline_scope.stages_to_run` stands every
    linker down without one), and -- for eddies and threads -- the newest
    embeddings pass completed
    (:func:`services.vault_pass_step.advance_claimed_run`). Committed
    before it returns, so no pooled connection outlives the answer.
    """
    landed = await _classification_has_landed(session, user_id)
    await session.commit()
    if not landed:
        return False
    return stage not in EMBEDDING_READERS or await embeddings_finished(session, user_id)


async def queue_linker_alone(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    *,
    user_id: int,
    stage: VaultPipelineStage,
) -> None:
    """Durably queue one linker rung, and nothing after it, and take its first step.

    The single-stage counterpart of a window-free pass: the row is written
    ``queued`` under :attr:`VaultPipelineTrigger.ON_DEMAND_STAGE` and committed
    before anything is sent, so the caller's answer and the dashboard's next
    read agree that the rung is going. The request then submits it, or leaves
    it due, exactly as it does a queued classification
    (:func:`services.vault_pass_start.take_first_step`), and the tick carries
    it from there -- with no successors to climb.

    The caller holds the account's egress barrier and has already decided the
    rung may go (:func:`linker_prerequisites_met`, and no other pass in
    flight). Unlike :func:`~services.creek_vault_pipeline.drive_vault_pipeline`
    this raises: a second active row for the same account and stage violates
    the partial unique index, and the caller reads that as the rung already
    going.
    """
    run = await queue_rung(
        session,
        StageContext(user_id=user_id, stage=stage, trigger=VaultPipelineTrigger.ON_DEMAND_STAGE),
    )
    await take_first_step(session, client, run)
