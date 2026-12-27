"""Which of a writer's pages another page may still quote, held until that is stored.

What is kept from an earlier page -- the words a margin note copies, or a letter
that may retell it -- arrives from a model that read the page some time ago. In
between, its writer may have deleted it or made it Intimate.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.privacy_tier import EGRESS_ELIGIBLE_TIERS
from models.journal_entry import JournalEntry


async def quotable_pages(
    session: AsyncSession, *, user_id: int, entry_ids: Collection[int]
) -> Mapping[int, str | None]:
    """The caller's own pages among ``entry_ids`` that may be quoted now, with their titles.

    The rows are held against change until the caller commits, so a page deleted
    or made Intimate meanwhile finds what was kept when it clears it. One already
    being changed is skipped rather than waited for: that change may be its
    deletion, and two replies drawing on each other's pages would wait forever.
    """
    if not entry_ids:
        return {}
    rows = await session.execute(
        select(JournalEntry.id, JournalEntry.title)
        .where(
            JournalEntry.user_id == user_id,
            col(JournalEntry.id).in_(entry_ids),
            col(JournalEntry.deleted_at).is_(None),
            col(JournalEntry.classification).in_(EGRESS_ELIGIBLE_TIERS),
        )
        .with_for_update(read=True, skip_locked=True)
    )
    return {cast("int", entry_id): title for entry_id, title in rows}
