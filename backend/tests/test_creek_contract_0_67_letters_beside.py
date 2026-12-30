"""Creek contract 0.67 on letters: what a letter is read beside (Creek-Vault#2531).

The letter call declares 0.67 to a vault whose handshake lists it, brings the
Course's map, and reads off the answer which pages of this journal the letter
was shown. ``tests/test_vault_letters_beside.py`` holds the behaviour. This file
pins it to what Creek publishes: the snapshot, the request against its schema,
and Creek's own example answer read through the real adapter.
"""

from __future__ import annotations

import hashlib
import json
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from curriculum import WavelengthPhase
from domain.creek_vault import (
    CONTRACT_VERSION,
    VaultLetter,
    VaultLetterRequest,
    VaultTierCeiling,
)
from domain.frequencies import Frequency
from domain.vault_letter_beside import LETTER_BESIDE_SINCE_MINOR, VaultLetterBeside
from services.course_lens import course_pieces
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault commit the snapshot was copied from (a git SHA, not a secret).
_PINNED_COMMIT: Final = "637313934c3c1487c4b2b173e0eb74702ac459a4"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_letters_beside_v067"
_ENTRY_ID: Final = 77


def _json(name: str) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads((_ROOT / name).read_bytes())
    return loaded


class _Vault:
    """The vault Creek publishes: its own handshake, and its own letter answer."""

    def __init__(self, answer: dict[str, Any]) -> None:
        """Answer each letter with ``answer``."""
        self.answer = answer
        self.letters: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, or record a letter request and answer it."""
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=_json("examples/capabilities/success.json"))
        self.letters.append(request)
        return httpx.Response(HTTPStatus.OK, json=self.answer)

    async def write(self, *, careful: bool = False) -> VaultLetter:
        """Handshake, then ask for a letter that brings the whole Course."""
        async with httpx.AsyncClient(transport=httpx.MockTransport(self)) as http:
            client = HttpCreekVaultClient(
                "https://vault.example.test",
                "contract-067-test-key",  # pragma: allowlist secret
                http_client=http,
                managed=True,
            )
            await client.handshake()
            return await client.write_letter(
                VaultLetterRequest(
                    external_id="adepthood-voicedraft-4ab787c21ef0",
                    content="The long way home by the river.",
                    note="Waiting is a practice.",
                    anchor_text="the long way home",
                    kind="symbol",
                    tier=VaultTierCeiling.PERSONAL,
                    beside=VaultLetterBeside(
                        entry_id=_ENTRY_ID, careful=careful, course=course_pieces()
                    ),
                )
            )


def test_the_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json("vendor.json")
    manifest = _json("manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.67.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert LETTER_BESIDE_SINCE_MINOR == "0.67"
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    assert set(vendor["files"]) == {
        path.relative_to(_ROOT).as_posix()
        for path in _ROOT.rglob("*.json")
        if path.name != "vendor.json"
    }
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((_ROOT / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_every_place_on_our_map_is_one_creek_can_name() -> None:
    """A place spelled another way would have the whole letter refused."""
    published = _json("schemas/LetterCourseNote.schema.json")["$defs"]
    phases = {
        piece.wire()["phase"]
        for piece in course_pieces()
        if isinstance(piece.phase, WavelengthPhase)
    }

    assert {frequency.value for frequency in Frequency} == set(published["CourseFrequency"]["enum"])
    assert phases == set(published["CoursePhase"]["enum"])


@pytest.mark.asyncio
@pytest.mark.parametrize("careful", [False, True])
async def test_the_whole_course_fits_the_request_creek_publishes(careful: bool) -> None:
    """Count, lengths and spellings alike, as the adapter really sends them."""
    vault = _Vault(_json("examples/letters/success.json"))

    await vault.write(careful=careful)

    [request] = vault.letters
    body = json.loads(request.content)
    assert request.headers["X-Creek-Contract-Version"] == "0.67"
    assert ("course" in body, body.get("care")) == ((False, True) if careful else (True, None))
    jsonschema.validate(body, _json("schemas/LetterRequest.schema.json"))


@pytest.mark.asyncio
async def test_the_answer_creek_publishes_names_the_pages_it_was_shown() -> None:
    """Creek's example names two past notes; one of them, made ours, is read as ours."""
    answer = _json("examples/letters/success.json")
    answer["past_notes"][0]["external_id"] = "41"
    jsonschema.validate(answer, _json("schemas/LetterResponse.schema.json"))
    jsonschema.validate(answer["past_notes"][0], _json("schemas/LetterPastNote.schema.json"))

    letter = await _Vault(answer).write()

    assert letter.letter == answer["letter"]
    assert letter.shown_entry_ids == {41}
