"""Creek contracts 0.53 and 0.54: the access-log read and the on-behalf-of header (#3886).

0.53 (Creek-Vault#2210) adds the ``access-log`` capability -- ``GET
/v1/access-log?after=&limit=``, one page of a content-free, separately hash
chained record of every call that reached the vault, plus the head of the whole
log -- and an optional ``X-Creek-On-Behalf-Of`` header every versioned route
records on its rows. 0.54 (Creek-Vault#2213) adds ``operator_reason`` to a row
written under an operator grant.

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; a vault offering the read is asked at the
newest of 0.54/0.53 it lists and at ``open``; the published cells parse; a vault
that does not offer it is asked nothing; an answer outside the published shape
is refused whole; Creek's refusals reach the caller classified; and every
versioned call carries the session or ``background`` header.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Callable
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    CreekVaultPayloadError,
    VaultErrorCode,
)
from domain.vault_access_log import (
    ACCESS_LOG_SINCE_MINOR,
    OPERATOR_GRANT_SINCE_MINOR,
    VaultAccessHead,
    VaultAccessOutcome,
    VaultAccessPage,
    VaultOperatorReason,
    chain_extends,
)
from services.creek_vault_access_log_wire import access_log_path
from services.creek_vault_client import HttpCreekVaultClient, LocalFallbackCreekVaultClient
from services.creek_vault_on_behalf_of import (
    bind_request_session,
    is_session_of,
    session_on_behalf_of,
)

#: The reviewed Creek-Vault merge of operator grants, 0.54 (#2260; a git SHA, not a secret).
_PINNED_COMMIT: Final = "e9c7d9522aa998a3b35ed3c074ea0cde43f5e8ca"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_access_log_v054"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-053-test-key"  # pragma: allowlist secret
_SECRET: Final = "contract-053-signing-secret"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_ON_BEHALF_OF_HEADER: Final = "X-Creek-On-Behalf-Of"
_PATH: Final = "/v1/access-log"
_PINNED_MINOR: Final = "0.22"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _cell(name: str) -> dict[str, Any]:
    """One of the vendored ``access-log`` example cells."""
    return _json(_ROOT / "examples" / "access-log" / f"{name}.json")


def _capabilities(*minors: str, offered: bool = True) -> dict[str, Any]:
    """The 0.54 capability document, listing ``minors`` and the pin."""
    document = _json(_ROOT / "examples" / "capabilities" / "success.json")
    names = [name for name in document["capabilities"] if offered or name != "access-log"]
    return document | {"capabilities": names, "supported_contract_minors": [*minors, _PINNED_MINOR]}


class _AccessVault:
    """A vault answering its handshake, then every access-log read with one scripted answer."""

    def __init__(
        self, capabilities: dict[str, Any], *, status: int = HTTPStatus.OK, body: object = None
    ) -> None:
        """Serve ``capabilities``; answer each read ``status`` with ``body``."""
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

    def reads(self) -> list[httpx.Request]:
        """Every request that reached the access-log route."""
        return [r for r in self.requests if r.url.path == _PATH]


async def _read(vault: _AccessVault, after: int = 0, limit: int = 100) -> VaultAccessPage:
    """Handshake, then read one page through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        return await client.access_log(after, limit)


def test_the_snapshot_matches_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.54.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert (ACCESS_LOG_SINCE_MINOR, OPERATOR_GRANT_SINCE_MINOR) == ("0.53", "0.54")
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((_ROOT / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_the_domain_vocabularies_are_exactly_the_published_enums() -> None:
    """Outcome and operator reason are Creek's, member for member."""
    defs = _json(_ROOT / "schemas" / "AccessLogResponse.schema.json")["$defs"]
    assert [m.value for m in VaultAccessOutcome] == defs["AccessLogOutcome"]["enum"]
    assert [m.value for m in VaultOperatorReason] == defs["AccessLogOperatorReason"]["enum"]


@pytest.mark.asyncio
async def test_a_vault_listing_0_54_is_asked_at_0_54_and_open_and_the_page_parses() -> None:
    """One ``GET``, declared at 0.54 and ``open``; the published chain re-checks."""
    vault = _AccessVault(_capabilities(OPERATOR_GRANT_SINCE_MINOR, ACCESS_LOG_SINCE_MINOR))

    page = await _read(vault, after=0, limit=100)

    (request,) = vault.reads()
    assert request.method == "GET"
    assert dict(request.url.params) == {"after": "0", "limit": "100"}
    assert request.headers[_CONTRACT_HEADER] == "0.54"
    assert request.headers[_CEILING_HEADER] == "open"
    assert request.content == b""
    assert [row.seq for row in page.rows] == [1, 2, 3, 4]
    assert page.head == VaultAccessHead(seq=4, hash=_cell("success")["head"]["hash"])
    assert page.rows[3].operator_reason is VaultOperatorReason.OWNER_REQUESTED_SUPPORT
    assert page.rows[2].on_behalf_of is None
    assert chain_extends(VaultAccessHead.genesis(), page.rows)


@pytest.mark.asyncio
async def test_a_vault_listing_only_0_53_is_asked_at_0_53() -> None:
    """A vault before operator grants hears the minor it serves."""
    vault = _AccessVault(_capabilities(ACCESS_LOG_SINCE_MINOR), body=_cell("empty"))

    page = await _read(vault, after=7, limit=1)

    (request,) = vault.reads()
    assert request.headers[_CONTRACT_HEADER] == "0.53"
    assert dict(request.url.params) == {"after": "7", "limit": "1"}
    assert page.rows == ()
    assert page.head == VaultAccessHead.genesis()


@pytest.mark.parametrize(
    "capabilities",
    [
        pytest.param(_capabilities("0.52"), id="advertised-but-no-minor"),
        pytest.param(_capabilities("0.54", "0.53", offered=False), id="minor-but-not-advertised"),
    ],
)
@pytest.mark.asyncio
async def test_a_vault_not_offering_the_read_is_asked_nothing(capabilities: dict[str, Any]) -> None:
    """Both halves are needed: the capability and a minor adepthood speaks."""
    vault = _AccessVault(capabilities)

    with pytest.raises(CreekCapabilityUnsupportedError):
        await _read(vault)

    assert vault.reads() == []


@pytest.mark.parametrize(
    "mutate",
    [
        pytest.param(lambda b: b["rows"][0].update(path="/notes/a.md"), id="extra-row-field"),
        pytest.param(lambda b: b.update(tier_ceiling="open"), id="extra-envelope-field"),
        pytest.param(lambda b: b["rows"][0].update(at="2026-11-30T09:14:03+00:00"), id="at"),
        pytest.param(lambda b: b["rows"][0].update(prev="xyz"), id="prev"),
        pytest.param(lambda b: b["rows"][0].update(outcome="read"), id="outcome"),
        pytest.param(lambda b: b["rows"][0].update(on_behalf_of="has space"), id="on-behalf-of"),
        pytest.param(lambda b: b["rows"][3].update(operator_reason="curious"), id="reason"),
        pytest.param(lambda b: b["head"].update(seq=-1), id="head"),
    ],
)
@pytest.mark.asyncio
async def test_an_answer_outside_the_published_shape_is_refused_whole(
    mutate: Callable[[dict[str, Any]], None],
) -> None:
    """Nothing is copied and scrubbed: one stray field refuses the page."""
    body = json.loads(json.dumps(_cell("success")))
    mutate(body)
    vault = _AccessVault(_capabilities("0.54"), body=body)

    with pytest.raises(CreekVaultPayloadError):
        await _read(vault)


@pytest.mark.asyncio
async def test_a_refusal_reaches_the_caller_classified() -> None:
    """``privacy_refused`` (not the vault's sole consumer) is a contract error with its code."""
    vault = _AccessVault(_capabilities("0.54"), status=HTTPStatus.FORBIDDEN, body=_cell("refusal"))

    with pytest.raises(CreekVaultContractError) as caught:
        await _read(vault)

    assert caught.value.code is VaultErrorCode.PRIVACY_REFUSED


@pytest.mark.parametrize(("after", "limit"), [(-1, 10), (0, 0), (0, 501)])
def test_a_cursor_or_limit_creek_would_refuse_is_refused_before_the_wire(
    after: int, limit: int
) -> None:
    """``after`` at least 0; ``limit`` within the published 1..500."""
    with pytest.raises(ValueError, match="access log cursor"):
        access_log_path(after, limit)


@pytest.mark.asyncio
async def test_the_no_vault_client_has_no_access_log() -> None:
    """The local fallback raises unsupported rather than inventing an empty log."""
    with pytest.raises(CreekCapabilityUnsupportedError):
        await LocalFallbackCreekVaultClient().access_log(0, 10)


def test_a_session_id_is_opaque_published_shape_and_bound_to_its_account() -> None:
    """Pattern-valid, never ``background``, and verifiable only for the account it names."""
    value = session_on_behalf_of(7, "jti-abc", _SECRET)

    assert value.startswith("s_")
    assert len(value) == 34
    assert value.replace("_", "").isalnum()
    assert is_session_of(7, value, _SECRET)
    assert not is_session_of(8, value, _SECRET)
    assert not is_session_of(7, value, "another-secret")
    assert not is_session_of(7, "background", _SECRET)
    assert not is_session_of(7, "s_7f3a9c", _SECRET)
    assert session_on_behalf_of(7, "jti-abc", _SECRET) == value
    assert session_on_behalf_of(7, "jti-def", _SECRET) != value


async def _handshake_headers() -> httpx.Headers:
    """The headers of one versioned call (the access-log read) the adapter sends."""
    vault = _AccessVault(_capabilities("0.54"))
    await _read(vault)
    (request,) = vault.reads()
    return request.headers


@pytest.mark.asyncio
async def test_a_call_outside_any_request_says_background() -> None:
    """The recovery loop and every other pass carry the fixed ``background`` value."""
    headers = await _handshake_headers()

    assert headers[_ON_BEHALF_OF_HEADER] == "background"


@pytest.mark.asyncio
async def test_a_call_inside_a_writers_request_carries_their_session_id() -> None:
    """The token check binds the session; every versioned send carries it."""

    async def inside_request() -> httpx.Headers:
        bind_request_session(7, "jti-abc", _SECRET)
        return await _handshake_headers()

    headers = await asyncio.create_task(inside_request())

    assert headers[_ON_BEHALF_OF_HEADER] == session_on_behalf_of(7, "jti-abc", _SECRET)


@pytest.mark.asyncio
async def test_a_legacy_token_without_a_jti_sends_no_header() -> None:
    """No session to name is not the background either: the header is left off."""

    async def inside_request() -> httpx.Headers:
        bind_request_session(7, None, _SECRET)
        return await _handshake_headers()

    headers = await asyncio.create_task(inside_request())

    assert _ON_BEHALF_OF_HEADER not in headers
