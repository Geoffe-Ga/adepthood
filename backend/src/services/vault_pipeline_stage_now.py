"""One owner-pressed stage: what ``POST /vault/pipeline/stages/{stage}/run`` does.

The Corpus dashboard lists each stage's newest pass in a table, and a row that
is short of done carries its own "Retry" or "Complete". The press asks for
*that stage alone*, at once, for the caller's own vault -- where "Try to fix
now" (:mod:`services.vault_pipeline_run_now`) asks for the whole ladder.

**Just that stage.** The rung is queued on the durable pipeline under
:attr:`~services.creek_vault_pipeline_scope.VaultPipelineTrigger.ON_DEMAND_STAGE`,
a window-free scope with nothing to climb after it. Classification goes
through the same queue a whole pass does; a linker is queued on its own row
(:func:`services.creek_vault_pipeline_single.queue_linker_alone`). Either way the row
is committed before the request answers, so the dashboard's next read shows
the stage going. The request takes the rung's first step -- a
classification is submitted with the owner's key, when they gave one -- and
the vault pass tick finishes it.

**A deeper occasion already waiting keeps its own pass.** A document import
that arrived while an earlier classification was going may have left an intent
for the whole ladder (:mod:`models.vault_pipeline_follow_up`). A press takes
neither its scope nor its place (#3874): the pressed stage runs alone, and
landing a pressed classification queues the import's pass from that intent.

**Idempotent for the row pressed.** A stage already queued or awaiting its
answer answers ``already_running`` and queues nothing: pressing a row twice
is one run.

**No ordering invented here.** A press is refused for exactly what the ladder
already holds a rung back for, and says which:

* another rung of this account going, or a pass the vault itself reports
  going -- a linker sent beside one is answered ``busy`` -- is
  ``pipeline_already_running``, single-flight as for the whole-ladder press;
* a linker or the voice pass before any classification landed, or eddies and
  threads before a finished embeddings pass, is ``stage_waiting_on_earlier``;
* the voice pass on a vault that does not offer the model-judged one (#3816) is
  ``pipeline_unsupported``, and no row is written.

Every read is of the caller's own rows. The request names a stage from a
closed vocabulary and no id.
"""

from __future__ import annotations

import enum
from contextlib import nullcontext

from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import CreekVaultPipelineClient, VaultPipelineStage, VaultProviderKey
from domain.vault_voice_profiles import offers_voice_profiles
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.account_egress_barrier import ensure_account_live, hold_account
from services.creek_vault_pipeline import VaultPipelineTrigger, pipeline_pass_in_flight
from services.creek_vault_pipeline_hold import vault_reports_a_pass_going
from services.creek_vault_pipeline_scope import CAPABILITY_GATED_RUNGS
from services.creek_vault_pipeline_single import linker_prerequisites_met, queue_linker_alone
from services.creek_vault_relay import forwarding_provider_key
from services.vault_pass_start import drive_vault_pipeline
from services.vault_pipeline_run_now import RunNowRefusal, vault_cannot_take_a_pass


class StageNowState(enum.StrEnum):
    """What a press did. Values are the route's ``state`` tokens.

    Attributes:
        STARTED: The stage was queued on the durable pipeline.
        ALREADY_RUNNING: The stage was already queued or awaiting its answer;
            nothing more was queued.
    """

    STARTED = "started"
    ALREADY_RUNNING = "already_running"


async def _stage_going(session: AsyncSession, user_id: int, stage: VaultPipelineStage) -> bool:
    """Whether this account's own ``stage`` is queued or awaiting its answer."""
    result = await session.execute(
        select(col(VaultPipelineRun.id))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage) == stage.value)
        .where(
            col(VaultPipelineRun.outcome).in_(
                (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
            )
        )
        .limit(1)
    )
    found = result.first() is not None
    await session.commit()
    return found


def _rung_offered(client: CreekVaultPipelineClient, stage: VaultPipelineStage) -> bool:
    """Whether ``client``'s vault runs ``stage``: every rung but voice needs only the pipeline."""
    return stage not in CAPABILITY_GATED_RUNGS or offers_voice_profiles(client)


async def _start_linker(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    user_id: int,
    stage: VaultPipelineStage,
) -> RunNowRefusal | StageNowState:
    """Queue one linker -- or the voice pass -- alone, or say what it is waiting on.

    The voice pass waits on classification as a linker does, and is refused
    outright on a vault that does not offer the model-judged one (#3816).
    """
    if not _rung_offered(client, stage):
        return RunNowRefusal.PIPELINE_UNSUPPORTED
    if not await linker_prerequisites_met(session, user_id, stage):
        return RunNowRefusal.WAITING_ON_EARLIER
    if await vault_reports_a_pass_going(client, nullcontext):
        return RunNowRefusal.ALREADY_RUNNING
    try:
        await queue_linker_alone(session, client, user_id=user_id, stage=stage)
    except IntegrityError:
        # Another worker queued this same rung between the read and the write;
        # the partial unique index admitted one of the two, and it is going.
        await session.rollback()
        return StageNowState.ALREADY_RUNNING
    return StageNowState.STARTED


async def _start_stage(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    user_id: int,
    stage: VaultPipelineStage,
    relay_key: VaultProviderKey | None,
) -> RunNowRefusal | StageNowState:
    """Queue ``stage`` for a vault that can take a pass, or say why not.

    Only classification and the voice pass may spend ``relay_key``: each is
    admitted with the key inside this request and relayed without being retained
    (#3815; voice by ADR 0009's amendment of 2026-12-22). A linker never carries
    one, until Creek advertises keyed links (Geoffe-Ga/Creek-Vault#2154).
    """
    if await _stage_going(session, user_id, stage):
        return StageNowState.ALREADY_RUNNING
    if await pipeline_pass_in_flight(session, user_id):
        return RunNowRefusal.ALREADY_RUNNING
    if stage is VaultPipelineStage.VOICE:
        with forwarding_provider_key(relay_key, retain=False):
            return await _start_linker(session, client, user_id, stage)
    if stage is not VaultPipelineStage.CLASSIFY:
        return await _start_linker(session, client, user_id, stage)
    with forwarding_provider_key(relay_key, retain=False):
        await drive_vault_pipeline(
            session, client, user_id=user_id, trigger=VaultPipelineTrigger.ON_DEMAND_STAGE
        )
    return StageNowState.STARTED


async def run_vault_stage_now(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    user_id: int,
    stage: VaultPipelineStage,
    relay_key: VaultProviderKey | None = None,
) -> RunNowRefusal | StageNowState:
    """Queue ``stage`` alone for ``user_id``'s own vault, or say why not.

    A :class:`StageNowState` means the stage is going -- queued by this press
    or already. ``relay_key`` is the owner's key, when they agreed to it for
    this press (#3815): a classification or a voice pass is admitted with it
    here, and only its job id outlives the request. No key rides into the
    background.
    """
    async with hold_account(session, user_id):
        await ensure_account_live(session, user_id)
        cannot = await vault_cannot_take_a_pass(session, client, user_id)
        if cannot is not None:
            return cannot
        return await _start_stage(session, client, user_id, stage, relay_key)
