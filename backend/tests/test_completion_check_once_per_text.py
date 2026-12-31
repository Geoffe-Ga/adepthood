"""Finishing an entry checks its words for completed habits once (#4160).

The app asks on every Finish, and each check that dials spends a model call. These
pin that the same words are read once whoever asked first, and that an edit, a
failed check or an edit made while the model was reading is still owed one.
"""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Any

import pytest
from sqlmodel import col, select, update

from models.journal_entry import JournalEntry
from services import marginalia as marginalia_service
from services.botmason import LLMProviderError, LLMResponse
from tests.test_completion_detection_endpoint import (
    _create_entry,
    _fake,
    _seed_habit,
    _signup,
    _user_id,
)

if TYPE_CHECKING:
    from httpx import AsyncClient
    from sqlalchemy.ext.asyncio import AsyncSession

_WORDS = "I meditated before breakfast."
_NO_MATCH: list[dict[str, Any]] = []


async def _entry(
    client: AsyncClient, session: AsyncSession, name: str
) -> tuple[dict[str, str], int]:
    """A signed-up writer with one tracked habit and one entry."""
    headers = await _signup(client, name)
    await _seed_habit(session, await _user_id(session, name))
    return headers, await _create_entry(client, headers, body=_WORDS)


async def _check(client: AsyncClient, headers: dict[str, str], entry_id: int) -> dict[str, Any]:
    """What the app asks when the writer finishes the entry."""
    response = await client.post(f"/journal/{entry_id}/suggestions/detect", headers=headers)
    assert response.status_code == HTTPStatus.OK, response.text
    answer: dict[str, Any] = response.json()
    return answer


@pytest.mark.asyncio
async def test_the_same_words_are_read_once(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The second Finish answers checked, with nothing new and no call spent."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls)
    headers, entry_id = await _entry(async_client, db_session, "finish-twice")

    first = await _check(async_client, headers, entry_id)
    second = await _check(async_client, headers, entry_id)

    assert first == second == {"items": [], "checked": True}
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_edited_words_are_read_again(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """What was not there the first time may be there now."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls)
    headers, entry_id = await _entry(async_client, db_session, "finish-edited")
    await _check(async_client, headers, entry_id)

    edited = await async_client.patch(
        f"/journal/{entry_id}",
        json={"message": f"{_WORDS} Then again at dusk.", "status": "finished"},
        headers=headers,
    )
    assert edited.status_code == HTTPStatus.OK
    await _check(async_client, headers, entry_id)

    assert len(calls) == 2
    assert "again at dusk" in calls[1]


@pytest.mark.asyncio
async def test_a_new_title_alone_is_not_new_words(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The check never reads the title, so changing it owes nothing."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls)
    headers, entry_id = await _entry(async_client, db_session, "finish-retitled")
    await _check(async_client, headers, entry_id)

    await async_client.patch(f"/journal/{entry_id}", json={"title": "Dawn"}, headers=headers)
    await _check(async_client, headers, entry_id)

    assert len(calls) == 1


@pytest.mark.asyncio
async def test_a_reflections_own_check_counts(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A draft reflected on and then finished is not checked a second time."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls, provider="openai")
    headers, entry_id = await _entry(async_client, db_session, "reflect-then-finish")

    reflected = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert reflected.status_code == HTTPStatus.OK
    finished = await _check(async_client, headers, entry_id)

    assert finished == {"items": [], "checked": True}
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_a_reflection_after_a_finish_finds_a_habit_added_since(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A reflection was asked for, so it looks again; what is already offered is not repeated."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls, provider="openai")
    headers, entry_id = await _entry(async_client, db_session, "finish-then-reflect")
    await _check(async_client, headers, entry_id)
    await _seed_habit(db_session, await _user_id(db_session, "finish-then-reflect"), "Breakfast")

    _fake(
        monkeypatch,
        hits=[{"index": 1, "quote": "before breakfast"}],
        detection_calls=calls,
        provider="openai",
    )
    reflected = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert reflected.status_code == HTTPStatus.OK
    assert [s["anchor_text"] for s in reflected.json()["suggestions"]] == ["before breakfast"]
    assert len(calls) == 2
    assert "Breakfast" in calls[1]


@pytest.mark.asyncio
async def test_a_check_that_failed_is_still_owed(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Nothing was read, so the next Finish asks again."""
    headers, entry_id = await _entry(async_client, db_session, "finish-failed")
    _fake(monkeypatch, hits=_NO_MATCH, detection_error=LLMProviderError("down"))
    assert (await _check(async_client, headers, entry_id))["checked"] is False

    _fake(monkeypatch, hits=[{"index": 0, "quote": "I meditated"}])
    answer = await _check(async_client, headers, entry_id)

    assert answer["checked"] is True
    assert [item["anchor_text"] for item in answer["items"]] == ["I meditated"]


@pytest.mark.asyncio
async def test_words_changed_while_the_model_read_are_still_owed(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The note names the words that were sent, not the ones the row holds by then."""
    calls: list[str] = []
    _fake(monkeypatch, hits=_NO_MATCH, detection_calls=calls)
    headers, entry_id = await _entry(async_client, db_session, "finish-raced")
    answer = marginalia_service.generate_response

    async def _edited_meanwhile(*args: object, **kwargs: object) -> LLMResponse:
        response = await answer(*args, **kwargs)  # type: ignore[arg-type]
        await db_session.execute(
            update(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .values(content_version=JournalEntry.content_version + 1)
        )
        await db_session.commit()
        return response

    monkeypatch.setattr(marginalia_service, "generate_response", _edited_meanwhile)
    await _check(async_client, headers, entry_id)
    monkeypatch.setattr(marginalia_service, "generate_response", answer)
    await _check(async_client, headers, entry_id)

    assert len(calls) == 2


@pytest.mark.asyncio
async def test_being_checked_is_not_being_edited(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The entry keeps its last-edited time and the version its vault copy is held to."""
    _fake(monkeypatch, hits=_NO_MATCH)
    headers, entry_id = await _entry(async_client, db_session, "finish-untouched")

    async def _stamps() -> tuple[object, int, int | None]:
        row = await db_session.execute(
            select(
                col(JournalEntry.updated_at),
                col(JournalEntry.content_version),
                col(JournalEntry.completions_checked_version),
            ).where(col(JournalEntry.id) == entry_id)
        )
        updated_at, version, checked = row.one()
        return updated_at, version, checked

    before = await _stamps()
    await _check(async_client, headers, entry_id)

    assert before[2] is None
    assert await _stamps() == (before[0], before[1], before[1])
