"""Which praxis pages were shown beside a journal entry, kept with the entry (#4210).

A resonance pass names up to three of the writer's own praxis pages. They used
to be in that one answer only, so they were gone when the entry was reopened.

**No words are kept.** A page's title is a sentence from some other note, and
deleting that note must leave nothing of it here. So what is kept is a mark: a
digest of the account, the page's kind and its title. Reading them back asks the
vault for its pages and keeps the ones whose mark is on the entry. A page that
is gone from the vault, or that the owner renamed, is simply not shown.

The marks are stored encrypted, as everything derived from writing is.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterable
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select, update

from domain.creek_vault import (
    CreekVaultPipelineClient,
    VaultRelatedPraxis,
    VaultTierCeiling,
    tier_ceiling_for,
)
from models.journal_entry import JournalEntry
from schemas.vault_pipeline import VaultStatusReach
from schemas.vault_praxis import VaultPraxisListResponse
from services.vault_praxis_pages import read_praxis_pages

#: How many pages one entry keeps: four passes' worth, the newest first.
MARKS_KEPT: Final = 12

_SEPARATOR: Final = "\x1f"


def praxis_mark(user_id: int, praxis_type: str, title: str) -> str:
    """The digest that says one of ``user_id``'s praxis pages was shown."""
    named = _SEPARATOR.join((str(user_id), praxis_type, title))
    return hashlib.sha256(named.encode()).hexdigest()


async def keep_shown_praxis(
    session: AsyncSession, *, user_id: int, entry_id: int, praxis: Iterable[VaultRelatedPraxis]
) -> None:
    """Stage the marks of the pages just shown beside an entry; the caller commits.

    The entry's own ``updated_at`` is left as it was: the writer changed nothing.
    """
    shown = [praxis_mark(user_id, page.praxis_type.value, page.title) for page in praxis]
    if not shown:
        return
    mine = (col(JournalEntry.id) == entry_id, col(JournalEntry.user_id) == user_id)
    held = (await session.execute(select(JournalEntry.praxis_shown).where(*mine))).scalar() or []
    marks = list(dict.fromkeys([*shown, *held]))[:MARKS_KEPT]
    await session.execute(
        update(JournalEntry)
        .where(*mine)
        .values(praxis_shown=marks, updated_at=JournalEntry.updated_at)
    )


def _nothing_shown() -> VaultPraxisListResponse:
    """The answer for an entry no page was shown beside; the vault is not asked."""
    return VaultPraxisListResponse(
        vault_status=VaultStatusReach.OK,
        vault_unreachable=False,
        vault_waking=False,
        vault_answered=False,
        pages=[],
        keyword_derived=0,
    )


async def own_live_entry(session: AsyncSession, user_id: int, entry_id: int) -> JournalEntry | None:
    """``user_id``'s own entry, or ``None`` when it is not theirs or is deleted."""
    found = await session.execute(
        select(JournalEntry).where(
            JournalEntry.id == entry_id,
            JournalEntry.user_id == user_id,
            col(JournalEntry.deleted_at).is_(None),
        )
    )
    return found.scalars().first()


async def read_entry_praxis(
    session: AsyncSession, client: CreekVaultPipelineClient, entry: JournalEntry
) -> VaultPraxisListResponse:
    """The praxis pages that go with ``entry``, as the vault holds them now.

    Those shown beside it, and those made from it. A vault that cannot list says
    why, exactly as the whole listing does. A private entry shows none.
    """
    marks = frozenset(entry.praxis_shown or [])
    if not marks or tier_ceiling_for(entry.classification) is VaultTierCeiling.INTIMATE:
        return _nothing_shown()
    user_id, entry_id = entry.user_id, entry.id
    listing = await read_praxis_pages(session, user_id, client)
    pages = [
        page
        for page in listing.pages
        if praxis_mark(user_id, page.praxis_type.value, page.title) in marks
        or any(source.journal_entry_id == entry_id for source in page.sources)
    ]
    keyword_made = sum(
        "keyword" in (page.derivation.potential, page.derivation.cadence) for page in pages
    )
    return listing.model_copy(update={"pages": pages, "keyword_derived": keyword_made})
