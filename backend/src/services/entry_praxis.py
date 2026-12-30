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
from schemas.vault_praxis import VaultPraxisListResponse, VaultPraxisPageResponse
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


async def _marks_of(session: AsyncSession, user_id: int, entry_id: int) -> frozenset[str] | None:
    """The marks on ``user_id``'s own entry; none for a private one, ``None`` when not theirs.

    The rollback ends the read, so no connection is held while the vault is asked.
    """
    found = await session.execute(
        select(JournalEntry.classification, JournalEntry.praxis_shown).where(
            col(JournalEntry.id) == entry_id,
            col(JournalEntry.user_id) == user_id,
            col(JournalEntry.deleted_at).is_(None),
        )
    )
    entry = found.first()
    await session.rollback()
    if entry is None:
        return None
    classification, marks = entry
    if tier_ceiling_for(classification) is VaultTierCeiling.INTIMATE:
        return frozenset()
    return frozenset(marks or [])


def _goes_with(
    page: VaultPraxisPageResponse, marks: frozenset[str], user_id: int, entry_id: int
) -> bool:
    """Whether a page was shown beside the entry, or was made from it."""
    if praxis_mark(user_id, page.praxis_type.value, page.title) in marks:
        return True
    return any(source.journal_entry_id == entry_id for source in page.sources)


def _narrowed(
    listing: VaultPraxisListResponse, pages: list[VaultPraxisPageResponse]
) -> VaultPraxisListResponse:
    """``listing`` with only ``pages``, its keyword-made count over those alone."""
    keyword_made = sum(
        "keyword" in (page.derivation.potential, page.derivation.cadence) for page in pages
    )
    return listing.model_copy(update={"pages": pages, "keyword_derived": keyword_made})


async def read_entry_praxis(
    session: AsyncSession, client: CreekVaultPipelineClient, *, user_id: int, entry_id: int
) -> VaultPraxisListResponse | None:
    """The praxis pages that go with one entry, as the vault holds them now.

    A vault that cannot list says why, exactly as the whole listing does. An
    entry with nothing to show asks no vault; ``None`` is an entry that is not
    ``user_id``'s own.
    """
    marks = await _marks_of(session, user_id, entry_id)
    if marks is None:
        return None
    if not marks:
        return _nothing_shown()
    listing = await read_praxis_pages(session, user_id, client)
    return _narrowed(
        listing, [page for page in listing.pages if _goes_with(page, marks, user_id, entry_id)]
    )
