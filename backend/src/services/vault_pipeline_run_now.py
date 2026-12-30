"""One owner-pressed pass over the whole ladder: what ``POST /vault/pipeline/run`` does.

The Corpus dashboard shows each stage's newest pass, and on a large vault some
are left partly done, unfinished, or unconfirmed. "Try to fix now" asks for the
whole ladder again, at once, for the caller's own vault: one ``on_demand`` pass
(:class:`~services.creek_vault_pipeline_scope.VaultPipelineTrigger`), window
free, queued on the durable pipeline exactly as a drained bulk upload's pass is
(:func:`services.vault_pass_start.drive_vault_pipeline`). The request
submits its classification and returns; the vault pass tick climbs the rest,
and the dashboard's own polling follows it.

**Single-flight per account.** A pass already queued or awaiting its answer --
any rung, any trigger -- refuses the press rather than queueing another behind
it, and the dashboard follows the one going. The check and the queueing both
run inside the account's egress barrier, so two presses from one account are
ordered; and the scheduler's partial unique index still admits at most one
active classification per account across workers, so a press racing another
worker's admission joins it instead of doubling it.

**Why not, said as a closed reason.** No vault, an unreachable one, or one
without the pipeline is :class:`RunNowRefusal`, never an exception from here,
so the route can answer one token per case.
"""

from __future__ import annotations

import enum

from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import CreekCapability, CreekVaultPipelineClient
from services.account_egress_barrier import ensure_account_live, hold_account
from services.corpus_import import reaches_a_vault
from services.creek_vault_pipeline import VaultPipelineTrigger, pipeline_pass_in_flight
from services.seed_run_activity import seed_run_sending
from services.vault_pass_start import drive_vault_pipeline


class RunNowRefusal(enum.StrEnum):
    """Why a press queued nothing. Values are the route's ``detail`` tokens.

    Attributes:
        NOT_CONNECTED: The account reaches no vault at all.
        VAULT_UNAVAILABLE: The vault did not answer its handshake.
        PIPELINE_UNSUPPORTED: The vault answers but does not advertise the
            batch pipeline, so there is no pass to run.
        ALREADY_RUNNING: A pass is already going for this account.
        SEED_RUN_ACTIVE: This account's Seed run is still sending documents
            (#3855). A whole-corpus pass beside it would fight it for the same
            small vault, so the press waits until the run settles.
        WAITING_ON_EARLIER: Only a single pressed stage answers this
            (:mod:`services.vault_pipeline_stage_now`): the stage reads what
            an earlier one writes, and that one has not finished.
    """

    NOT_CONNECTED = "vault_not_connected"
    VAULT_UNAVAILABLE = "vault_unavailable"
    PIPELINE_UNSUPPORTED = "pipeline_unsupported"
    ALREADY_RUNNING = "pipeline_already_running"
    SEED_RUN_ACTIVE = "seed_run_active"
    WAITING_ON_EARLIER = "stage_waiting_on_earlier"


async def _refusal_before_dialling(
    session: AsyncSession, client: CreekVaultPipelineClient, user_id: int
) -> RunNowRefusal | None:
    """The refusals this side can decide without asking the vault anything.

    The Seed-run check is here, before the handshake, so a vault a Seed run is
    easing off is not woken for a press that would be refused anyway (#3855).
    """
    if not reaches_a_vault(client):
        return RunNowRefusal.NOT_CONNECTED
    if await seed_run_sending(session, user_id):
        return RunNowRefusal.SEED_RUN_ACTIVE
    return None


async def vault_cannot_take_a_pass(
    session: AsyncSession, client: CreekVaultPipelineClient, user_id: int
) -> RunNowRefusal | None:
    """Why this account's vault can take no pass at all now, or ``None`` when it can.

    Everything short of "is one already going", which the whole-ladder press
    and a single stage's press read differently.
    """
    local = await _refusal_before_dialling(session, client, user_id)
    if local is not None:
        return local
    handshake = await client.handshake()
    if not handshake.available:
        return RunNowRefusal.VAULT_UNAVAILABLE
    if not client.supports(CreekCapability.PIPELINE):
        return RunNowRefusal.PIPELINE_UNSUPPORTED
    return None


async def _refusal(
    session: AsyncSession, client: CreekVaultPipelineClient, user_id: int
) -> RunNowRefusal | None:
    """Why this account's vault cannot take a pass now, or ``None`` when it can."""
    cannot = await vault_cannot_take_a_pass(session, client, user_id)
    if cannot is not None:
        return cannot
    if await pipeline_pass_in_flight(session, user_id):
        return RunNowRefusal.ALREADY_RUNNING
    return None


async def run_vault_pipeline_now(
    session: AsyncSession, client: CreekVaultPipelineClient, user_id: int
) -> RunNowRefusal | None:
    """Queue one ``on_demand`` pass for ``user_id``'s own vault, or say why not.

    ``None`` means the pass was handed to the durable pipeline. Keyless: no
    relayed provider key is read here, so none rides into the background.
    """
    async with hold_account(session, user_id):
        await ensure_account_live(session, user_id)
        refusal = await _refusal(session, client, user_id)
        if refusal is not None:
            return refusal
        await drive_vault_pipeline(
            session, client, user_id=user_id, trigger=VaultPipelineTrigger.ON_DEMAND
        )
    return None
