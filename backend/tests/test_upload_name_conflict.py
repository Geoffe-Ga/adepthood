"""Two different files with one name: ask before one replaces the other (#3869).

A loose upload's vault identity is ``(account, filename)``, byte for byte, and
stays so: name and bytes alone cannot tell an edited re-send from a different
file that happens to share the name, and only the writer knows which it is. So
``POST /corpus/import`` takes an optional ``on_conflict`` for a loose file:

- absent or ``replace``: today's request, byte for byte, and the new file
  replaces the one held under the name;
- ``ask``: sent with Creek 0.57's ``if_exists: "refuse"``, so a different
  document under the name is answered ``name_conflict`` and nothing is stored;
- ``keep_both``: stored under the first free sibling name ``"{stem} ({n}){ext}"``,
  each attempt refusing to replace, and answered with ``stored_as``.

A vault below 0.57 cannot say whether a name is taken: ``ask`` is sent today's
request and ``keep_both`` stores nothing (``capability_unsupported``).

Everything runs against :class:`~tests.creek_if_exists_vault.IfExistsCreek`,
which models Creek's ``document_exists`` the way the merged Creek does, behind
the real HTTP adapter.
"""

from __future__ import annotations

import base64
import json
import logging
from collections.abc import AsyncGenerator
from datetime import UTC, datetime
from http import HTTPStatus
from typing import Any, Final

import pytest
import pytest_asyncio
from httpx import AsyncClient
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import VaultUploadStatus
from domain.vault_upload_conflict import (
    MAX_KEEP_BOTH_SIBLINGS,
    MAX_UPLOAD_FILENAME_LENGTH,
    UploadOnConflict,
    sibling_filename,
)
from main import app
from models.upload_receipt import UploadReceipt
from schemas.journal_upload import UPLOAD_MESSAGES, UploadDocumentRequest
from services.creek_vault_upload import (
    FolderSource,
    UploadedDocument,
    store_upload,
    upload_external_id,
)
from tests.creek_if_exists_vault import (
    CONTRACT_HEADER,
    IfExistsCreek,
    capabilities,
    fragment_id_for,
)

_IMPORT_PATH: Final = "/corpus/import"
_SIGNUP_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_OWNER_ID: Final = 7
_NOTES: Final = "notes.md"
_FIRST: Final = b"The first notes, about the garden."
_SECOND: Final = b"Different notes, about the move."
_THIRD: Final = b"A third set of notes."
_PINNED_MINOR: Final = "0.22"
_IF_EXISTS_MINOR: Final = "0.57"
_OLD_VAULT_MINORS: Final = ("0.56", _PINNED_MINOR)
_CREATED_AT: Final = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)
_NAME_CONFLICT_MESSAGE: Final = (
    "A different document with this name is already in your Corpus. Nothing was "
    "changed. Choose whether to replace it or keep both."
)


def _b64(content: bytes) -> str:
    """Base64 text of ``content``."""
    return base64.b64encode(content).decode("ascii")


def _document(
    content: bytes,
    on_conflict: UploadOnConflict = UploadOnConflict.REPLACE,
    filename: str = _NOTES,
) -> UploadedDocument:
    """One loose Personal document for :data:`_OWNER_ID`."""
    return UploadedDocument(
        owner_user_id=_OWNER_ID,
        filename=filename,
        content_base64=_b64(content),
        classification="personal",
        created_at=_CREATED_AT,
        on_conflict=on_conflict,
    )


def _id(filename: str) -> str:
    """The loose identity of ``filename`` for :data:`_OWNER_ID`."""
    return upload_external_id(_OWNER_ID, filename)


@pytest_asyncio.fixture
async def creek() -> AsyncGenerator[IfExistsCreek, None]:
    """A Creek 0.57 vault double, closed after the test."""
    double = IfExistsCreek()
    yield double
    await double.aclose()


class TestSiblingNames:
    """The sibling a kept-both document is stored under."""

    @pytest.mark.parametrize(
        ("filename", "number", "expected"),
        [
            ("notes.md", 2, "notes (2).md"),
            ("notes.md", 11, "notes (11).md"),
            ("README", 2, "README (2)"),
            ("archive.tar.gz", 3, "archive.tar (3).gz"),
        ],
    )
    def test_the_number_goes_before_the_extension(
        self, filename: str, number: int, expected: str
    ) -> None:
        """The extension is kept whole, since it chooses the vault's ingestor."""
        assert sibling_filename(filename, number) == expected

    def test_a_name_at_the_limit_trims_its_stem_to_fit(self) -> None:
        """The longest name still gets a sibling within the filename limit."""
        filename = "a" * (MAX_UPLOAD_FILENAME_LENGTH - len(".md")) + ".md"

        sibling = sibling_filename(filename, 2)

        assert sibling is not None
        assert len(sibling) == MAX_UPLOAD_FILENAME_LENGTH
        assert sibling.endswith(" (2).md")

    def test_a_name_whose_extension_leaves_no_room_has_no_sibling(self) -> None:
        """Nothing of the stem would survive, so there is no honest sibling name."""
        filename = "a." + "b" * (MAX_UPLOAD_FILENAME_LENGTH - len("a."))

        assert sibling_filename(filename, 2) is None

    def test_the_limit_is_the_request_schemas(self) -> None:
        """One limit for the name a client may send and the name a sibling may take."""
        assert MAX_UPLOAD_FILENAME_LENGTH == 255
        assert MAX_KEEP_BOTH_SIBLINGS == 10


class TestTheRequestSchema:
    """``on_conflict`` is a loose file's choice, in exactly three values."""

    def test_three_values_and_absent(self) -> None:
        """``ask``, ``replace``, ``keep_both``; absent stays ``None``."""
        assert [m.value for m in UploadOnConflict] == ["ask", "replace", "keep_both"]
        body: dict[str, Any] = {
            "filename": _NOTES,
            "content_base64": _b64(_FIRST),
            "classification": "personal",
        }
        assert UploadDocumentRequest.model_validate(body).on_conflict is None
        for value in UploadOnConflict:
            parsed = UploadDocumentRequest.model_validate(body | {"on_conflict": value.value})
            assert parsed.on_conflict is value
        with pytest.raises(ValidationError):
            UploadDocumentRequest.model_validate(body | {"on_conflict": "rename"})

    @pytest.mark.parametrize("value", [m.value for m in UploadOnConflict])
    def test_a_folder_file_cannot_carry_it(self, value: str) -> None:
        """A folder file's identity includes its path, and re-import updates in place."""
        with pytest.raises(ValidationError):
            UploadDocumentRequest.model_validate(
                {
                    "filename": _NOTES,
                    "content_base64": _b64(_FIRST),
                    "classification": "personal",
                    "source_namespace": "My Vault",
                    "source_relative_path": f"Work/{_NOTES}",
                    "on_conflict": value,
                }
            )

    def test_the_service_refuses_a_folder_document_with_a_choice(self) -> None:
        """The same rule holds for any caller, not only the router."""
        with pytest.raises(ValueError, match="loose"):
            UploadedDocument(
                owner_user_id=_OWNER_ID,
                filename=_NOTES,
                content_base64=_b64(_FIRST),
                classification="personal",
                created_at=_CREATED_AT,
                source=FolderSource(namespace="My Vault", relative_path=f"Work/{_NOTES}"),
                on_conflict=UploadOnConflict.ASK,
            )


class TestReplace:
    """Absent and ``replace`` are today's request, byte for byte."""

    @pytest.mark.asyncio
    async def test_replace_sends_no_if_exists_and_replaces(self, creek: IfExistsCreek) -> None:
        """The second file updates the first in place, as every upload always has."""
        client = creek.client()
        await store_upload(client, _document(_FIRST))

        outcome = await store_upload(client, _document(_SECOND))

        assert outcome.status is VaultUploadStatus.ACCEPTED
        assert outcome.stored_as is None
        assert creek.staged == {_id(_NOTES): _SECOND}
        for upload in creek.uploads():
            assert "if_exists" not in json.loads(upload.content)
            assert upload.headers[CONTRACT_HEADER] == _PINNED_MINOR


class TestAsk:
    """``ask`` refuses to replace, and a conflict is a question, not a failure."""

    @pytest.mark.asyncio
    async def test_a_different_file_is_a_name_conflict_and_nothing_changes(
        self, creek: IfExistsCreek, caplog: pytest.LogCaptureFixture
    ) -> None:
        """``name_conflict``, nothing stored, and no degraded record."""
        client = creek.client()
        await store_upload(client, _document(_FIRST))

        with caplog.at_level(logging.INFO):
            outcome = await store_upload(client, _document(_SECOND, UploadOnConflict.ASK))

        assert outcome.status is VaultUploadStatus.NAME_CONFLICT
        assert (outcome.vault_ref, outcome.stored_as, outcome.retry_after_seconds) == (
            None,
            None,
            None,
        )
        assert creek.staged == {_id(_NOTES): _FIRST}
        assert "degraded" not in caplog.text
        assert _NOTES not in caplog.text
        last = json.loads(creek.uploads()[-1].content)
        assert last["if_exists"] == "refuse"
        assert creek.uploads()[-1].headers[CONTRACT_HEADER] == _IF_EXISTS_MINOR

    @pytest.mark.asyncio
    async def test_the_same_bytes_land_on_the_same_document_unasked(
        self, creek: IfExistsCreek
    ) -> None:
        """A re-send of the same file is never a question."""
        client = creek.client()
        first = await store_upload(client, _document(_FIRST))

        again = await store_upload(client, _document(_FIRST, UploadOnConflict.ASK))

        assert again.status is VaultUploadStatus.ACCEPTED
        assert again.vault_ref == first.vault_ref
        assert again.stored_as is None

    @pytest.mark.asyncio
    async def test_a_vault_below_0_57_is_sent_todays_request(self) -> None:
        """It cannot say whether a name is taken, so ``ask`` answers as today."""
        creek = IfExistsCreek(capabilities(minors=_OLD_VAULT_MINORS))
        client = creek.client()
        await store_upload(client, _document(_FIRST))

        outcome = await store_upload(client, _document(_SECOND, UploadOnConflict.ASK))

        assert outcome.status is VaultUploadStatus.ACCEPTED
        assert creek.staged == {_id(_NOTES): _SECOND}
        last = creek.uploads()[-1]
        assert "if_exists" not in json.loads(last.content)
        assert last.headers[CONTRACT_HEADER] == _PINNED_MINOR
        await creek.aclose()


class TestKeepBoth:
    """``keep_both`` stores beside the held document under a sibling name."""

    @pytest.mark.asyncio
    async def test_a_different_file_lands_on_the_first_free_sibling(
        self, creek: IfExistsCreek
    ) -> None:
        """``notes (2).md``, under that name's own loose identity."""
        client = creek.client()
        await store_upload(client, _document(_FIRST))

        outcome = await store_upload(client, _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        assert outcome.status is VaultUploadStatus.ACCEPTED
        assert outcome.stored_as == "notes (2).md"
        assert outcome.vault_ref == fragment_id_for(_id("notes (2).md"))
        assert creek.staged == {_id(_NOTES): _FIRST, _id("notes (2).md"): _SECOND}
        for upload in creek.uploads()[1:]:
            assert json.loads(upload.content)["if_exists"] == "refuse"

    @pytest.mark.asyncio
    async def test_keeping_the_same_second_file_twice_makes_no_third_copy(
        self, creek: IfExistsCreek
    ) -> None:
        """Identical bytes answer ``unchanged`` on the sibling they already hold."""
        client = creek.client()
        await store_upload(client, _document(_FIRST))
        await store_upload(client, _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        again = await store_upload(client, _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        assert again.stored_as == "notes (2).md"
        assert len(creek.staged) == len({_NOTES, "notes (2).md"})

    @pytest.mark.asyncio
    async def test_a_taken_sibling_moves_on_to_the_next(self, creek: IfExistsCreek) -> None:
        """A third different file lands on ``notes (3).md``."""
        client = creek.client()
        await store_upload(client, _document(_FIRST))
        await store_upload(client, _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        third = await store_upload(client, _document(_THIRD, UploadOnConflict.KEEP_BOTH))

        assert third.stored_as == "notes (3).md"
        assert creek.staged[_id("notes (3).md")] == _THIRD

    @pytest.mark.asyncio
    async def test_a_free_name_needs_no_sibling(self, creek: IfExistsCreek) -> None:
        """Nothing held under the name: it is stored there, and ``stored_as`` is null."""
        outcome = await store_upload(creek.client(), _document(_FIRST, UploadOnConflict.KEEP_BOTH))

        assert outcome.status is VaultUploadStatus.ACCEPTED
        assert outcome.stored_as is None
        assert creek.staged == {_id(_NOTES): _FIRST}

    @pytest.mark.asyncio
    async def test_the_bound_exhausted_is_a_name_conflict(self, creek: IfExistsCreek) -> None:
        """Every sibling up to the bound held by another document: nothing is stored."""
        for number in range(2, 2 + MAX_KEEP_BOTH_SIBLINGS):
            name = sibling_filename(_NOTES, number)
            assert name is not None
            creek.staged[_id(name)] = name.encode()
        creek.staged[_id(_NOTES)] = _FIRST
        held = dict(creek.staged)

        outcome = await store_upload(creek.client(), _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        assert outcome.status is VaultUploadStatus.NAME_CONFLICT
        assert creek.staged == held
        assert len(creek.uploads()) == 1 + MAX_KEEP_BOTH_SIBLINGS

    @pytest.mark.asyncio
    async def test_a_name_with_no_sibling_is_a_name_conflict(self, creek: IfExistsCreek) -> None:
        """No sibling name fits the limit, so only the name itself is tried."""
        filename = "a." + "b" * (MAX_UPLOAD_FILENAME_LENGTH - len("a."))
        creek.staged[_id(filename)] = _FIRST

        outcome = await store_upload(
            creek.client(), _document(_SECOND, UploadOnConflict.KEEP_BOTH, filename)
        )

        assert outcome.status is VaultUploadStatus.NAME_CONFLICT
        assert len(creek.uploads()) == 1

    @pytest.mark.asyncio
    async def test_a_failure_on_a_sibling_answers_that_failure(self, creek: IfExistsCreek) -> None:
        """A vault that turns busy mid-search is answered as it always is."""
        creek.staged[_id(_NOTES)] = _FIRST
        creek.busy_unless = _id(_NOTES)

        outcome = await store_upload(creek.client(), _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        assert outcome.status is VaultUploadStatus.VAULT_BUSY
        assert outcome.stored_as is None
        assert creek.staged == {_id(_NOTES): _FIRST}

    @pytest.mark.asyncio
    async def test_a_vault_below_0_57_stores_nothing(self) -> None:
        """It cannot say whether a name is taken, so keeping both is unsupported."""
        creek = IfExistsCreek(capabilities(minors=_OLD_VAULT_MINORS))
        creek.staged[_id(_NOTES)] = _FIRST

        outcome = await store_upload(creek.client(), _document(_SECOND, UploadOnConflict.KEEP_BOTH))

        assert outcome.status is VaultUploadStatus.CAPABILITY_UNSUPPORTED
        assert creek.uploads() == []
        await creek.aclose()


@pytest_asyncio.fixture
async def routed(creek: IfExistsCreek) -> AsyncGenerator[IfExistsCreek, None]:
    """Serve the import route from the Creek 0.57 double."""
    client = creek.client()
    app.dependency_overrides[get_creek_vault_client] = lambda: client
    yield creek
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _signup(client: AsyncClient) -> tuple[dict[str, str], int]:
    """Sign up a fresh account; return its Authorization header and id."""
    response = await client.post(
        "/auth/signup",
        json={"email": "conflict@example.com", "password": _SIGNUP_PASSWORD},
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


async def _import(
    client: AsyncClient, headers: dict[str, str], content: bytes, on_conflict: str | None = None
) -> dict[str, Any]:
    """POST one loose ``notes.md`` and return the 202 body."""
    body: dict[str, Any] = {
        "filename": _NOTES,
        "content_base64": _b64(content),
        "classification": "personal",
    }
    if on_conflict is not None:
        body["on_conflict"] = on_conflict
    response = await client.post(_IMPORT_PATH, json=body, headers=headers)
    assert response.status_code == HTTPStatus.ACCEPTED, response.text
    answer: dict[str, Any] = response.json()
    return answer


class TestTheImportRoute:
    """The issue's examples, through the real HTTP surface."""

    @pytest.mark.asyncio
    async def test_the_examples(
        self, async_client: AsyncClient, routed: IfExistsCreek, db_session: AsyncSession
    ) -> None:
        """Ask, keep both, replace, and an old client, in order."""
        headers, user_id = await _signup(async_client)
        base_id = upload_external_id(user_id, _NOTES)
        sibling_id = upload_external_id(user_id, "notes (2).md")

        first = await _import(async_client, headers, _FIRST)
        assert (first["vault_status"], first["stored_as"]) == ("accepted", None)

        same = await _import(async_client, headers, _FIRST, "ask")
        assert (same["vault_status"], same["stored"]) == ("accepted", True)

        asked = await _import(async_client, headers, _SECOND, "ask")
        assert asked == asked | {
            "destination": "vault",
            "stored": False,
            "vault_status": "name_conflict",
            "vault_ref": None,
            "stored_as": None,
            "retry_after_seconds": None,
            "message": _NAME_CONFLICT_MESSAGE,
        }
        assert routed.staged[base_id] == _FIRST

        kept = await _import(async_client, headers, _SECOND, "keep_both")
        assert (kept["vault_status"], kept["stored_as"]) == ("accepted", "notes (2).md")
        assert kept["vault_ref"] == fragment_id_for(sibling_id)

        replaced = await _import(async_client, headers, _THIRD, "replace")
        assert (replaced["vault_status"], replaced["stored_as"]) == ("accepted", None)
        old_client = await _import(async_client, headers, _FIRST)
        assert old_client["vault_status"] == "accepted"
        assert routed.staged == {base_id: _FIRST, sibling_id: _SECOND}

        receipts = (
            (
                await db_session.execute(
                    select(UploadReceipt)
                    .where(col(UploadReceipt.user_id) == user_id)
                    .order_by(col(UploadReceipt.id))
                )
            )
            .scalars()
            .all()
        )
        assert [(r.filename, r.external_id, r.vault_status) for r in receipts] == [
            (_NOTES, base_id, "accepted"),
            (_NOTES, base_id, "accepted"),
            ("notes (2).md", sibling_id, "accepted"),
            (_NOTES, base_id, "accepted"),
            (_NOTES, base_id, "accepted"),
        ]

    @pytest.mark.asyncio
    async def test_a_folder_file_with_a_choice_is_422(
        self, async_client: AsyncClient, routed: IfExistsCreek
    ) -> None:
        """Refused before any vault is contacted."""
        headers, _ = await _signup(async_client)
        response = await async_client.post(
            _IMPORT_PATH,
            json={
                "filename": _NOTES,
                "content_base64": _b64(_FIRST),
                "classification": "personal",
                "source_namespace": "My Vault",
                "source_relative_path": f"Work/{_NOTES}",
                "on_conflict": "ask",
            },
            headers=headers,
        )
        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert routed.uploads() == []

    def test_the_message_is_the_name_conflict_copy(self) -> None:
        """A self-serve sentence naming both choices; it quotes no filename."""
        assert UPLOAD_MESSAGES[VaultUploadStatus.NAME_CONFLICT] == _NAME_CONFLICT_MESSAGE
