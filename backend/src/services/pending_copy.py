"""Say, whenever an Intimate page is opened, whether a copy of its words may remain (#3060).

Choosing Intimate answers 503 while a vault has not confirmed a copy gone, and
the page says so. That answer is given once. Opened again later, the page read
like one whose every copy was gone, though the background sweep might still be
trying. This asks the same records that answer was made from, so the page can go
on saying it for as long as it is true.

Reads only. It dials no vault, starts no withdrawal, and names a copy only by
where it is relative to the vault connected now.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from dependencies.creek_vault import resolve_creek_vault_client, resolved_vault_destination
from domain.privacy_tier import admits_egress
from services.journal_withdrawal_obligation import CopyLocation, holds_owed_copy, locate_owed_copy
from services.review_withholding import review_still_owing

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from models.journal_entry import JournalEntry


async def pending_copy_location(session: AsyncSession, entry: JournalEntry) -> CopyLocation | None:
    """Where an unconfirmed copy of ``entry``'s words may be; ``None`` when none is owed.

    Only a page that may not be sent owes one: a copy of any other page is where
    the writer put it. The page's own copy is answered for first, then that of a
    review quoting it, the order the change itself answers in.
    """
    if admits_egress(entry.classification):
        return None
    owing = (
        entry if await holds_owed_copy(session, entry) else await review_still_owing(session, entry)
    )
    if owing is None:
        return None
    client = await resolve_creek_vault_client(session, entry.user_id)
    destination = await resolved_vault_destination(session, entry.user_id)
    return await locate_owed_copy(session, owing, destination, client)
