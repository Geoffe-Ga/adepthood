"""Withdraw a copy a cut-short ingest may have landed after its entry left the vault (#3905).

A journal save that outlasts its foreground budget (#3856) hands its in-flight
ingest to an off-request continuation rather than cancelling it. Creek applies
an ingest it has received whether or not the caller is still waiting -- its
``/v1`` write thread runs with ``abandon_on_cancel=False`` and then waits,
unordered, for the journal mutation lock that a withdrawal also takes -- and it
keeps no version or tombstone that would refuse an ingest older than a
withdrawal. So a move to Intimate or a deletion that ran while that ingest was
in flight may have been applied *before* it, and the copy it confirmed absent
can reappear.

The continuation waits for that ingest's answer first, so by the time it
reaches here Creek has finished with it. If the entry may no longer hold a
copy, the copy is withdrawn again: a withdrawal sent now is ordered after the
late landing. The durable marker the earlier withdrawal cleared is restored
first, so a vault that cannot confirm leaves work the background sweep picks
up rather than a silent copy: the entry's own marker while the page is live,
an ``unconfirmed`` obligation once it is deleted.
"""

from __future__ import annotations

import logging
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import CreekVaultClient
from models.journal_entry import JournalEntry
from models.journal_withdrawal_obligation import JournalWithdrawalState
from services.creek_vault_withdraw import (
    CopyBinding,
    withdraw_journal_copy,
    withdraw_unconfirmed_copy,
)
from services.journal_withdrawal_obligation import record_obligation, settle_confirmed

logger = logging.getLogger(__name__)

#: A late copy whose withdrawal the vault did not confirm; its marker stays for
#: the background sweep. Content-free: the entry's id only.
LATE_COPY_OWED_EVENT: Final = "journal_vault_late_copy_withdrawal_owed"


async def withdraw_late_copy(
    session: AsyncSession,
    entry: JournalEntry,
    client: CreekVaultClient,
    *,
    sent_to: str | None,
    current: str | None,
) -> None:
    """Withdraw ``entry``'s copy from ``sent_to``, the vault its late ingest was dialled at.

    ``current`` is the destination the caller resolved for the vault ``client``
    dials. Called under the account barrier and the entry's serializer, after
    that ingest answered, for an entry that is Intimate or deleted now. Never
    raises a vault error: an unconfirmed withdrawal leaves its durable record
    behind.
    """
    if entry.deleted_at is None:
        await _withdraw_from_live_page(session, entry, client, sent_to=sent_to, current=current)
    else:
        await _withdraw_from_deleted_page(session, entry, client, sent_to=sent_to, current=current)


async def _withdraw_from_live_page(
    session: AsyncSession,
    entry: JournalEntry,
    client: CreekVaultClient,
    *,
    sent_to: str | None,
    current: str | None,
) -> None:
    """Re-mark the page as holding a copy at ``sent_to``, then withdraw it. Commits.

    A marker still present -- an earlier withdrawal that never confirmed -- is
    already the right record and is kept as it is.
    """
    if entry.vault_ref is None and entry.vault_destination is None:
        entry.vault_destination = sent_to
        session.add(entry)
        await session.commit()
    if not await withdraw_journal_copy(session, entry, client, destination=current):
        logger.info(LATE_COPY_OWED_EVENT, extra={"entry_id": entry.id})


async def _withdraw_from_deleted_page(
    session: AsyncSession,
    entry: JournalEntry,
    client: CreekVaultClient,
    *,
    sent_to: str | None,
    current: str | None,
) -> None:
    """Owe the deleted page's copy as ``unconfirmed``, then try to settle it. Commits."""
    if entry.id is None:
        raise RuntimeError("a persisted journal entry is required")
    await record_obligation(
        session,
        user_id=entry.user_id,
        entry_id=entry.id,
        state=JournalWithdrawalState.UNCONFIRMED,
        destination=sent_to,
    )
    await session.commit()
    binding = CopyBinding(entry_id=entry.id, recorded=sent_to, current=current)
    if not await withdraw_unconfirmed_copy(session, entry, client, binding=binding):
        logger.info(LATE_COPY_OWED_EVENT, extra={"entry_id": entry.id})
        return
    await settle_confirmed(session, user_id=entry.user_id, entry_id=entry.id)
    await session.commit()
