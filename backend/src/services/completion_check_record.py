"""Which text of an entry was already checked for completed habits and practices (#4160).

Finishing an entry checks it, and each check spends one small model call, on the
writer's own key when they have one. ``JournalEntry.completions_checked_version``
notes the ``content_version`` that a check read, so finishing the same words again,
or after a reflection already checked them, asks nobody. An edit moves the version
on and the new words are checked. A reflection the writer asks for reads the page
afresh whatever this says: it was asked for, and a habit may be newer than the note.
Content-free: a number.
"""

from __future__ import annotations

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from models.journal_entry import JournalEntry


def already_checked(entry: JournalEntry) -> bool:
    """Whether a finished check has read the entry's current words."""
    return entry.completions_checked_version == entry.content_version


async def record_checked_version(session: AsyncSession, entry_id: int, version: int | None) -> None:
    """Note that a check read ``version`` of the entry. ``None`` notes nothing. Does not commit.

    ``version`` is the one read with the words that were sent, never the row's
    current one: an edit saved while the model was reading leaves the row ahead
    of the note, so the edited words are still checked. ``updated_at`` keeps its
    value, since being checked is not being edited.
    """
    if version is None:
        return
    await session.execute(
        update(JournalEntry)
        .where(col(JournalEntry.id) == entry_id)
        .values(completions_checked_version=version, updated_at=col(JournalEntry.updated_at))
        .execution_options(synchronize_session=False)
    )
