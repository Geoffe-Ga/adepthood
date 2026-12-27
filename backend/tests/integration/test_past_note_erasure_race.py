"""A page deleted while another page's margin is quoting it, on a real PostgreSQL.

A margin note may quote a past page (Creek 0.63). SQLite cannot prove that a
deletion racing that save leaves no copy behind: its row locks are no-ops. Here
they are real, and each test holds one side open while the other runs.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING, Final

import pytest
from sqlmodel import select

from domain.vault_past_notes import VaultPastNote, VaultPastNoteRelation
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia, MarginaliaKind, MarginaliaStatus
from services.letter_sources import record_quotable_sources
from services.past_notes import attach_past_notes, forget_past_note
from tests.helpers.feedback_triage import make_account

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from tests.integration.session_per_request import SessionPerRequest

pytestmark = pytest.mark.integration

_PASSAGE: Final = "the willow bent"
_BODY: Final = "I walked by the river and the willow bent."
# Long enough that an unblocked deletion would certainly have finished.
_HELD_SECONDS: Final = 0.5


async def _two_pages(session: AsyncSession) -> tuple[int, int, int]:
    """A writer, the page being reflected on, and the past page: their ids."""
    account = await make_account(session, "past_note_race@example.com")
    pages = [
        JournalEntry(
            user_id=account.user_id, sender="user", message=text, classification="personal"
        )
        for text in (_BODY, "I rested before the fall.")
    ]
    session.add_all(pages)
    await session.commit()
    entry_id, past_id = (page.id for page in pages)
    assert entry_id is not None
    assert past_id is not None
    return account.user_id, entry_id, past_id


async def _quote(session: AsyncSession, user_id: int, entry_id: int, past_id: int) -> None:
    """Save a margin note on ``entry_id`` quoting ``past_id``; the caller commits."""
    row = Marginalia(
        journal_entry_id=entry_id,
        user_id=user_id,
        kind=MarginaliaKind.SYMBOL,
        anchor_start=_BODY.index(_PASSAGE),
        anchor_end=_BODY.index(_PASSAGE) + len(_PASSAGE),
        anchor_text=_PASSAGE,
        note="You bent here before.",
        status=MarginaliaStatus.ACTIVE,
    )
    session.add(row)
    past = VaultPastNote(
        entry_id=past_id,
        title=None,
        written_on=date(2026, 3, 4),
        relation=VaultPastNoteRelation.SAME_PLACE,
        quote="I rested before the fall",
    )
    await attach_past_notes(session, [row], user_id=user_id, notes={_PASSAGE: past})


async def _delete(session: AsyncSession, user_id: int, past_id: int) -> None:
    """Delete the past page the way a confirmed deletion does; the caller commits."""
    page = await session.get_one(JournalEntry, past_id)
    page.deleted_at = datetime.now(UTC)
    session.add(page)
    await forget_past_note(session, user_id=user_id, entry_id=past_id)


async def _kept(session: AsyncSession) -> tuple[str | None, int | None]:
    """What the one margin note still holds of the past page."""
    note = (await session.execute(select(Marginalia))).scalar_one()
    return note.past_note, note.past_note_entry_id


@pytest.mark.asyncio
async def test_a_deletion_waits_for_a_quote_being_saved_and_then_removes_it(
    pair: SessionPerRequest,
) -> None:
    """The save came first, so the deletion must see its copy."""
    async with pair.factory() as session:
        user_id, entry_id, past_id = await _two_pages(session)
    async with pair.factory() as saving, pair.factory() as deleting:
        await _quote(saving, user_id, entry_id, past_id)

        async def _delete_and_commit() -> None:
            await _delete(deleting, user_id, past_id)
            await deleting.commit()

        deletion = asyncio.create_task(_delete_and_commit())
        done, _ = await asyncio.wait({deletion}, timeout=_HELD_SECONDS)
        assert not done, "the deletion did not wait for the quote being saved"
        await saving.commit()
        await deletion

    async with pair.factory() as session:
        assert await _kept(session) == (None, None)


@pytest.mark.asyncio
async def test_a_page_being_deleted_is_not_quoted_and_nobody_waits(
    pair: SessionPerRequest,
) -> None:
    """The deletion came first and has not committed: the note is saved without the quote."""
    async with pair.factory() as session:
        user_id, entry_id, past_id = await _two_pages(session)
    async with pair.factory() as deleting, pair.factory() as saving:
        await _delete(deleting, user_id, past_id)
        await _quote(saving, user_id, entry_id, past_id)
        await saving.commit()
        await deleting.commit()

    async with pair.factory() as session:
        assert await _kept(session) == (None, None)


async def _letter_note(session: AsyncSession, user_id: int, entry_id: int) -> int:
    """Leave one margin note on ``entry_id`` whose vault letter has just arrived."""
    note = Marginalia(
        journal_entry_id=entry_id,
        user_id=user_id,
        kind=MarginaliaKind.SYMBOL,
        anchor_start=0,
        anchor_end=6,
        anchor_text=_BODY[:6],
        note="You bent here before.",
        status=MarginaliaStatus.ACTIVE,
    )
    session.add(note)
    await session.commit()
    assert note.id is not None
    return note.id


@pytest.mark.asyncio
async def test_a_deletion_waits_for_a_letter_being_kept_and_then_removes_it(
    pair: SessionPerRequest,
) -> None:
    """A vault letter that was shown the page is found by the deletion that follows (#4180)."""
    async with pair.factory() as session:
        user_id, entry_id, past_id = await _two_pages(session)
        note_id = await _letter_note(session, user_id, entry_id)
    async with pair.factory() as keeping, pair.factory() as deleting:
        note = await keeping.get_one(Marginalia, note_id)
        assert await record_quotable_sources(keeping, note, {past_id})
        note.essay = "We rested before the fall, once."
        note.essay_generated_at = datetime.now(UTC)

        async def _delete_and_commit() -> None:
            await _delete(deleting, user_id, past_id)
            await deleting.commit()

        deletion = asyncio.create_task(_delete_and_commit())
        done, _ = await asyncio.wait({deletion}, timeout=_HELD_SECONDS)
        assert not done, "the deletion did not wait for the letter being kept"
        await keeping.commit()
        await deletion

    async with pair.factory() as session:
        assert (await session.get_one(Marginalia, note_id)).essay is None


@pytest.mark.asyncio
async def test_a_letter_shown_a_page_being_deleted_is_not_kept(pair: SessionPerRequest) -> None:
    """The deletion came first and has not committed: nobody waits, and nothing is recorded."""
    async with pair.factory() as session:
        user_id, entry_id, past_id = await _two_pages(session)
        note_id = await _letter_note(session, user_id, entry_id)
    async with pair.factory() as deleting, pair.factory() as keeping:
        await _delete(deleting, user_id, past_id)
        note = await keeping.get_one(Marginalia, note_id)
        assert not await record_quotable_sources(keeping, note, {past_id})
        await keeping.commit()
        await deleting.commit()
