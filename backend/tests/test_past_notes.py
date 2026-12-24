"""A margin note names the past note it draws on, and lets it go with that note's page.

Creek 0.63 (Creek-Vault#2288) returns, beside a margin note, the writer's own
earlier note it leans on. These tests run the whole route: what the vault named
is served and served again on a reopen, tied to this journal's own page when it
is one, and gone from every margin once that page is deleted or made Intimate.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import date
from http import HTTPStatus
from typing import Any, Final

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from dependencies.creek_vault import get_creek_vault_client, get_reflection_boundary
from domain.creek_vault import (
    CreekCapability,
    VaultJournalWithdrawResult,
    VaultReflection,
    VaultReflectionNote,
    VaultReflectionStatus,
    VaultTierCeiling,
)
from domain.vault_past_notes import VaultPastNote, VaultPastNoteRelation
from main import app
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia
from models.user import User
from services.reflection_boundary import ReflectionBoundary
from tests.support.reflecting_vault import DEFAULT_REFLECT_CAPABILITIES, ReflectingVaultClient
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_PAST_BODY: Final = "Last spring I rested before the fall, and nothing broke."
_BODY: Final = "I walked by the river and the willow bent without breaking."
_PASSAGE: Final = "the willow bent"
_QUOTE: Final = "I rested before the fall"
_EXPECTED: Final[dict[str, Any]] = {
    "title": "Low water",
    "written_on": "2026-03-04",
    "relation": "other_dosage",
    "quote": _QUOTE,
}


def _reflection(past_entry_id: int | None) -> VaultReflection:
    """One margin note leaning on the past note that is page ``past_entry_id``, if any."""
    past = VaultPastNote(
        entry_id=past_entry_id,
        title="Low water",
        written_on=date(2026, 3, 4),
        relation=VaultPastNoteRelation.OTHER_DOSAGE,
        quote=_QUOTE,
    )
    return VaultReflection(
        status=VaultReflectionStatus.OK,
        notes=(
            VaultReflectionNote(
                kind="symbol", quote=_PASSAGE, note="You bent here before.", past_note=past
            ),
        ),
        essay=None,
        essay_grounded=False,
        routed_tier=VaultTierCeiling.PERSONAL,
    )


@pytest_asyncio.fixture
async def writer(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[AsyncClient]:
    """A signed-in writer; whichever vault a test serves is the one that answers."""
    resp = await async_client.post(
        "/auth/signup", json={"email": "past@example.com", "password": _PASSWORD}
    )
    async_client.headers["Authorization"] = f"Bearer {resp.json()['token']}"
    bind_every_account_to_a_recorded_vault(monkeypatch)
    app.dependency_overrides[get_reflection_boundary] = lambda: ReflectionBoundary.VAULT_BOUND
    yield async_client
    app.dependency_overrides.pop(get_creek_vault_client, None)
    app.dependency_overrides.pop(get_reflection_boundary, None)


class _WithdrawingVault(ReflectingVaultClient):
    """A reflecting vault that also confirms every page it is asked to give up."""

    async def withdraw_journal_entry(
        self, _entry_id: int, _revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Confirm the withdrawal."""
        return VaultJournalWithdrawResult(withdrawn=True)


def _serve(past_entry_id: int | None = None) -> None:
    """Bind the writer to a vault whose reflections lean on page ``past_entry_id``."""
    vault = _WithdrawingVault(
        capabilities=DEFAULT_REFLECT_CAPABILITIES | {CreekCapability.JOURNAL_WITHDRAW},
        reflect_result=_reflection(past_entry_id),
    )
    app.dependency_overrides[get_creek_vault_client] = lambda: vault


async def _page(client: AsyncClient, body: str, title: str | None = None) -> int:
    """Write one Personal page and return its id."""
    resp = await client.post(
        "/journal/", json={"message": body, "title": title, "classification": "personal"}
    )
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"])


async def _reflect(client: AsyncClient, entry_id: int) -> dict[str, Any]:
    """Reflect on ``entry_id`` and return its one margin note."""
    resp = await client.post(f"/journal/{entry_id}/resonance")
    assert resp.status_code == HTTPStatus.OK, resp.text
    (note,) = resp.json()["marginalia"]
    return dict(note)


async def _reopened(client: AsyncClient, entry_id: int) -> dict[str, Any]:
    """The page's one margin note as a later visit reads it."""
    resp = await client.get(f"/journal/{entry_id}/marginalia")
    assert resp.status_code == HTTPStatus.OK, resp.text
    (note,) = resp.json()["items"] if isinstance(resp.json(), dict) else resp.json()
    return dict(note)


@pytest.mark.asyncio
async def test_a_margin_note_names_the_past_page_it_draws_on(
    writer: AsyncClient,
) -> None:
    """The answer and every later read carry the same past note and the page it is."""
    _serve()
    past_id = await _page(writer, _PAST_BODY, "Low water")
    entry_id = await _page(writer, _BODY)
    _serve(past_id)

    answered = await _reflect(writer, entry_id)
    reopened = await _reopened(writer, entry_id)

    for note in (answered, reopened):
        assert note["past_note"] == _EXPECTED
        assert note["past_note_entry_id"] == past_id


@pytest.mark.asyncio
@pytest.mark.parametrize("title", ["What the river taught", None])
async def test_a_page_of_this_journal_goes_by_the_title_it_has_here(
    writer: AsyncClient, title: str | None
) -> None:
    """Not by the vault's, which may be older or made up."""
    _serve()
    past_id = await _page(writer, _PAST_BODY, title)
    entry_id = await _page(writer, _BODY)
    _serve(past_id)

    note = await _reflect(writer, entry_id)

    assert note["past_note"] == _EXPECTED | {"title": title}


@pytest.mark.asyncio
async def test_a_past_note_from_elsewhere_names_no_page_here(writer: AsyncClient) -> None:
    """An upload the vault holds is quoted, with no journal page to open."""
    _serve()

    note = await _reflect(writer, await _page(writer, _BODY))

    assert note["past_note"] == _EXPECTED
    assert note["past_note_entry_id"] is None


@pytest.mark.asyncio
async def test_deleting_the_past_page_takes_its_words_out_of_the_margin(
    writer: AsyncClient,
) -> None:
    """The margin note stays; the deleted page's title, day and words do not."""
    _serve()
    past_id = await _page(writer, _PAST_BODY)
    entry_id = await _page(writer, _BODY)
    _serve(past_id)
    await _reflect(writer, entry_id)

    deleted = await writer.delete(f"/journal/{past_id}")

    assert deleted.status_code == HTTPStatus.NO_CONTENT
    note = await _reopened(writer, entry_id)
    assert note["note"] == "You bent here before."
    assert (note["past_note"], note["past_note_entry_id"]) == (None, None)


@pytest.mark.asyncio
async def test_making_the_past_page_intimate_takes_its_words_out_of_the_margin(
    writer: AsyncClient,
) -> None:
    """An Intimate page is quoted nowhere but on itself."""
    _serve()
    past_id = await _page(writer, _PAST_BODY)
    entry_id = await _page(writer, _BODY)
    _serve(past_id)
    await _reflect(writer, entry_id)

    changed = await writer.patch(f"/journal/{past_id}", json={"classification": "intimate"})

    assert changed.status_code == HTTPStatus.OK, changed.text
    note = await _reopened(writer, entry_id)
    assert (note["past_note"], note["past_note_entry_id"]) == (None, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["deleted", "intimate"])
async def test_a_page_already_gone_or_intimate_is_never_quoted(
    writer: AsyncClient, change: str
) -> None:
    """A vault still holding the copy cannot put it back in a margin."""
    _serve()
    past_id = await _page(writer, _PAST_BODY)
    entry_id = await _page(writer, _BODY)
    if change == "deleted":
        gone = await writer.delete(f"/journal/{past_id}")
    else:
        gone = await writer.patch(f"/journal/{past_id}", json={"classification": "intimate"})
    assert gone.is_success, gone.text
    _serve(past_id)

    note = await _reflect(writer, entry_id)

    assert note["note"] == "You bent here before."
    assert (note["past_note"], note["past_note_entry_id"]) == (None, None)


@pytest.mark.asyncio
async def test_forgetting_a_page_leaves_every_other_past_note_alone(
    writer: AsyncClient, db_session: AsyncSession
) -> None:
    """Only the margins that quote the deleted page change."""
    _serve()
    entry_id = await _page(writer, _BODY)
    await _reflect(writer, entry_id)
    unrelated = await _page(writer, _PAST_BODY)

    await writer.delete(f"/journal/{unrelated}")

    assert (await _reopened(writer, entry_id))["past_note"] == _EXPECTED
    stored = await db_session.scalar(select(Marginalia.past_note))
    assert stored is not None


@pytest.mark.asyncio
async def test_another_writers_page_is_never_named(
    writer: AsyncClient, db_session: AsyncSession
) -> None:
    """A vault naming a page that is not the caller's gets no quote kept."""
    _serve()
    stranger = User(email="stranger@example.com", password_hash="x")  # pragma: allowlist secret
    db_session.add(stranger)
    await db_session.flush()
    page = JournalEntry(user_id=stranger.id, sender="user", message=_PAST_BODY)
    db_session.add(page)
    await db_session.commit()
    entry_id = await _page(writer, _BODY)
    _serve(page.id)

    note = await _reflect(writer, entry_id)

    assert (note["past_note"], note["past_note_entry_id"]) == (None, None)
