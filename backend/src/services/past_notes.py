"""Keep the past note a margin note draws on beside it, and let it go with its page (Creek 0.63).

A vault reflection may name one of the writer's own earlier notes
(:mod:`domain.vault_past_notes`). What the writer was shown -- its title, day
and the words it leans on -- is stored on the margin note as encrypted JSON, so
a reopened page says the same thing without another call to the vault.

Those words are a copy of another page. When that page is a journal entry here,
the margin note also records which one (``past_note_entry_id``), and
:func:`forget_past_note` removes both the moment the page is deleted or made
Intimate, so neither kind is ever quoted from another page's margin. A past note
the vault holds from somewhere else, such as an upload, names no entry.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping, Sequence
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select, update

from domain.privacy_tier import EGRESS_ELIGIBLE_TIERS, admits_egress
from domain.vault_past_notes import VaultPastNote
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia
from services.letter_sources import forget_letters_from


async def attach_past_notes(
    session: AsyncSession,
    rows: Sequence[Marginalia],
    *,
    user_id: int,
    notes: Mapping[str, VaultPastNote],
) -> None:
    """Stamp each margin note with the past note its passage draws on; the caller commits.

    ``notes`` is keyed by the passage a margin note is anchored to. A past note
    from a page of this journal is kept only while that page may be quoted:
    not deleted, not Intimate, and not being changed at this very moment. Such a
    page goes by the title it has here, which its writer may have changed since.
    """
    if not notes:
        return
    quotable = await _quotable(session, user_id=user_id, notes=notes.values())
    for row in rows:
        if row.anchor_text in notes:
            _keep(row, notes[row.anchor_text], quotable)


def _keep(row: Marginalia, note: VaultPastNote, quotable: Mapping[int, str | None]) -> None:
    """Keep ``note`` on ``row``, unless it is a page of this journal not in ``quotable``."""
    if note.entry_id is None:
        row.past_note = _encoded(note, note.title)
    elif note.entry_id in quotable:
        row.past_note = _encoded(note, quotable[note.entry_id])
        row.past_note_entry_id = note.entry_id


async def _quotable(
    session: AsyncSession, *, user_id: int, notes: Iterable[VaultPastNote]
) -> Mapping[int, str | None]:
    """The caller's own pages among ``notes`` that may be quoted now, with their titles.

    The rows are held against change until the caller commits, so a page deleted
    or made Intimate meanwhile finds the quote when it clears them. One already
    being changed is skipped rather than waited for: that change may be its
    deletion, and two reflections drawing on each other would wait forever.
    """
    entry_ids = {note.entry_id for note in notes if note.entry_id is not None}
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


def _encoded(note: VaultPastNote, title: str | None) -> str:
    """The JSON :class:`~schemas.marginalia.PastNoteResponse` reads back."""
    return json.dumps(
        {
            "title": title,
            "written_on": note.written_on.isoformat(),
            "relation": note.relation.value,
            "quote": note.quote,
        }
    )


async def forget_if_restricted(session: AsyncSession, entry: JournalEntry) -> None:
    """Forget ``entry`` as a past note once its tier says no other page may quote it."""
    if entry.id is not None and not admits_egress(entry.classification):
        await forget_past_note(session, user_id=entry.user_id, entry_id=entry.id)


async def forget_past_note(session: AsyncSession, *, user_id: int, entry_id: int) -> None:
    """Remove what other pages' margins keep of ``entry_id``; the caller commits.

    That is the words a margin note quotes from it, and any letter it was shown to.
    """
    await forget_letters_from(session, user_id=user_id, entry_id=entry_id)
    await session.execute(
        update(Marginalia)
        .where(col(Marginalia.user_id) == user_id, col(Marginalia.past_note_entry_id) == entry_id)
        .values(past_note=None, past_note_entry_id=None)
    )
