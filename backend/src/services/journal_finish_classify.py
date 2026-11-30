"""Classify the one entry a writer just finished, and nothing else (#3859).

Until #3859 every journal save, autosaves included, ended by driving the vault's
pipeline: a whole-corpus LLM classification job, debounced to once per fifteen
minutes. Creek skipped the fragments it had already stamped, but it still walked
and parsed the whole corpus under the vault's content lock, and on a
shared-cpu-1x managed vault that held the lock and the CPU often enough to block
an upload (2026-11-29).

Now only an explicit Finish classifies, and only that entry. Creek 0.40 accepts
``journal_external_ids`` on ``POST /v1/classifications`` (Creek-Vault#2182), and
the entry's id is the ``external_id`` its journal write used. A vault that does
not list 0.40 is asked nothing: a Finish there classifies nothing rather than
the whole corpus. Whole-corpus classification stays where a person asked for it
("Try to fix now") or a bulk import occasioned it.

Best-effort, like the replication before it: the entry is already saved, so a
vault that refuses, sheds or does not answer within
:data:`FINISH_CLASSIFY_SECONDS` is logged by entry id and the Finish still
succeeds. Nothing here records a ``VaultPipelineRun``: a pass over one entry is
not an attempt at the corpus-wide stage, and must not hold the debounce of the
pass that is.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Final

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import (
    CreekCapabilityUnsupportedError,
    CreekVaultClient,
    CreekVaultError,
    VaultPipelineStage,
    VaultProviderKey,
    VaultTierCeiling,
    tier_ceiling_for,
)
from domain.vault_classification_scope import CreekVaultScopedClassifyClient
from models.journal_entry import JournalEntry
from services.vault_classification_key import classification_submit_key, relaying

logger = logging.getLogger(__name__)

#: How long a Finish waits for the vault to accept its scoped pass. The answer is
#: a ``202`` with a durable job id, so a healthy vault answers at once; this
#: bounds only a struggling one, the same five seconds a save gives replication.
FINISH_CLASSIFY_SECONDS: Final = 5.0

_SUBMITTED_EVENT: Final = "journal_finish_classify_submitted"
_UNSCOPED_VAULT_EVENT: Final = "journal_finish_classify_unsupported"
_FAILED_EVENT: Final = "journal_finish_classify_failed"


async def classify_finished_entry(
    session: AsyncSession, vault_client: CreekVaultClient, entry: JournalEntry
) -> None:
    """Ask the vault to classify ``entry``'s own fragments, once, and never raise.

    Nothing is sent for an unsaved entry, an Intimate one (it never reached the
    vault), or a client that cannot scope: one without
    :meth:`~domain.creek_vault.CreekVaultScopedClassifyClient.classify_journal_entries`,
    or whose vault refuses it as unsupported. The caller holds the account
    barrier; this commits before anything dials, so no pooled connection is held
    across the handshake or the pass.

    The writer's key is handled as at the pipeline's own classification
    admission (:func:`services.vault_classification_key.classification_submit_key`):
    a key this request relays is spent and retained for background passes, and
    a keyless Finish -- an off-request continuation included -- relays the
    account's stored copy when there is one.
    """
    if entry.id is None or tier_ceiling_for(entry.classification) is VaultTierCeiling.INTIMATE:
        return
    if not isinstance(vault_client, CreekVaultScopedClassifyClient):
        return
    entry_id, user_id = entry.id, entry.user_id
    await session.commit()
    stored = await _submit_key(session, vault_client, user_id)
    with relaying(stored):
        await _submit(vault_client, entry_id)


async def _submit_key(
    session: AsyncSession, vault_client: CreekVaultClient, user_id: int
) -> VaultProviderKey | None:
    """The stored key a keyless Finish relays, retaining a relayed one; ``None`` on a DB fault."""
    try:
        return await classification_submit_key(
            session, vault_client, user_id, VaultPipelineStage.CLASSIFY
        )
    except SQLAlchemyError:
        await session.rollback()
        return None


async def _submit(vault_client: CreekVaultScopedClassifyClient, entry_id: int) -> None:
    """Send the scoped pass under :data:`FINISH_CLASSIFY_SECONDS`, logging any failure by id."""
    try:
        async with asyncio.timeout(FINISH_CLASSIFY_SECONDS):
            await vault_client.classify_journal_entries((entry_id,))
    except CreekCapabilityUnsupportedError:
        logger.info(_UNSCOPED_VAULT_EVENT, extra={"entry_id": entry_id})
        return
    except (CreekVaultError, TimeoutError) as exc:
        logger.warning(_FAILED_EVENT, extra={"entry_id": entry_id, "error": type(exc).__name__})
        return
    logger.info(_SUBMITTED_EVENT, extra={"entry_id": entry_id})
