"""Creek contract 0.57's upload ``if_exists``, read without moving the 0.22 pin (#3869).

0.57 (Creek-Vault#2308, merged as #2315) lets ``POST /v1/uploads`` carry
``if_exists``: ``replace`` (absent means replace) or ``refuse``, which answers
``409 document_exists``, terminal, and writes nothing.

These pin the adapter's half: the snapshot is the producer's; the field and
the code are the published ones; ``if_exists`` is sent, under a 0.57
declaration, only when the caller asks for it and only to a vault that lists
0.57; a request without it is today's, at the standing minor; and a
``document_exists`` answer to a refusing upload is its own terminal error,
while the same code answered to any other upload is a contract fault.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import base64
import hashlib
import json
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    UploadIfExists,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
)
from domain.vault_upload_conflict import (
    UPLOAD_IF_EXISTS_SINCE_MINOR,
    CreekVaultDocumentExistsError,
    refuses_existing_documents,
)
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_handshake_parse import parse_handshake
from tests.creek_if_exists_vault import CONTRACT_HEADER, FIXTURE, IfExistsCreek, capabilities

#: The reviewed Creek-Vault merge of 0.57 and 0.58 (#2315; a git SHA, not a secret).
_PINNED_COMMIT: Final = "7c15c570503284a5b9bd9b6a0b43a5b634899ee2"  # pragma: allowlist secret
_IF_EXISTS_MINOR: Final = "0.57"
_PINNED_MINOR: Final = "0.22"
_EXISTS: Final = "document_exists"
_EXTERNAL_ID: Final = "adepthood-upload-0123456789abcdef0123456789abcdef"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _request(text: str, if_exists: UploadIfExists | None) -> VaultUploadRequest:
    """One Personal upload of ``text`` as ``notes.md`` under :data:`_EXTERNAL_ID`."""
    return VaultUploadRequest(
        external_id=_EXTERNAL_ID,
        filename="notes.md",
        content_base64=base64.b64encode(text.encode()).decode("ascii"),
        tier=VaultTierCeiling.PERSONAL,
        tier_ceiling=VaultTierCeiling.PERSONAL,
        created_at=datetime(2026, 12, 10, tzinfo=UTC),
        if_exists=if_exists,
    )


def test_the_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(FIXTURE / "vendor.json")
    manifest = _json(FIXTURE / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.58.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert UPLOAD_IF_EXISTS_SINCE_MINOR == _IF_EXISTS_MINOR
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    assert set(vendor["files"]) == {
        path.relative_to(FIXTURE).as_posix()
        for path in FIXTURE.rglob("*.json")
        if path.name != "vendor.json"
    }
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((FIXTURE / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_the_published_field_and_refusal_are_the_ones_adepthood_uses() -> None:
    """``replace`` and ``refuse`` exactly; ``document_exists`` is a terminal code."""
    schema = _json(FIXTURE / "schemas" / "UploadRequest.schema.json")
    assert [m.value for m in UploadIfExists] == schema["$defs"]["UploadIfExists"]["enum"]
    assert _json(FIXTURE / "retry-policy.json")[_EXISTS] == "terminal"
    envelope = _json(FIXTURE / "schemas" / "ErrorEnvelope.schema.json")
    assert _EXISTS in envelope["$defs"]["ErrorCode"]["enum"]


@pytest.mark.parametrize(
    ("handshake", "refuses"),
    [
        (capabilities(), True),
        (capabilities(minors=["0.56", _PINNED_MINOR]), False),
    ],
    ids=["0_57_listed", "0_57_not_listed"],
)
def test_if_exists_is_honoured_only_by_a_vault_listing_0_57(
    handshake: dict[str, Any], *, refuses: bool
) -> None:
    """The minor is the whole negotiation: Creek 0.57 publishes no flag beside it."""
    assert refuses_existing_documents(parse_handshake(handshake)) is refuses


@pytest.mark.asyncio
async def test_a_refusing_upload_matches_the_published_schema_and_declares_0_57() -> None:
    """The body validates against the vendored schema, declared at 0.57."""
    creek = IfExistsCreek()
    client = creek.client()
    await client.handshake()

    result = await client.upload(_request("A", UploadIfExists.REFUSE))

    assert isinstance(result, VaultUploadResult)
    assert result.stored
    (upload,) = creek.uploads()
    body = json.loads(upload.content)
    jsonschema.validate(body, _json(FIXTURE / "schemas" / "UploadRequest.schema.json"))
    assert body["if_exists"] == "refuse"
    assert upload.headers[CONTRACT_HEADER] == _IF_EXISTS_MINOR
    await creek.aclose()


@pytest.mark.asyncio
async def test_an_upload_without_if_exists_is_todays_request() -> None:
    """No field, and the standing minor, even to a vault that lists 0.57."""
    creek = IfExistsCreek()
    client = creek.client()
    await client.handshake()

    await client.upload(_request("A", None))

    (upload,) = creek.uploads()
    assert "if_exists" not in json.loads(upload.content)
    assert upload.headers[CONTRACT_HEADER] == _PINNED_MINOR
    await creek.aclose()


@pytest.mark.asyncio
async def test_if_exists_never_reaches_a_vault_that_does_not_list_0_57() -> None:
    """Refused before the wire: an older vault would answer it ``invalid_request``."""
    creek = IfExistsCreek(capabilities(minors=["0.56", _PINNED_MINOR]))
    client = creek.client()
    await client.handshake()

    with pytest.raises(CreekCapabilityUnsupportedError):
        await client.upload(_request("A", UploadIfExists.REFUSE))

    assert creek.uploads() == []
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_different_document_under_a_refusing_upload_is_document_exists() -> None:
    """``409 document_exists`` is the terminal, content-free conflict; nothing is replaced."""
    creek = IfExistsCreek()
    client = creek.client()
    await client.handshake()
    await client.upload(_request("first text", None))

    with pytest.raises(CreekVaultDocumentExistsError) as raised:
        await client.upload(_request("second text", UploadIfExists.REFUSE))

    assert "second text" not in str(raised.value)
    assert creek.staged[_EXTERNAL_ID] == b"first text"
    assert creek.refused == [_EXTERNAL_ID]
    await creek.aclose()


_EXISTS_BODY: Final = {"code": _EXISTS, "message": "exists", "request_id": "req-t"}


@pytest.mark.asyncio
async def test_document_exists_answered_to_a_replacing_upload_is_a_contract_fault() -> None:
    """Only an upload that asked to refuse can be refused so; any other 409 is a fault."""

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=capabilities())
        return httpx.Response(HTTPStatus.CONFLICT, json=_EXISTS_BODY)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = HttpCreekVaultClient("https://v.example.test", "k", http_client=http)
        await client.handshake()
        with pytest.raises(CreekVaultContractError):
            await client.upload(_request("A", UploadIfExists.REPLACE))
