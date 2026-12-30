"""A letter is read beside the writer's earlier pages, and goes when one of them does (#4179).

These run the whole route with a fake provider: what reaches it, which pages are
recorded with the letter it writes, and that deleting such a page, or making it
Intimate, removes the letter wherever it is.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http import HTTPStatus
from types import SimpleNamespace
from typing import Any, Final, cast
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.letter_prompt import CAREFUL_LETTER
from models.journal_entry import JournalClassification, JournalEntry
from models.letter_source import LetterSource
from models.marginalia import Marginalia, MarginaliaKind
from models.voice_draft_retraction import VoiceDraftRetraction, VoiceDraftRetractionState
from routers import journal as journal_router
from routers.journal import _mirror_cached_essay
from services import marginalia as marginalia_service
from services.botmason import LLMResponse
from services.letter_sources import forget_letters_from, record_letter_sources
from tests.support.fake_llm import real_provider_response

_BODY: Final = "Signed up for the choir, the allotment and two night classes this week."
_EARLIER: Final = "Four new projects in spring, and by May I was in bed at noon."
_DISTRESSED: Final = "I want to kill myself tonight."
_LETTER: Final = "The last time we said yes to everything, May was the bill."


@dataclass
class _Provider:
    """Answers every letter the same way and keeps what it was asked."""

    text: str = _LETTER
    asked: list[tuple[str, str]] = field(default_factory=list)

    async def __call__(
        self, prompt: str, _history: object, *, system_prompt: str, api_key: object
    ) -> LLMResponse:
        """Record one ask and answer it."""
        del api_key
        self.asked.append((system_prompt, prompt))
        return real_provider_response(self.text)


@dataclass(frozen=True)
class _Writer:
    """A signed-in writer and the provider that writes to them."""

    client: AsyncClient
    session: AsyncSession
    user_id: int
    provider: _Provider

    async def page(self, body: str) -> int:
        """Keep one Personal page."""
        entry = JournalEntry(sender="user", user_id=self.user_id, message=body)
        self.session.add(entry)
        await self.session.commit()
        return cast("int", entry.id)

    async def note_on(self, entry_id: int) -> int:
        """Leave one margin note, with no letter yet, on a page."""
        note = Marginalia(
            journal_entry_id=entry_id,
            user_id=self.user_id,
            kind=MarginaliaKind.THEME,
            anchor_start=0,
            anchor_end=9,
            anchor_text="Signed up",
            note="Three yeses in one breath.",
        )
        self.session.add(note)
        await self.session.commit()
        return cast("int", note.id)

    async def letter(self, note_id: int) -> str | None:
        """Ask for the note's letter."""
        resp = await self.client.post(
            f"/journal/marginalia/{note_id}/essay", json={"price_acknowledged": True}
        )
        assert resp.status_code == HTTPStatus.OK, resp.text
        return cast("str | None", resp.json()["essay"])

    async def stored(self, note_id: int) -> Marginalia:
        """The note as the database holds it now."""
        note = await self.session.get(Marginalia, note_id, populate_existing=True)
        assert note is not None
        return note

    async def sources(self, note_id: int) -> set[int]:
        """The pages recorded with the note's letter."""
        rows = await self.session.execute(
            select(LetterSource.journal_entry_id).where(LetterSource.marginalia_id == note_id)
        )
        return set(rows.scalars().all())


@pytest_asyncio.fixture
async def writer(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[_Writer]:
    """One signed-in writer with no vault, answered by a fake provider."""
    resp = await async_client.post(
        "/auth/signup",
        json={
            "email": "adept@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    payload: dict[str, Any] = resp.json()
    async_client.headers["Authorization"] = f"Bearer {payload['token']}"
    provider = _Provider()
    monkeypatch.setattr(marginalia_service, "generate_response", provider)
    yield _Writer(async_client, db_session, int(payload["user_id"]), provider)


@pytest.mark.asyncio
async def test_a_letter_is_read_beside_earlier_pages_and_the_map(writer: _Writer) -> None:
    """The provider sees the earlier page as the writer's, and the map as the task's."""
    earlier = await writer.page(_EARLIER)
    note_id = await writer.note_on(await writer.page(_BODY))

    assert await writer.letter(note_id) == _LETTER

    ((system, user),) = writer.provider.asked
    assert "Whole Adept" in system
    assert "medicine Commitment" in system
    assert _EARLIER in user
    assert _EARLIER not in system
    assert await writer.sources(note_id) == {earlier}


@pytest.mark.asyncio
async def test_a_page_in_distress_is_read_beside_nothing(writer: _Writer) -> None:
    """A flagged page still gets its letter: a careful one, with no lesson and no past."""
    await writer.page(_EARLIER)
    note_id = await writer.note_on(await writer.page(_DISTRESSED))

    assert await writer.letter(note_id) == _LETTER

    ((system, user),) = writer.provider.asked
    assert CAREFUL_LETTER in system
    assert "medicine Commitment" not in system
    assert _EARLIER not in user
    assert await writer.sources(note_id) == set()


@pytest.mark.asyncio
async def test_a_refused_completion_records_no_page(writer: _Writer) -> None:
    """No letter was kept, so there is nothing for a page to take with it."""
    await writer.page(_EARLIER)
    note_id = await writer.note_on(await writer.page(_BODY))
    writer.provider.text = "  "

    assert await writer.letter(note_id) is None
    assert await writer.sources(note_id) == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["delete", "intimate"])
async def test_a_letter_goes_with_a_page_it_was_shown(writer: _Writer, how: str) -> None:
    """Deleting the page, or making it Intimate, takes the letter; the note can ask again."""
    earlier = await writer.page(_EARLIER)
    note_id = await writer.note_on(await writer.page(_BODY))
    await writer.letter(note_id)

    if how == "delete":
        gone = await writer.client.delete(f"/journal/{earlier}")
    else:
        gone = await writer.client.patch(
            f"/journal/{earlier}", json={"classification": JournalClassification.INTIMATE.value}
        )
    assert gone.is_success, gone.text

    note = await writer.stored(note_id)
    assert (note.essay, note.essay_generated_at, note.essay_source) == (None, None, None)
    assert note.essay_own_key is None
    assert note.note == "Three yeses in one breath."
    assert await writer.sources(note_id) == set()

    assert await writer.letter(note_id) == _LETTER
    assert _EARLIER not in writer.provider.asked[-1][1]


@pytest.mark.asyncio
async def test_another_page_going_leaves_the_letter(writer: _Writer) -> None:
    """Only a page the letter was shown takes it."""
    await writer.page(_EARLIER)
    note_id = await writer.note_on(await writer.page(_BODY))
    await writer.letter(note_id)
    later = await writer.page("A quiet day.")

    assert (await writer.client.delete(f"/journal/{later}")).is_success
    assert (await writer.stored(note_id)).essay == _LETTER


@pytest.mark.asyncio
async def test_a_removed_letter_owes_the_withdrawal_of_its_vault_copy(writer: _Writer) -> None:
    """A mirrored letter's offer turns into an owed withdrawal in the same transaction."""
    earlier = await writer.page(_EARLIER)
    entry_id = await writer.page(_BODY)
    note_id = await writer.note_on(entry_id)
    await writer.letter(note_id)
    offers = {
        note_id: VoiceDraftRetractionState.MIRROR_INTENT,
        note_id + 1: VoiceDraftRetractionState.MIRROR_INTENT,
    }
    writer.session.add_all(
        VoiceDraftRetraction(
            user_id=writer.user_id, journal_entry_id=entry_id, marginalia_id=marginalia_id
        )
        for marginalia_id in offers
    )
    await writer.session.commit()

    await forget_letters_from(writer.session, user_id=writer.user_id, entry_id=earlier)
    await writer.session.commit()

    rows = await writer.session.execute(
        select(VoiceDraftRetraction.marginalia_id, VoiceDraftRetraction.state).order_by(
            col(VoiceDraftRetraction.marginalia_id)
        )
    )
    assert [tuple(row) for row in rows] == [
        (note_id, VoiceDraftRetractionState.PENDING.value),
        (note_id + 1, VoiceDraftRetractionState.MIRROR_INTENT.value),
    ]


@pytest.mark.asyncio
async def test_a_new_letter_replaces_the_pages_of_the_last(writer: _Writer) -> None:
    """The record is of the letter there is now, not of every letter there ever was."""
    first, second = await writer.page(_EARLIER), await writer.page("A second page.")
    note_id = await writer.note_on(await writer.page(_BODY))
    note = await writer.stored(note_id)

    await record_letter_sources(writer.session, note, {first})
    await record_letter_sources(writer.session, note, {second})
    await writer.session.commit()

    assert await writer.sources(note_id) == {second}


@pytest.mark.asyncio
async def test_a_letter_removed_before_its_mirror_is_never_sent(
    writer: _Writer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A page can go between keeping a letter and mirroring it; the words must not follow."""
    entry_id = await writer.page(_BODY)
    note = await writer.stored(await writer.note_on(entry_id))
    entry = await writer.session.get(JournalEntry, entry_id)
    assert entry is not None
    mirror = AsyncMock()
    monkeypatch.setattr(journal_router, "mirror_recorded_voice_draft", mirror)
    clients = cast("Any", SimpleNamespace(vault_client=None))

    await _mirror_cached_essay(
        writer.session, entry=entry, cached=note, essay=_LETTER, clients=clients
    )
    mirror.assert_not_awaited()

    note.essay, note.essay_generated_at = _LETTER, datetime.now(UTC)
    await writer.session.commit()
    await _mirror_cached_essay(
        writer.session, entry=entry, cached=note, essay=_LETTER, clients=clients
    )
    mirror.assert_awaited_once()
