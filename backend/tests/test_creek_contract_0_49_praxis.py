"""Creek contract 0.49's praxis reads, called without moving the 0.22 pin (#3908).

0.49 (Creek-Vault#2184, merged as #2232) adds the ``praxis`` capability:
``GET /v1/praxis`` lists the ``04-Praxis`` pages the declared ceiling admits,
and ``GET /v1/praxis/{praxis_id}`` opens one with its markdown body.

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; a vault that advertises ``praxis`` and lists
0.49 is asked at 0.49 and ``personal``, and its published answers parse into
the domain values; a vault missing either half is asked nothing at all; an
answer outside the published vocabulary is refused whole rather than coerced;
and Creek's refusals reach the caller as the classified errors the dashboard
keys its states on.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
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

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultErrorCode,
    VaultPraxisKind,
    VaultPraxisStatus,
)
from domain.vault_praxis import (
    PRAXIS_PAGES_SINCE_MINOR,
    VaultPraxisCadence,
    VaultPraxisDerivation,
    VaultPraxisList,
    VaultPraxisRead,
)
from services.creek_vault_client import HttpCreekVaultClient, LocalFallbackCreekVaultClient
from services.creek_vault_praxis_wire import is_praxis_id, praxis_page_path

#: The reviewed Creek-Vault merge of the 0.49 praxis reads (#2232; a git SHA, not a secret).
_PINNED_COMMIT: Final = "232aa0ba0ef8644f375b2032947e94c7d2a5eafd"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_praxis_v049"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-049-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_LIST_PATH: Final = "/v1/praxis"
_PRAXIS_MINOR: Final = "0.49"
_PINNED_MINOR: Final = "0.22"
_PAGE_ID: Final = "praxis-frag-abc"
_MARKDOWN: Final = "# Morning sit\n\nTen minutes, before the phone.\n"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _cell(name: str) -> dict[str, Any]:
    """One of the vendored ``praxis`` example cells."""
    return _json(_ROOT / "examples" / "praxis" / f"{name}.json")


def _capabilities(*minors: str, praxis: bool = True) -> dict[str, Any]:
    """The 0.49 capability document, listing ``minors`` and the pin, with or without praxis."""
    document = _json(_ROOT / "examples" / "capabilities" / "success.json")
    names = [name for name in document["capabilities"] if praxis or name != "praxis"]
    return document | {
        "capabilities": names,
        "supported_contract_minors": [*minors, _PINNED_MINOR],
    }


def _page_answer(page: dict[str, Any] | None = None) -> dict[str, Any]:
    """A ``PraxisPageResponse`` built over the first page of the published listing."""
    first = _cell("success")["pages"][0] if page is None else page
    return {"status": "ok", "tier_ceiling": "personal", "page": first, "markdown": _MARKDOWN}


class _PraxisVault:
    """A vault answering its handshake, then every praxis read with one scripted answer."""

    def __init__(
        self,
        capabilities: dict[str, Any],
        *,
        status: int = HTTPStatus.OK,
        body: object = None,
    ) -> None:
        """Serve ``capabilities``; answer each praxis read ``status`` with ``body``."""
        self.capabilities = capabilities
        self.status = status
        self.body = _cell("success") if body is None else body
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record the request, then answer it."""
        self.requests.append(request)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.capabilities)
        return httpx.Response(self.status, json=self.body)

    def praxis_requests(self) -> list[httpx.Request]:
        """Every request that reached a praxis route."""
        return [r for r in self.requests if r.url.path.startswith(_LIST_PATH)]


async def _list(vault: _PraxisVault) -> VaultPraxisList:
    """Handshake, then list through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        return await client.list_praxis()


async def _open(vault: _PraxisVault, praxis_id: str = _PAGE_ID) -> VaultPraxisRead:
    """Handshake, then open one page through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        return await client.get_praxis(praxis_id)


def test_the_snapshot_matches_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.49.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert PRAXIS_PAGES_SINCE_MINOR == _PRAXIS_MINOR
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((_ROOT / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_the_domain_vocabularies_are_exactly_the_published_enums() -> None:
    """Each closed vocabulary is Creek's, member for member: none added, none missing."""
    defs = _json(_ROOT / "schemas" / "PraxisListResponse.schema.json")["$defs"]
    assert [m.value for m in VaultPraxisCadence] == defs["PraxisCadence"]["enum"]
    assert [m.value for m in VaultPraxisKind] == defs["PraxisKind"]["enum"]
    assert [m.value for m in VaultPraxisStatus] == defs["PraxisLifecycle"]["enum"]
    assert [m.value for m in VaultPraxisDerivation] == defs["PraxisDerivationSource"]["enum"]


@pytest.mark.asyncio
async def test_a_vault_offering_0_49_is_asked_at_0_49_and_personal_and_its_listing_parses() -> None:
    """One ``GET /v1/praxis``, declared at 0.49 and ``personal``; the published cell parses."""
    vault = _PraxisVault(_capabilities(_PRAXIS_MINOR))

    listing = await _list(vault)

    (request,) = vault.praxis_requests()
    assert request.method == "GET"
    assert request.url.path == _LIST_PATH
    assert request.headers[_CONTRACT_HEADER] == _PRAXIS_MINOR
    assert request.headers[_CEILING_HEADER] == "personal"
    assert request.content == b""
    assert listing.keyword_derived == 1
    daily, situational = listing.pages
    assert daily.praxis_id == _PAGE_ID
    assert daily.cadence is VaultPraxisCadence.DAILY
    assert daily.praxis_type is VaultPraxisKind.HABIT
    assert daily.status is VaultPraxisStatus.PROPOSED
    assert daily.model_made is True
    assert daily.sources[0].external_id == "entry-42"
    assert situational.model_made is False
    assert situational.sources[0].external_id is None


@pytest.mark.asyncio
async def test_the_published_empty_listing_parses_to_no_pages() -> None:
    """Nothing admitted is an empty list, not an error."""
    listing = await _list(_PraxisVault(_capabilities(_PRAXIS_MINOR), body=_cell("empty")))

    assert listing.pages == ()
    assert listing.keyword_derived == 0


@pytest.mark.parametrize(
    ("minors", "praxis"),
    [
        (("0.48", "0.43"), True),
        ((_PRAXIS_MINOR,), False),
    ],
    ids=["praxis-advertised-without-0.49", "0.49-listed-without-praxis"],
)
@pytest.mark.asyncio
async def test_a_vault_missing_either_half_is_asked_nothing(
    minors: tuple[str, ...], *, praxis: bool
) -> None:
    """Both reads refuse locally when the handshake lacks the capability or the minor."""
    vault = _PraxisVault(_capabilities(*minors, praxis=praxis))

    with pytest.raises(CreekCapabilityUnsupportedError):
        await _list(vault)
    with pytest.raises(CreekCapabilityUnsupportedError):
        await _open(vault)

    assert vault.praxis_requests() == []


def _off_schema_listings() -> list[dict[str, Any]]:
    """Listings one field or value away from the published shape."""
    success = _cell("success")
    first, second = success["pages"]
    sixth_type = first | {"praxis_type": "ritual"}
    third_hand = first | {"derivation": {"potential": "rules", "cadence": "model"}}
    with_tier = first | {"privacy_tier": "personal"}
    sourced_body = first | {"sources": [first["sources"][0] | {"body": "my words"}]}
    return [
        success | {"pages": [sixth_type, second]},
        success | {"pages": [third_hand, second]},
        success | {"pages": [with_tier, second]},
        success | {"pages": [sourced_body, second]},
        success | {"keyword_derived": 0},
        success | {"tier_ceiling": "intimate"},
        success | {"extra": True},
    ]


@pytest.mark.parametrize("body", _off_schema_listings())
@pytest.mark.asyncio
async def test_an_off_schema_listing_is_refused_whole(body: dict[str, Any]) -> None:
    """An unknown value is never coerced, and a wrong keyword count is never believed."""
    vault = _PraxisVault(_capabilities(_PRAXIS_MINOR), body=body)

    with pytest.raises(CreekVaultPayloadError):
        await _list(vault)


@pytest.mark.asyncio
async def test_opening_a_page_declares_0_49_and_encodes_the_id_as_one_segment() -> None:
    """The page read names the id in one path segment and parses the body."""
    vault = _PraxisVault(_capabilities(_PRAXIS_MINOR), body=_page_answer())

    read = await _open(vault)

    (request,) = vault.praxis_requests()
    assert request.url.raw_path == f"{_LIST_PATH}/{_PAGE_ID}".encode()
    assert request.headers[_CONTRACT_HEADER] == _PRAXIS_MINOR
    assert request.headers[_CEILING_HEADER] == "personal"
    assert read.markdown == _MARKDOWN
    assert read.page.praxis_id == _PAGE_ID
    jsonschema.validate(_page_answer(), _json(_ROOT / "schemas" / "PraxisPageResponse.schema.json"))


def test_an_id_with_a_space_or_a_colon_is_percent_encoded() -> None:
    """Anything outside the unreserved set is escaped, so the id stays one segment."""
    assert praxis_page_path("praxis a:b") == "/v1/praxis/praxis%20a%3Ab"


@pytest.mark.parametrize("praxis_id", ["", "a/b", "line\nbreak", "x" * 513])
@pytest.mark.asyncio
async def test_a_malformed_id_is_refused_before_any_request(praxis_id: str) -> None:
    """An id the contract could not name is never sent."""
    vault = _PraxisVault(_capabilities(_PRAXIS_MINOR), body=_page_answer())

    assert is_praxis_id(praxis_id) is False
    with pytest.raises(ValueError, match="praxis id"):
        await _open(vault, praxis_id)

    assert vault.praxis_requests() == []


@pytest.mark.asyncio
async def test_an_answer_naming_another_page_is_refused() -> None:
    """A page read that answers for a different id is unreadable, not the page asked for."""
    other = _cell("success")["pages"][1]
    vault = _PraxisVault(_capabilities(_PRAXIS_MINOR), body=_page_answer(other))

    with pytest.raises(CreekVaultPayloadError):
        await _open(vault)


@pytest.mark.asyncio
async def test_privacy_refused_reaches_the_caller_with_its_code() -> None:
    """Creek's one answer for missing, ambiguous and above-ceiling ids keeps its code."""
    vault = _PraxisVault(
        _capabilities(_PRAXIS_MINOR), status=HTTPStatus.FORBIDDEN, body=_cell("refusal")
    )

    with pytest.raises(CreekVaultContractError) as refused:
        await _open(vault)

    assert refused.value.code is VaultErrorCode.PRIVACY_REFUSED


@pytest.mark.asyncio
async def test_an_unavailable_vault_is_unavailable_not_refused() -> None:
    """Creek's ``503 unavailable`` cell is an outage, on the listing and on a page."""
    vault = _PraxisVault(
        _capabilities(_PRAXIS_MINOR),
        status=HTTPStatus.SERVICE_UNAVAILABLE,
        body=_cell("unavailable-service"),
    )

    with pytest.raises(CreekVaultUnavailableError):
        await _list(vault)
    with pytest.raises(CreekVaultUnavailableError):
        await _open(vault)


@pytest.mark.asyncio
async def test_a_transport_failure_is_unavailable() -> None:
    """A read that never landed is an outage, carrying only the static message."""

    def _down(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    async with httpx.AsyncClient(transport=httpx.MockTransport(_down)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        client.adopt_handshake(await _handshaken(_capabilities(_PRAXIS_MINOR)))
        with pytest.raises(CreekVaultUnavailableError, match=CreekCapability.PRAXIS.value):
            await client.list_praxis()


async def _handshaken(capabilities: dict[str, Any]) -> HandshakeResult:
    """A handshake result for ``capabilities``, read through a throwaway adapter."""
    vault = _PraxisVault(capabilities)
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        return await HttpCreekVaultClient(
            _VAULT_URL, _API_KEY, http_client=http, managed=True
        ).handshake()


@pytest.mark.asyncio
async def test_the_local_fallback_offers_no_praxis() -> None:
    """With no vault, both reads say unsupported rather than answering empty."""
    client = LocalFallbackCreekVaultClient()

    with pytest.raises(CreekCapabilityUnsupportedError):
        await client.list_praxis()
    with pytest.raises(CreekCapabilityUnsupportedError):
        await client.get_praxis(_PAGE_ID)
