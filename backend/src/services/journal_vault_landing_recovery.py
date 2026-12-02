"""Reconcile dialled journal ingests whose continuation never did (#3905, #3918 review).

A budgeted journal save stamps its entry before dialling
(:mod:`services.journal_vault_landing`), and the save or its off-request
continuation clears the stamp once the answer is reconciled. A shutdown cancels
the continuation and the process exits, so a stamp can be left behind while
Creek still applies the write -- possibly after a withdrawal of the same entry.

The application's recovery loop (startup, then every tick) runs
:func:`resume_journal_vault_landings`. A stamp older than
:data:`~services.journal_vault_landing.LANDING_SETTLE` belongs to no running
continuation, and the ingest it records has had that long to be applied. Each is
reconciled under the same two locks as a save -- the account barrier outermost,
the entry's serializer innermost -- by
:func:`services.journal_vault_write.reconcile_unanswered_landing`: an entry that
is Intimate or deleted now is withdrawn again (idempotent), one that is still
live and eligible is sent again, and the stamp is cleared only after that. A
vault that cannot confirm the withdrawal leaves the durable marker or
``unconfirmed`` obligation the withdrawal sweep already retries.

Content-free logging: entry ids and counts only.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import CreekVaultClient
from domain.dates import ensure_aware
from models.journal_entry import JournalEntry
from services.account_egress_barrier import account_is_live, hold_account
from services.journal_vault_landing import LANDING_SETTLE
from services.journal_vault_write import reconcile_unanswered_landing
from services.voice_draft_privacy import journal_vault_mutations

logger = logging.getLogger(__name__)

#: Resolves the vault client one account's writes dial now.
VaultClientResolver = Callable[[AsyncSession, int], Awaitable[CreekVaultClient]]

#: The most stamps one pass reconciles; the rest wait for the next tick.
_BATCH: Final = 50

RESUMED_EVENT: Final = "journal_vault_landing_resumed"
SKIPPED_EVENT: Final = "journal_vault_landing_skipped"


@dataclass(frozen=True)
class _Landing:
    """One stamped entry: whose it is, and the latest stamp a pass may take."""

    user_id: int
    entry_id: int
    cutoff: datetime


async def resume_journal_vault_landings(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    *,
    now: datetime | None = None,
) -> None:
    """Reconcile every landing stamp older than the settle window, one entry at a time.

    The due stamps are read in one short transaction; each entry is then handled
    on its own session, so one slow vault holds no pooled connection for the
    others and one entry's fault never ends the pass.
    """
    cutoff = (now or datetime.now(UTC)) - LANDING_SETTLE
    async with factory() as session:
        due = await _due_landings(session, cutoff)
    for user_id, entry_id in due:
        await _resume_one(
            factory, resolve_client, _Landing(user_id=user_id, entry_id=entry_id, cutoff=cutoff)
        )
    if due:
        logger.info(RESUMED_EVENT, extra={"landing_count": len(due)})


async def _due_landings(session: AsyncSession, cutoff: datetime) -> tuple[tuple[int, int], ...]:
    """The ``(user_id, entry_id)`` of a bounded batch of stamps at or before ``cutoff``."""
    result = await session.execute(
        select(JournalEntry.user_id, JournalEntry.id)
        .where(
            col(JournalEntry.vault_landing_at).is_not(None),
            col(JournalEntry.vault_landing_at) <= cutoff,
        )
        .order_by(col(JournalEntry.vault_landing_at))
        .limit(_BATCH)
    )
    due = tuple((user_id, entry_id) for user_id, entry_id in result.all() if entry_id is not None)
    await session.commit()
    return due


async def _resume_one(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    landing: _Landing,
) -> None:
    """Reconcile one entry's stamp under the save's own two locks; log a fault content-free."""
    try:
        async with (
            factory() as session,
            hold_account(session, landing.user_id),
            journal_vault_mutations.hold(session, landing.entry_id),
        ):
            await _reconcile_if_still_due(session, resolve_client, landing)
    except (SQLAlchemyError, HTTPException, OSError):
        # The barrier refusing, the database failing, or the client failing to
        # resolve: the stamp stays for the next tick.
        logger.warning(SKIPPED_EVENT, extra={"entry_id": landing.entry_id})


async def _reconcile_if_still_due(
    session: AsyncSession, resolve_client: VaultClientResolver, landing: _Landing
) -> None:
    """Re-read the entry under the locks and reconcile it if its stamp is still due.

    A save that restamped it meanwhile owns the new stamp, and a continuation
    that cleared it already reconciled; either is left alone. A gone account is
    left too: its erasure owns every copy.
    """
    if not await account_is_live(session, landing.user_id):
        return
    entry = await _stamped_entry(session, landing)
    if entry is None or not _is_due(entry, landing.cutoff):
        await session.commit()
        return
    client = await resolve_client(session, landing.user_id)
    await reconcile_unanswered_landing(session, entry, client)


async def _stamped_entry(session: AsyncSession, landing: _Landing) -> JournalEntry | None:
    """The account's own entry, deleted or not, if its row still exists."""
    result = await session.execute(
        select(JournalEntry).where(
            col(JournalEntry.id) == landing.entry_id,
            col(JournalEntry.user_id) == landing.user_id,
        )
    )
    return result.scalars().first()


def _is_due(entry: JournalEntry, cutoff: datetime) -> bool:
    """Whether ``entry`` still carries a stamp at or before ``cutoff``."""
    stamped = entry.vault_landing_at
    return stamped is not None and ensure_aware(stamped) <= cutoff
