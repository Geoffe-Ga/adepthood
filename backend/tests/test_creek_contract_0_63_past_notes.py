"""Creek contract 0.63 on reflections: the past note a margin note draws on (Creek-Vault#2288).

The reflection call declares 0.63 to a vault whose handshake lists it. It then
names the entry by the id its journal write used, and the answer may name one
of the writer's own past notes beside each margin note. Every other vault, and
every other call, hears what it heard before.

These tests drive the real adapter against a ``MockTransport`` vault and pin
the snapshot, the vocabulary against the published schema, the negotiation, and
the projection, including every shape that must be read as no past note.
Expectations are literals, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import copy
import hashlib
import json
from datetime import date
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from domain.creek_vault import CONTRACT_VERSION, VaultReflection, VaultTierCeiling
from domain.vault_past_notes import (
    PAST_NOTES_SINCE_MINOR,
    VaultPastNote,
    VaultPastNoteRelation,
)
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault commit the snapshot was copied from (a git SHA, not a secret).
_PINNED_COMMIT: Final = "f23f2d37bfd4ca71002d789295f9d9657d7bdc0f"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_past_notes_v063"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-063-test-key"  # pragma: allowlist secret
_BODY: Final = "I keep saying yes to things I do not want, and then I rest too late."
_ENTRY_ID: Final = 77


def _json(name: str) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads((_ROOT / name).read_bytes())
    return loaded


def _answer(**past_note: object) -> dict[str, Any]:
    """The published reflection, its past note naming our entry 41 and changed by ``past_note``."""
    cell = copy.deepcopy(_json("examples/reflections/success.json"))
    cell["notes"][0]["past_note"] |= {"external_id": "41"} | past_note
    return cell


class _Vault:
    """A vault serving ``minors`` that answers each reflection with ``answer``."""

    def __init__(self, answer: dict[str, Any], minors: list[str] | None = None) -> None:
        """Serve the published capabilities, narrowed to ``minors`` when given."""
        self.capabilities = _json("examples/capabilities/success.json")
        if minors is not None:
            self.capabilities["supported_contract_minors"] = minors
        self.answer = answer
        self.reflections: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, or record a reflection and answer it."""
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.capabilities)
        self.reflections.append(request)
        return httpx.Response(HTTPStatus.OK, json=self.answer)

    async def reflect(self, entry_id: int | None = _ENTRY_ID) -> VaultReflection:
        """Handshake, then reflect through the real adapter."""
        async with httpx.AsyncClient(transport=httpx.MockTransport(self)) as http:
            client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
            await client.handshake()
            return await client.reflect(_BODY, VaultTierCeiling.PERSONAL, entry_id=entry_id)


def test_the_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json("vendor.json")
    manifest = _json("manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.63.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert PAST_NOTES_SINCE_MINOR == "0.63"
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


def test_the_served_cell_and_the_relations_are_creeks_published_ones() -> None:
    """The answer this suite serves is one Creek publishes; so is every relation."""
    jsonschema.validate(_answer(), _json("schemas/ReflectionResponse.schema.json"))
    published = _json("schemas/PastNoteReference.schema.json")["$defs"]["PastNoteRelation"]["enum"]
    assert {relation.value for relation in VaultPastNoteRelation} == set(published)


@pytest.mark.asyncio
async def test_a_margin_note_carries_the_past_note_it_draws_on() -> None:
    """What the writer is shown, and which of their pages it is; a note with none has none."""
    reflection = await _Vault(_answer()).reflect()

    assert [note.past_note for note in reflection.notes] == [
        VaultPastNote(
            entry_id=41,
            title="A quiet week",
            written_on=date(2026, 3, 4),
            relation=VaultPastNoteRelation.OTHER_DOSAGE,
            quote="The week I said no, nothing fell apart.",
        ),
        None,
    ]


@pytest.mark.asyncio
async def test_a_past_note_from_elsewhere_names_no_entry() -> None:
    """An upload, say: Creek sends ``null``, and the note is still shown."""
    reflection = await _Vault(_answer(external_id=None)).reflect()

    past = reflection.notes[0].past_note
    assert past is not None
    assert past.entry_id is None


@pytest.mark.asyncio
async def test_an_untitled_past_note_has_no_title() -> None:
    """Creek sends ``null`` for a journal page nobody named; the quote is still shown."""
    reflection = await _Vault(_answer(title=None)).reflect()

    past = reflection.notes[0].past_note
    assert past is not None
    assert past.title is None


@pytest.mark.asyncio
async def test_the_call_names_its_entry_to_a_vault_that_lists_0_63() -> None:
    """The body is one Creek's request schema admits."""
    vault = _Vault(_answer())

    await vault.reflect()

    (request,) = vault.reflections
    body = json.loads(request.content)
    assert request.headers["X-Creek-Contract-Version"] == "0.63"
    assert body["journal_external_id"] == "77"
    jsonschema.validate(body, _json("schemas/ReflectionRequest.schema.json"))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("minors", "declared"),
    [(["0.22", "0.28", "0.36", "0.62"], "0.36"), (["0.22"], "0.22")],
)
async def test_an_older_vault_hears_what_it_always_did(minors: list[str], declared: str) -> None:
    """It refuses an id it does not know, so it is never sent one."""
    vault = _Vault(_answer(), minors)

    await vault.reflect()

    (request,) = vault.reflections
    assert request.headers["X-Creek-Contract-Version"] == declared
    assert "journal_external_id" not in json.loads(request.content)


@pytest.mark.asyncio
async def test_a_reflection_on_no_entry_sends_no_id() -> None:
    """Text that is no saved page still reflects, at the same minor."""
    vault = _Vault(_answer())

    await vault.reflect(entry_id=None)

    (request,) = vault.reflections
    assert request.headers["X-Creek-Contract-Version"] == "0.63"
    assert "journal_external_id" not in json.loads(request.content)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        {"title": ""},
        {"title": 7},
        {"written_on": "last spring"},
        {"written_on": 20260304},
        {"relation": "a_new_reason"},
        {"quote": ""},
        {"quote": ["words"]},
        {"external_id": "entry-0041"},
        {"external_id": "0"},
        {"external_id": "٤١"},
        {"external_id": "2147483648"},
        {"external_id": 41},
    ],
)
async def test_an_unreadable_past_note_costs_only_itself(change: dict[str, object]) -> None:
    """The margin note stands without it, and nothing is shown half-read."""
    reflection = await _Vault(_answer(**change)).reflect()

    assert len(reflection.notes) == len(_answer()["notes"])
    assert reflection.notes[0].past_note is None


@pytest.mark.asyncio
async def test_a_past_note_that_does_not_say_whose_it_is_is_dropped() -> None:
    """Without ``external_id`` it could be a page the writer has since deleted."""
    answer = _answer()
    del answer["notes"][0]["past_note"]["external_id"]

    reflection = await _Vault(answer).reflect()

    assert reflection.notes[0].past_note is None
