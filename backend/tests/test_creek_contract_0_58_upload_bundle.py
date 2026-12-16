"""Creek contract 0.58: one ZIP of a folder's documents, filed member by member (#3884).

0.58 (Creek-Vault#2309) adds the ``upload-bundle`` capability -- ``POST
/v1/upload-bundles``, one ZIP and its declared members, each filed exactly as a
lone ``POST /v1/uploads`` of it would have been, answered one row per member in
declared order.

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; a vault offering the call is sent the published
body at 0.58 and the uploader's tier; the published answer parses; a vault that
does not offer it is sent nothing; an answer outside the published shape, or
one whose rows do not name the declared members in order, is refused whole;
Creek's refusals reach the caller classified; and a managed bundle over the
replay ceiling never leaves.
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Callable
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapabilityUnsupportedError,
    CreekCeilingUnrepresentableError,
    CreekVaultContractError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    VaultErrorCode,
    VaultTierCeiling,
)
from domain.vault_upload_bundle import (
    MAX_BUNDLE_MEMBERS,
    UPLOAD_BUNDLE_SINCE_MINOR,
    VaultBundleMemberOutcome,
    VaultBundleMemberStatus,
    VaultUploadBundleMember,
    VaultUploadBundleRequest,
    VaultUploadBundleResult,
)
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_upload_bundle_wire import UPLOAD_BUNDLES_PATH
from services.creek_vault_upload_limits import (
    MANAGED_UPLOAD_BODY_BYTES,
    ManagedUploadTooLargeError,
)

#: The reviewed Creek-Vault merge of bundle uploads, 0.58 (#2315; a git SHA, not a secret).
_PINNED_COMMIT: Final = "7c15c570503284a5b9bd9b6a0b43a5b634899ee2"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_upload_bundle_v058"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-058-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_PINNED_MINOR: Final = "0.22"
_ZIP_BASE64: Final = base64.b64encode(b"PK\x05\x06" + bytes(18)).decode()
_CREATED_AT: Final = datetime(2026, 12, 10, 9, 30, tzinfo=UTC)


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _cell(name: str) -> dict[str, Any]:
    """One of the vendored ``upload-bundle`` example cells."""
    return _json(_ROOT / "examples" / "upload-bundle" / f"{name}.json")


def _capabilities(*minors: str, offered: bool = True) -> dict[str, Any]:
    """The 0.58 capability document, listing ``minors`` and the pin."""
    document = _json(_ROOT / "examples" / "capabilities" / "success.json")
    names = [name for name in document["capabilities"] if offered or name != "upload-bundle"]
    return document | {"capabilities": names, "supported_contract_minors": [*minors, _PINNED_MINOR]}


def _declared() -> tuple[VaultUploadBundleMember, ...]:
    """The members the published success cell answers for, in its order."""
    return tuple(
        VaultUploadBundleMember(path=row["path"], external_id=row["external_id"])
        for row in _cell("success")["members"]
    )


def _request(
    *,
    tier: VaultTierCeiling = VaultTierCeiling.PERSONAL,
    content_base64: str = _ZIP_BASE64,
) -> VaultUploadBundleRequest:
    """One bundle declaring the success cell's members."""
    return VaultUploadBundleRequest(
        content_base64=content_base64,
        tier=tier,
        tier_ceiling=tier,
        created_at=_CREATED_AT,
        members=_declared(),
    )


class _BundleVault:
    """A vault answering its handshake, then every bundle with one scripted answer."""

    def __init__(
        self, capabilities: dict[str, Any], *, status: int = HTTPStatus.OK, body: object = None
    ) -> None:
        """Serve ``capabilities``; answer each bundle ``status`` with ``body``."""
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

    def sends(self) -> list[httpx.Request]:
        """Every request that reached the bundle route."""
        return [r for r in self.requests if r.url.path == UPLOAD_BUNDLES_PATH]


async def _send(
    vault: _BundleVault,
    request: VaultUploadBundleRequest | None = None,
    *,
    managed: bool = True,
) -> VaultUploadBundleResult:
    """Handshake, then send one bundle through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=managed)
        await client.handshake()
        return await client.upload_bundle(_request() if request is None else request)


def test_the_snapshot_matches_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.58.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert UPLOAD_BUNDLE_SINCE_MINOR == "0.58"
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((_ROOT / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_the_outcomes_and_the_member_bound_are_exactly_the_published_ones() -> None:
    """Outcome is Creek's enum, member for member; the bound is its ``maxItems``."""
    response = _json(_ROOT / "schemas" / "UploadBundleResponse.schema.json")
    request = _json(_ROOT / "schemas" / "UploadBundleRequest.schema.json")
    assert [m.value for m in VaultBundleMemberOutcome] == (
        response["$defs"]["UploadBundleOutcome"]["enum"]
    )
    assert request["properties"]["members"]["maxItems"] == MAX_BUNDLE_MEMBERS
    assert request["additionalProperties"] is False
    assert "if_exists" not in request["properties"]


@pytest.mark.asyncio
async def test_a_vault_offering_bundles_is_sent_the_published_body_at_0_58() -> None:
    """One ``POST``, at 0.58 and the uploader's tier, carrying exactly the published fields."""
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))

    result = await _send(vault)

    (request,) = vault.sends()
    assert request.method == "POST"
    assert request.headers[_CONTRACT_HEADER] == "0.58"
    assert request.headers[_CEILING_HEADER] == "personal"
    body = json.loads(request.content)
    assert set(body) == {"content_base64", "tier", "timestamp", "members"}
    assert body["content_base64"] == _ZIP_BASE64
    assert body["tier"] == "personal"
    assert body["timestamp"] == _CREATED_AT.isoformat()
    assert body["members"] == [{"path": m.path, "external_id": m.external_id} for m in _declared()]
    assert [m.status for m in result.members] == [
        VaultBundleMemberStatus.ACCEPTED,
        VaultBundleMemberStatus.ACCEPTED,
        VaultBundleMemberStatus.UNSUPPORTED_SOURCE,
        VaultBundleMemberStatus.DEFERRED,
    ]
    assert [m.fragment_id for m in result.members] == [
        "frag-3f9a01c2d4e5",
        "frag-6b2e47a0c913",
        None,
        None,
    ]
    assert result.members[2].code is VaultErrorCode.UNSUPPORTED_SOURCE


@pytest.mark.asyncio
async def test_an_open_bundle_is_filed_at_open() -> None:
    """The tier is the uploader's own, never widened."""
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))

    await _send(vault, _request(tier=VaultTierCeiling.OPEN))

    (request,) = vault.sends()
    assert request.headers[_CEILING_HEADER] == "open"
    assert json.loads(request.content)["tier"] == "open"


@pytest.mark.parametrize(
    "capabilities",
    [
        pytest.param(_capabilities("0.57"), id="advertised-but-no-minor"),
        pytest.param(_capabilities("0.58", offered=False), id="minor-but-not-advertised"),
    ],
)
@pytest.mark.asyncio
async def test_a_vault_not_offering_bundles_is_sent_nothing(
    capabilities: dict[str, Any],
) -> None:
    """Both halves are needed: the capability and a minor adepthood speaks."""
    vault = _BundleVault(capabilities)

    with pytest.raises(CreekCapabilityUnsupportedError):
        await _send(vault)

    assert vault.sends() == []


@pytest.mark.asyncio
async def test_an_intimate_bundle_is_refused_before_the_wire() -> None:
    """Intimate has no ``/v1`` spelling, so the bundle never leaves."""
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))

    with pytest.raises(CreekCeilingUnrepresentableError):
        await _send(vault, _request(tier=VaultTierCeiling.INTIMATE))

    assert vault.sends() == []


@pytest.mark.asyncio
async def test_a_managed_bundle_over_the_replay_ceiling_never_leaves() -> None:
    """The one-request ceiling holds a bundle as it holds one upload."""
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))
    oversized = base64.b64encode(bytes(MANAGED_UPLOAD_BODY_BYTES)).decode()

    with pytest.raises(ManagedUploadTooLargeError):
        await _send(vault, _request(content_base64=oversized))

    assert vault.sends() == []


@pytest.mark.asyncio
async def test_a_self_hosted_bundle_is_not_held_to_the_managed_ceiling() -> None:
    """The ceiling is the managed replay's, and a self-hosted vault has none."""
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))
    oversized = base64.b64encode(bytes(MANAGED_UPLOAD_BODY_BYTES)).decode()

    await _send(vault, _request(content_base64=oversized), managed=False)

    assert len(vault.sends()) == 1


def _swap_first_two(body: dict[str, Any]) -> None:
    """Answer the first two members out of their declared order."""
    rows = body["members"]
    rows[0], rows[1] = rows[1], rows[0]


@pytest.mark.parametrize(
    "mutate",
    [
        pytest.param(lambda b: b["members"][0].update(title="a.md"), id="extra-row-field"),
        pytest.param(lambda b: b.update(count=4), id="extra-envelope-field"),
        pytest.param(lambda b: b.update(status="partial"), id="status"),
        pytest.param(lambda b: b.update(tier_ceiling="intimate"), id="tier-ceiling"),
        pytest.param(lambda b: b["members"][0].update(outcome="kept"), id="outcome"),
        pytest.param(lambda b: b["members"][0].update(path="Daily/other.md"), id="path"),
        pytest.param(lambda b: b["members"][0].update(external_id="adepthood-x"), id="id"),
        pytest.param(lambda b: b["members"].pop(), id="missing-row"),
        pytest.param(lambda b: b["members"].append(b["members"][0]), id="extra-row"),
        pytest.param(_swap_first_two, id="out-of-order"),
        pytest.param(lambda b: b["members"][0].update(code="invalid_request"), id="stored-code"),
        pytest.param(lambda b: b["members"][3].update(fragment_id="frag-1"), id="deferred-ref"),
    ],
)
@pytest.mark.asyncio
async def test_an_answer_outside_the_published_shape_is_refused_whole(
    mutate: Callable[[dict[str, Any]], None],
) -> None:
    """Nothing is matched by guesswork: one stray row or field refuses the answer."""
    body = json.loads(json.dumps(_cell("success")))
    mutate(body)
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR), body=body)

    with pytest.raises(CreekVaultPayloadError):
        await _send(vault)


@pytest.mark.asyncio
async def test_a_stored_row_without_a_storable_ref_degrades_and_an_unknown_code_too() -> None:
    """No ref is invented, and a code adepthood does not know reads as a mishap."""
    body = json.loads(json.dumps(_cell("success")))
    body["members"][0]["fragment_id"] = "frag\nforged"
    body["members"][2]["code"] = "internal_error"
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR), body=body)

    result = await _send(vault)

    assert result.members[0].fragment_id is None
    assert result.members[0].status is VaultBundleMemberStatus.DEGRADED
    assert result.members[2].code is None
    assert result.members[2].status is VaultBundleMemberStatus.DEGRADED


@pytest.mark.parametrize(
    ("code", "status"),
    [
        (None, VaultBundleMemberStatus.DEGRADED),
        ("unsupported_capability", VaultBundleMemberStatus.CAPABILITY_UNSUPPORTED),
        ("incompatible_version", VaultBundleMemberStatus.CAPABILITY_UNSUPPORTED),
        ("privacy_refused", VaultBundleMemberStatus.DEGRADED),
    ],
)
@pytest.mark.asyncio
async def test_a_refused_member_reads_as_the_lone_upload_reads_its_code(
    code: str | None, status: VaultBundleMemberStatus
) -> None:
    """Closed to this caller is unsupported; any other refusal degrades."""
    body = json.loads(json.dumps(_cell("success")))
    body["members"][2]["code"] = code
    vault = _BundleVault(_capabilities(UPLOAD_BUNDLE_SINCE_MINOR), body=body)

    result = await _send(vault)

    assert result.members[2].status is status


@pytest.mark.asyncio
async def test_a_bundle_the_vault_cannot_read_is_a_contract_refusal() -> None:
    """``422 invalid_request``: the ZIP does not hold the declared members."""
    vault = _BundleVault(
        _capabilities(UPLOAD_BUNDLE_SINCE_MINOR),
        status=HTTPStatus.UNPROCESSABLE_ENTITY,
        body=_cell("malformed-input"),
    )

    with pytest.raises(CreekVaultContractError) as caught:
        await _send(vault)

    assert caught.value.code is VaultErrorCode.INVALID_REQUEST


@pytest.mark.asyncio
async def test_a_busy_vault_names_its_wait() -> None:
    """``503 temporarily_unavailable`` with ``Retry-After`` is a wait, as for one upload."""
    busy = {"code": "temporarily_unavailable", "message": "busy", "request_id": "r"}

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=_capabilities(UPLOAD_BUNDLE_SINCE_MINOR))
        return httpx.Response(
            HTTPStatus.SERVICE_UNAVAILABLE, json=busy, headers={"Retry-After": "12"}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        with pytest.raises(CreekVaultUnavailableError) as caught:
            await client.upload_bundle(_request())

    assert caught.value.code is VaultErrorCode.TEMPORARILY_UNAVAILABLE
    assert caught.value.retry_after_seconds == 12
