"""Record the pages a letter was shown, and let the letter go with any one of them (#4179).

A letter may retell an earlier page in any words, so no search of its text can
say which pages it leans on. A kept letter therefore records every journal page
it was read beside (:class:`~models.letter_source.LetterSource`), and
:func:`forget_letters_from` removes the letter once one of them is deleted or
made Intimate.
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from datetime import UTC, datetime
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, delete, select, update

from models.letter_source import LetterSource
from models.marginalia import Marginalia
from models.voice_draft_retraction import VoiceDraftRetraction, VoiceDraftRetractionState
from services.quotable_pages import quotable_pages


async def record_letter_sources(
    session: AsyncSession, note: Marginalia, entry_ids: Iterable[int]
) -> None:
    """Record the pages ``note``'s letter was shown, in place of any before; the caller commits."""
    marginalia_id = cast("int", note.id)
    await session.execute(
        delete(LetterSource).where(col(LetterSource.marginalia_id) == marginalia_id)
    )
    session.add_all(
        LetterSource(user_id=note.user_id, marginalia_id=marginalia_id, journal_entry_id=entry_id)
        for entry_id in sorted(entry_ids)
    )


async def record_quotable_sources(
    session: AsyncSession, note: Marginalia, entry_ids: Collection[int]
) -> bool:
    """Record the pages a vault's letter was shown, unless one may no longer be quoted.

    The vault read them while it wrote, so one may have been deleted or made
    Intimate since. ``False`` records nothing: that letter must not be kept. The
    caller commits.
    """
    held = await quotable_pages(session, user_id=note.user_id, entry_ids=entry_ids)
    if len(held) != len(entry_ids):
        return False
    await record_letter_sources(session, note, entry_ids)
    return True


async def forget_letters_from(session: AsyncSession, *, user_id: int, entry_id: int) -> None:
    """Remove every letter that was shown page ``entry_id``; the caller commits.

    The margin note stays, back at having no letter, so its writer can ask for
    a new one. A copy the letter has in a vault becomes an owed withdrawal, in
    this same transaction, for the background sweep to finish.
    """
    shown = await session.execute(
        select(LetterSource.marginalia_id).where(
            LetterSource.user_id == user_id, LetterSource.journal_entry_id == entry_id
        )
    )
    marginalia_ids = tuple(shown.scalars().all())
    if not marginalia_ids:
        return
    await session.execute(
        update(Marginalia)
        .where(col(Marginalia.user_id) == user_id, col(Marginalia.id).in_(marginalia_ids))
        .values(
            essay=None,
            essay_generated_at=None,
            essay_source=None,
            essay_own_key=None,
            essay_voice=None,
            essay_related=None,
        )
    )
    await session.execute(
        update(VoiceDraftRetraction)
        .where(
            col(VoiceDraftRetraction.user_id) == user_id,
            col(VoiceDraftRetraction.marginalia_id).in_(marginalia_ids),
            col(VoiceDraftRetraction.state) == VoiceDraftRetractionState.MIRROR_INTENT.value,
        )
        .values(
            state=VoiceDraftRetractionState.PENDING.value,
            next_attempt_at=None,
            updated_at=datetime.now(UTC),
        )
    )
    await session.execute(
        delete(LetterSource).where(col(LetterSource.marginalia_id).in_(marginalia_ids))
    )
