"""A vault that lists 0.67 is told more, and names the pages its letter was shown (#4180).

The first half drives the HTTP client against a scripted vault: who is sent the
Course, the entry's id and the careful flag, and how the answer is read. The
second runs the letter route: the pages are recorded with the letter, and the
letter goes with them.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import replace
from http import HTTPStatus
from pathlib import Path
from typing import Final

import httpx
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from curriculum import WavelengthPhase
from dependencies.creek_vault import get_creek_vault_client, get_reflection_boundary
from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekVaultPayloadError,
    VaultLetter,
    VaultLetterRequest,
    VaultTierCeiling,
)
from domain.frequencies import Frequency
from domain.vault_letter_beside import (
    LETTER_BESIDE_SINCE_MINOR,
    CoursePiece,
    VaultLetterBeside,
)
from main import app
from models.journal_entry import JournalClassification, JournalEntry
from models.letter_source import LetterSource
from models.marginalia import Marginalia
from models.voice_draft_retraction import VoiceDraftRetraction, VoiceDraftRetractionState
from services.course_lens import course_pieces
from services.creek_vault_client import HttpCreekVaultClient
from services.reflection_boundary import REFLECTION_SOURCE_UNAVAILABLE, ReflectionBoundary
from tests.test_vault_written_letters import (
    _VAULT_LETTER,
    _ask,
    _LetterVault,
    _seed_note,
    _signup,
    _spent,
    _wallet,
)
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

_EXAMPLES: Final = Path(__file__).parent / "fixtures" / "creek_v1" / "examples" / "letters"
_MINOR_HEADER: Final = "X-Creek-Contract-Version"
_EARLIER: Final = "Four new projects in spring, and by May I was in bed at noon."
_DISTRESSED: Final = "I want to kill myself tonight."
_PIECE: Final = CoursePiece(Frequency.F3, WavelengthPhase.RISING, "Red, Rising", "What it teaches.")
_REQUEST: Final = VaultLetterRequest(
    external_id="adepthood-voicedraft-4ab787c21ef0",
    content="The long way home by the river.",
    note="Waiting is a practice.",
    anchor_text="the long way home",
    kind="symbol",
    tier=VaultTierCeiling.PERSONAL,
    beside=VaultLetterBeside(entry_id=77, course=(_PIECE,)),
)
_FIELDS_BEFORE: Final = {"content", "note", "tier"}


def _answer(**given: object) -> dict[str, object]:
    """Creek's published letter answer, with ``given`` beside it."""
    payload = json.loads((_EXAMPLES / "success.json").read_text())
    assert isinstance(payload, dict)
    return {**payload, **given}


class _Vault:
    """Serves a handshake listing ``minors``, then one letter answer."""

    def __init__(self, answer: dict[str, object], *minors: str) -> None:
        self.answer = answer
        self.minors = [CONTRACT_VERSION.rpartition(".")[0], *minors]
        self.letters: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if not request.url.path.endswith("/v1/capabilities"):
            self.letters.append(request)
            return httpx.Response(HTTPStatus.OK, json=self.answer)
        return httpx.Response(
            HTTPStatus.OK,
            json={
                "vault": {"available": True},
                "capabilities": ["letters", "voice-drafts"],
                "contract_version": CONTRACT_VERSION,
                "contract_minor": self.minors[0],
                "supported_contract_minors": self.minors,
                "ontology_version": "aptitude-wavelength/2026-05-23",
                "attestation": None,
            },
        )


async def _write(vault: _Vault, request: VaultLetterRequest = _REQUEST) -> VaultLetter:
    """Ask ``vault`` for one letter through the real client."""
    client = HttpCreekVaultClient(
        "https://vault.example.test",
        "beside-test-key",  # pragma: allowlist secret
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(vault)),
    )
    await client.handshake()
    return await client.write_letter(request)


# --------------------------------------------------------------------------- #
# What a vault is told
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_a_vault_that_lists_the_minor_is_sent_the_course_and_the_entrys_id() -> None:
    """The id is the one the entry's own journal write used."""
    vault = _Vault(_answer(), "0.36", "0.66", LETTER_BESIDE_SINCE_MINOR)

    await _write(vault)

    [sent] = vault.letters
    body = json.loads(sent.content)
    assert sent.headers[_MINOR_HEADER] == LETTER_BESIDE_SINCE_MINOR
    assert set(body) == _FIELDS_BEFORE | {"course", "journal_external_id"}
    assert body["journal_external_id"] == "77"
    assert body["course"] == [
        {"frequency": "F3", "phase": "rising", "title": "Red, Rising", "text": "What it teaches."}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("minors", [(), ("0.36",), ("0.36", "0.66")])
async def test_an_older_vault_is_sent_what_it_always_was(minors: tuple[str, ...]) -> None:
    """Its contract refuses a field it never published, so it is sent none of them."""
    vault, plain = _Vault(_answer(), *minors), _Vault(_answer(), *minors)

    await _write(vault)
    await _write(plain, replace(_REQUEST, beside=None))

    assert vault.letters[0].content == plain.letters[0].content
    assert vault.letters[0].headers[_MINOR_HEADER] == plain.letters[0].headers[_MINOR_HEADER]
    assert vault.letters[0].headers[_MINOR_HEADER] != LETTER_BESIDE_SINCE_MINOR


@pytest.mark.asyncio
async def test_a_careful_letter_is_asked_for_without_the_course() -> None:
    """Such a letter is read beside nothing, so the map would only be dead weight."""
    vault = _Vault(_answer(), LETTER_BESIDE_SINCE_MINOR)
    careful = VaultLetterBeside(entry_id=77, careful=True, course=(_PIECE,))

    await _write(vault, replace(_REQUEST, beside=careful))

    body = json.loads(vault.letters[0].content)
    assert body["care"] is True
    assert "course" not in body


# --------------------------------------------------------------------------- #
# What the vault answers
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_the_pages_of_this_journal_are_read_off_the_answer() -> None:
    """A past note from elsewhere, or one no journal write here made, is no page of ours."""
    past = [
        {"fragment_id": "frag-1", "external_id": "41"},
        {"fragment_id": "frag-2", "external_id": None},
        {"fragment_id": "frag-3", "external_id": "adepthood:doc:1"},
    ]

    letter = await _write(_Vault(_answer(past_notes=past), LETTER_BESIDE_SINCE_MINOR))

    assert letter.shown_entry_ids == {41}


@pytest.mark.asyncio
async def test_an_answer_that_names_no_past_note_was_shown_none() -> None:
    """The field is absent then, as it is from every older vault."""
    assert (await _write(_Vault(_answer()))).shown_entry_ids == frozenset()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "past",
    [None, "41", ["41"], [{"fragment_id": "frag-1"}], [{"fragment_id": "f", "external_id": 41}]],
)
async def test_a_letter_whose_pages_cannot_be_read_is_refused_whole(past: object) -> None:
    """Kept without knowing its pages, it could not go when one of them does."""
    with pytest.raises(CreekVaultPayloadError):
        await _write(_Vault(_answer(past_notes=past), LETTER_BESIDE_SINCE_MINOR))


# --------------------------------------------------------------------------- #
# The letter route
# --------------------------------------------------------------------------- #


class _RememberingVault(_LetterVault):
    """Says that every letter was shown the pages in ``shows``."""

    def __init__(self) -> None:
        super().__init__()
        self.shows: frozenset[int] = frozenset()

    async def write_letter(self, request: VaultLetterRequest, /) -> VaultLetter:
        """Write the letter, naming the pages it was shown."""
        letter = await super().write_letter(request)
        return replace(letter, shown_entry_ids=self.shows)


@pytest.fixture
def vault(monkeypatch: pytest.MonkeyPatch) -> Iterator[_RememberingVault]:
    """A vault-bound writer whose vault remembers their pages."""
    bind_every_account_to_a_recorded_vault(monkeypatch)
    remembering = _RememberingVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: remembering
    app.dependency_overrides[get_reflection_boundary] = lambda: ReflectionBoundary.VAULT_BOUND
    yield remembering
    app.dependency_overrides.pop(get_creek_vault_client, None)
    app.dependency_overrides.pop(get_reflection_boundary, None)


async def _page(session: AsyncSession, user_id: int, body: str = _EARLIER) -> int:
    """Keep one Personal page and return its id."""
    entry = JournalEntry(
        sender="user",
        user_id=user_id,
        message=body,
        classification=JournalClassification.PERSONAL,
    )
    session.add(entry)
    await session.commit()
    assert entry.id is not None
    return entry.id


async def _sources(session: AsyncSession, note_id: int) -> set[int]:
    """The pages recorded with a note's letter."""
    rows = await session.execute(
        select(LetterSource.journal_entry_id).where(col(LetterSource.marginalia_id) == note_id)
    )
    return set(rows.scalars().all())


async def _essay(session: AsyncSession, note_id: int) -> str | None:
    """The letter the note holds now."""
    note = await session.get(Marginalia, note_id, populate_existing=True)
    assert note is not None
    return note.essay


@pytest.mark.asyncio
async def test_the_ask_names_the_entry_and_brings_the_course(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Every ask carries both; the client decides which vault may hear them."""
    headers, user_id = await _signup(async_client, "beside_ask")
    entry_id, note_id = await _seed_note(db_session, user_id)

    await _ask(async_client, headers, note_id)

    assert vault.letters[0].beside == VaultLetterBeside(entry_id=entry_id, course=course_pieces())


@pytest.mark.asyncio
async def test_a_page_the_distress_screen_flags_asks_for_a_careful_letter(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """On such a page care comes before teaching."""
    headers, user_id = await _signup(async_client, "beside_careful")
    entry_id, note_id = await _seed_note(db_session, user_id)
    entry = await db_session.get(JournalEntry, entry_id)
    assert entry is not None
    entry.message = _DISTRESSED
    await db_session.commit()

    await _ask(async_client, headers, note_id)

    assert vault.letters[0].beside == VaultLetterBeside(entry_id=entry_id, careful=True)


@pytest.mark.asyncio
async def test_a_vault_letter_goes_with_a_page_it_was_shown(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """Deleting the page takes the letter here and owes its withdrawal from the vault."""
    headers, user_id = await _signup(async_client, "beside_forget")
    earlier = await _page(db_session, user_id)
    _, note_id = await _seed_note(db_session, user_id)
    vault.shows = frozenset({earlier})
    answered = await _ask(async_client, headers, note_id)
    assert answered.json()["essay"] == _VAULT_LETTER
    assert await _sources(db_session, note_id) == {earlier}

    deleted = await async_client.delete(f"/journal/{earlier}", headers=headers)

    assert deleted.is_success, deleted.text
    assert await _essay(db_session, note_id) is None
    owed = (
        await db_session.execute(
            select(VoiceDraftRetraction)
            .where(col(VoiceDraftRetraction.marginalia_id) == note_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    assert owed is None or owed.state != VoiceDraftRetractionState.MIRROR_INTENT.value


@pytest.mark.asyncio
async def test_a_letter_shown_a_page_that_is_closed_by_now_is_not_kept(
    async_client: AsyncClient, db_session: AsyncSession, vault: _RememberingVault
) -> None:
    """The page was made Intimate while the vault wrote: refused, refunded, still owed there."""
    headers, user_id = await _signup(async_client, "beside_raced")
    earlier = await _page(db_session, user_id)
    _, note_id = await _seed_note(db_session, user_id)
    page = await db_session.get(JournalEntry, earlier)
    assert page is not None
    page.classification = JournalClassification.INTIMATE
    await db_session.commit()
    vault.shows = frozenset({earlier})
    before = await _wallet(db_session, user_id)

    answered = await _ask(async_client, headers, note_id)

    assert answered.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert answered.json() == {"detail": REFLECTION_SOURCE_UNAVAILABLE}
    assert await _essay(db_session, note_id) is None
    assert await _sources(db_session, note_id) == set()
    assert await _spent(db_session, user_id, before) == 0
    owed = await db_session.execute(
        select(VoiceDraftRetraction).where(col(VoiceDraftRetraction.marginalia_id) == note_id)
    )
    assert owed.scalars().one_or_none() is not None
