"""Creek contract 0.52's journal revisions, read without moving the 0.22 pin (#3917).

0.52 (Creek-Vault#2233, merged as #2246) lets a journal ``PUT`` carry a body
``revision`` and a ``DELETE`` a ``?revision=N``, refuses a write at or below the
entry's tombstone or last applied revision ``409 stale_revision``, and says so
in the handshake's ``journal_revisions: true``.

These pin the adapter's half: the snapshot is the producer's; the flag is read;
a revision is sent, under a 0.52 declaration, only to a vault that lists 0.52
and sets the flag; a revisioned vault never receives an unrevisioned write; a
stale refusal of a ``PUT`` is a superseded write and of a ``DELETE`` a contract
fault; and the write service reports a superseded write as settled.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import replace
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekVaultContractError,
    VaultIngestRequest,
    VaultTierCeiling,
)
from domain.vault_journal_revision import (
    FINAL_JOURNAL_REVISION,
    JOURNAL_REVISIONS_SINCE_MINOR,
    MAX_JOURNAL_REVISION,
    CreekVaultStaleRevisionError,
    next_journal_revision,
    orders_journal_revisions,
)
from services.corpus_sort_run import _VAULT_STEPS
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_handshake_parse import parse_handshake
from services.creek_vault_write import VaultWriteStatus, send_ingest
from tests.creek_revision_vault import CONTRACT_HEADER, FIXTURE, RevisionedCreek, capabilities

#: The reviewed Creek-Vault commit the snapshot was copied from (a git SHA, not a secret).
_PINNED_COMMIT: Final = "0ed554e5b2cb401d685f37f0e8bf229b681032b4"  # pragma: allowlist secret
_REVISION_MINOR: Final = "0.52"
_PINNED_MINOR: Final = "0.22"
_ENTRY_ID: Final = 7
_STALE: Final = "stale_revision"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _request(revision: int | None) -> VaultIngestRequest:
    """One Personal ingest of entry :data:`_ENTRY_ID` at ``revision``."""
    return VaultIngestRequest(
        entry_id=_ENTRY_ID,
        body="A page.",
        tier=VaultTierCeiling.PERSONAL,
        tier_ceiling=VaultTierCeiling.PERSONAL,
        created_at=datetime(2026, 12, 2, tzinfo=UTC),
        revision=revision,
    )


def test_the_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(FIXTURE / "vendor.json")
    manifest = _json(FIXTURE / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.52.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert JOURNAL_REVISIONS_SINCE_MINOR == _REVISION_MINOR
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


def test_the_published_revision_bounds_and_refusal_are_the_ones_adepthood_uses() -> None:
    """1 to 2**53 - 1 on both verbs, and ``stale_revision`` is terminal."""
    upsert = _json(FIXTURE / "schemas" / "JournalUpsertRequest.schema.json")
    query = _json(FIXTURE / "schemas" / "JournalWithdrawQuery.schema.json")
    for schema in (upsert, query):
        (bounded, _null) = schema["properties"]["revision"]["anyOf"]
        assert (bounded["minimum"], bounded["maximum"]) == (1, MAX_JOURNAL_REVISION)
    assert MAX_JOURNAL_REVISION == 9007199254740991
    assert FINAL_JOURNAL_REVISION == MAX_JOURNAL_REVISION
    assert _json(FIXTURE / "retry-policy.json")[_STALE] == "terminal"
    envelope = _json(FIXTURE / "schemas" / "ErrorEnvelope.schema.json")
    assert _STALE in envelope["$defs"]["ErrorCode"]["enum"]
    assert next_journal_revision(0) == 1
    assert next_journal_revision(MAX_JOURNAL_REVISION) == MAX_JOURNAL_REVISION


@pytest.mark.parametrize(
    ("handshake", "ordered"),
    [
        (capabilities(), True),
        (capabilities(flag=False), False),
        (capabilities(minors=["0.51", _PINNED_MINOR]), False),
        (capabilities() | {"journal_revisions": "true"}, False),
    ],
    ids=["0_52_with_flag", "no_flag", "0_52_not_listed", "flag_not_a_boolean"],
)
def test_revisions_are_ordered_only_by_a_vault_listing_0_52_with_the_flag(
    handshake: dict[str, Any], *, ordered: bool
) -> None:
    """The flag is read as a literal ``true``, and only counts beside a listed 0.52."""
    assert orders_journal_revisions(parse_handshake(handshake)) is ordered


@pytest.mark.asyncio
async def test_a_revisioned_put_matches_the_published_request_schema() -> None:
    """The body the adapter sends validates against the vendored 0.52 schema."""
    creek = RevisionedCreek()
    client = creek.client()
    await client.handshake()

    await client.ingest(_request(3))

    (put,) = creek.journal_requests("PUT")
    body = json.loads(put.content)
    jsonschema.validate(body, _json(FIXTURE / "schemas" / "JournalUpsertRequest.schema.json"))
    assert body["revision"] == 3
    assert put.headers[CONTRACT_HEADER] == _REVISION_MINOR
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_revisioned_delete_matches_the_published_query_schema() -> None:
    """``?revision=N`` in its canonical spelling, declared at 0.52."""
    creek = RevisionedCreek()
    client = creek.client()
    await client.handshake()

    result = await client.withdraw_journal_entry(_ENTRY_ID, 4)

    assert result.withdrawn
    (delete,) = creek.journal_requests("DELETE")
    query = dict(delete.url.params)
    jsonschema.validate(
        {"revision": int(query["revision"])},
        _json(FIXTURE / "schemas" / "JournalWithdrawQuery.schema.json"),
    )
    assert delete.url.query == b"revision=4"
    assert delete.headers[CONTRACT_HEADER] == _REVISION_MINOR
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_revisioned_vault_never_receives_an_unrevisioned_write() -> None:
    """A write with no revision is refused before the wire, so none escapes the ordering."""
    creek = RevisionedCreek()
    client = creek.client()
    await client.handshake()

    with pytest.raises(CreekVaultContractError):
        await client.ingest(_request(None))

    assert creek.journal_requests("PUT") == []
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_stale_put_is_a_superseded_write_never_resent() -> None:
    """``409 stale_revision`` on a PUT raises the terminal, content-free superseded error."""
    creek = RevisionedCreek()
    client = creek.client()
    await client.handshake()
    await client.withdraw_journal_entry(_ENTRY_ID, 5)

    with pytest.raises(CreekVaultStaleRevisionError) as raised:
        await client.ingest(_request(5))

    assert "A page." not in str(raised.value)
    assert creek.refused == [(str(_ENTRY_ID), 5)]
    await creek.aclose()


def _answering(status: HTTPStatus, body: dict[str, Any]) -> httpx.MockTransport:
    """A vault whose handshake is 0.52 and whose every other answer is ``body``."""

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=capabilities())
        return httpx.Response(status, json=body)

    return httpx.MockTransport(handler)


_STALE_BODY: Final = {"code": _STALE, "message": "stale", "request_id": "req-t"}


@pytest.mark.asyncio
async def test_a_stale_delete_is_a_contract_fault() -> None:
    """A withdrawal always erases, so Creek answering it stale is a broken contract."""
    async with httpx.AsyncClient(transport=_answering(HTTPStatus.CONFLICT, _STALE_BODY)) as http:
        client = HttpCreekVaultClient("https://v.example.test", "k", http_client=http)
        await client.handshake()
        with pytest.raises(CreekVaultContractError) as raised:
            await client.withdraw_journal_entry(_ENTRY_ID, 2)

    assert not isinstance(raised.value, CreekVaultStaleRevisionError)


@pytest.mark.asyncio
async def test_a_stale_answer_to_an_unrevisioned_put_is_not_read_as_superseded() -> None:
    """Only a write that carried a revision can be superseded; any other 409 is a fault."""
    old = capabilities(flag=False)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=old)
        return httpx.Response(HTTPStatus.CONFLICT, json=_STALE_BODY)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        client = HttpCreekVaultClient("https://v.example.test", "k", http_client=http)
        await client.handshake()
        with pytest.raises(CreekVaultContractError):
            await client.ingest(_request(1))


@pytest.mark.asyncio
async def test_the_write_service_reports_a_stale_put_as_superseded(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Superseded is settled: not retryable, logged content-free, and offered by a sort."""
    creek = RevisionedCreek()
    client = creek.client()
    await client.handshake()
    await client.withdraw_journal_entry(_ENTRY_ID, 9)

    request = replace(_request(9), body="Never in a log.")

    with caplog.at_level(logging.INFO):
        outcome = await send_ingest(client, request)

    assert outcome.status is VaultWriteStatus.SUPERSEDED
    assert not outcome.retryable
    assert outcome.vault_ref is None
    assert "Never in a log." not in caplog.text
    step = _VAULT_STEPS[VaultWriteStatus.SUPERSEDED]
    assert (step.offered, step.sorted, step.stop) == (True, False, None)
    await creek.aclose()
