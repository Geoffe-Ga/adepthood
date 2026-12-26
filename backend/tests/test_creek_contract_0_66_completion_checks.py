"""Creek contract 0.66: a vault says which tracked habits an entry says were done (#4159).

0.66 (Creek-Vault#2392) adds the ``completion-checks`` capability: ``POST
/v1/completion-checks`` reads one entry beside the habits and practices its
writer tracks. A model decides, or the vault refuses.

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; a vault offering the check is sent the published
body at 0.66 and the entry's tier; the published answers parse; a vault that does
not offer it, and an intimate entry, are sent nothing; an answer outside the
published shape is refused; every failure is a :class:`CreekVaultError` that
quotes nothing; and the writer's key rides only to a vault that advertises it.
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
    CreekCapabilityUnsupportedError,
    CreekCeilingUnrepresentableError,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    VaultKeyProvider,
    VaultProviderKey,
    VaultTierCeiling,
)
from domain.detection import DetectionCandidate
from domain.vault_completions import (
    COMPLETION_CHECKS_SINCE_MINOR,
    ChecksCompletions,
    VaultCompletionCheck,
    VaultCompletionCheckRequest,
)
from models.goal import Goal
from schemas.journal import JOURNAL_MESSAGE_MAX_LENGTH
from services.completion_candidates import MAX_CANDIDATES
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_completions_wire import COMPLETION_CHECKS_PATH
from services.creek_vault_departures import (
    _VAULT_TOTAL_DEADLINE_SECONDS,
    _completion_check_departures,
)
from services.creek_vault_relay import (
    PROVIDER_HEADER,
    PROVIDER_KEY_HEADER,
    forwarding_provider_key,
)
from services.creek_vault_telemetry import VaultCallTimedOutError

#: The reviewed Creek-Vault merge of the completion check, 0.66 (#2491; a git SHA, not a secret).
_PINNED_COMMIT: Final = "4e299ee561015629945356b748f96d3bf8a9d95c"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_completion_checks_v066"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-066-test-key"  # pragma: allowlist secret
_WRITER_SECRET: Final = "sk-proj-contract066writerkey"  # pragma: allowlist secret
_WRITER_KEY: Final = VaultProviderKey(provider=VaultKeyProvider.OPENAI, _secret=_WRITER_SECRET)
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_BODY: Final = "I drank 64 oz of water yesterday, and sat for a while."
_WATER: Final = DetectionCandidate(
    index=0, name="Water", target_type="habit", target_id=7, target_unit="oz"
)
_SITTING: Final = DetectionCandidate(index=1, name="Metta", target_type="practice", target_id=9)
_CANDIDATES: Final = (_WATER, _SITTING)


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _cell(name: str) -> dict[str, Any]:
    """One of the vendored ``completion-checks`` example cells."""
    return _json(_ROOT / "examples" / "completion-checks" / f"{name}.json")


def _schema(name: str) -> dict[str, Any]:
    """One of the vendored schemas."""
    return _json(_ROOT / "schemas" / f"{name}.schema.json")


def _capabilities(*minors: str, offered: bool = True) -> dict[str, Any]:
    """The 0.66 capability document, listing ``minors`` and the pin."""
    document = _json(_ROOT / "examples" / "capabilities" / "success.json")
    names = [name for name in document["capabilities"] if offered or name != "completion-checks"]
    return document | {"capabilities": names, "supported_contract_minors": [*minors, "0.22"]}


def _request(tier: VaultTierCeiling = VaultTierCeiling.PERSONAL) -> VaultCompletionCheckRequest:
    """One entry beside a habit and a practice."""
    return VaultCompletionCheckRequest(body=_BODY, tier_ceiling=tier, candidates=_CANDIDATES)


class _Vault:
    """A vault answering its handshake, then every check with one scripted answer."""

    def __init__(
        self,
        capabilities: dict[str, Any] | None = None,
        *,
        status: int = HTTPStatus.OK,
        body: object = None,
        error: Exception | None = None,
    ) -> None:
        """Serve ``capabilities``; answer each check ``status`` with ``body``, or raise."""
        self.capabilities = _capabilities("0.66") if capabilities is None else capabilities
        self.status = status
        self.body = _cell("success") if body is None else body
        self.error = error
        self.checks: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake; record and answer everything else."""
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.capabilities)
        self.checks.append(request)
        if self.error is not None:
            raise self.error
        return httpx.Response(self.status, json=self.body)


async def _check(
    vault: _Vault, request: VaultCompletionCheckRequest | None = None
) -> VaultCompletionCheck:
    """Handshake, then ask for one check through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        return await client.check_completions(_request() if request is None else request)


def test_the_snapshot_matches_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.66.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert COMPLETION_CHECKS_SINCE_MINOR == "0.66"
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


def test_what_adepthood_may_send_fits_the_published_bounds() -> None:
    """No entry, candidate list or unit adepthood accepts is one Creek refuses for its size."""
    published = _schema("CompletionCheckRequest")
    candidate = published["$defs"]["CompletionCandidate"]["properties"]
    unit_column = Goal.__table__.c.target_unit  # type: ignore[attr-defined]  # SQLModel adds it

    assert published["properties"]["candidates"]["maxItems"] >= MAX_CANDIDATES
    assert published["properties"]["content"]["maxLength"] >= JOURNAL_MESSAGE_MAX_LENGTH
    assert candidate["unit"]["anyOf"][0]["maxLength"] >= unit_column.type.length


@pytest.mark.asyncio
async def test_a_vault_offering_the_check_is_sent_the_published_body_at_0_66() -> None:
    """One ``POST`` at 0.66 and the entry's tier; no row id of adepthood's leaves."""
    vault = _Vault()

    check = await _check(vault)

    (request,) = vault.checks
    assert request.method == "POST"
    assert request.url.path == COMPLETION_CHECKS_PATH == "/v1/completion-checks"
    assert request.headers[_CONTRACT_HEADER] == "0.66"
    assert request.headers[_CEILING_HEADER] == "personal"
    body = json.loads(request.content)
    jsonschema.validate(body, _schema("CompletionCheckRequest"))
    assert body == {
        "content": _BODY,
        "tier": "personal",
        "candidates": [
            {"index": 0, "name": "Water", "kind": "habit", "unit": "oz"},
            {"index": 1, "name": "Metta", "kind": "practice"},
        ],
    }
    assert check == VaultCompletionCheck(checked=True, hits=tuple(_cell("success")["hits"]))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("answer", "checked"),
    [(_cell("empty"), True), ({"status": "not_checked", "hits": []}, False)],
    ids=["a-model-found-nothing", "no-model-read-it"],
)
async def test_an_empty_answer_says_whether_a_model_read_the_entry(
    answer: dict[str, Any], checked: bool
) -> None:
    """``checked`` with no hits is never confused with ``not_checked``."""
    jsonschema.validate(answer, _schema("CompletionCheckResponse"))

    assert await _check(_Vault(body=answer)) == VaultCompletionCheck(checked=checked)


@pytest.mark.asyncio
async def test_the_route_that_answered_is_carried_back() -> None:
    """The receipt adepthood reads to say whose key paid."""
    answer = _cell("success") | {"inference_source": "request_key:openai"}
    jsonschema.validate(answer, _schema("CompletionCheckResponse"))

    assert (await _check(_Vault(body=answer))).inference_source == "request_key:openai"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        [],
        {},
        {"status": "checked"},
        {"status": "checked", "hits": {}},
        {"status": "looked", "hits": []},
        {"status": ["checked"], "hits": []},
        {"hits": []},
    ],
    ids=["a-list", "empty", "no-hits", "hits-an-object", "new-status", "listed-status", "none"],
)
async def test_an_answer_outside_the_published_shape_is_refused(answer: object) -> None:
    """An unreadable answer is never read as "you did none of these"."""
    with pytest.raises(CreekVaultPayloadError):
        await _check(_Vault(body=answer))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capabilities",
    [
        pytest.param(_capabilities("0.65"), id="advertised-but-no-minor"),
        pytest.param(_capabilities("0.66", offered=False), id="minor-but-not-advertised"),
    ],
)
async def test_a_vault_not_offering_the_check_is_sent_nothing(
    capabilities: dict[str, Any],
) -> None:
    """Both halves are needed: the capability and a minor adepthood speaks."""
    vault = _Vault(capabilities)

    with pytest.raises(CreekCapabilityUnsupportedError):
        await _check(vault)

    assert vault.checks == []


@pytest.mark.asyncio
async def test_an_intimate_entry_is_refused_before_the_wire() -> None:
    """Intimate has no ``/v1`` spelling, so neither the entry nor a habit's name leaves."""
    vault = _Vault()

    with pytest.raises(CreekCeilingUnrepresentableError):
        await _check(vault, _request(VaultTierCeiling.INTIMATE))

    assert vault.checks == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("vault", "expected"),
    [
        pytest.param(
            _Vault(status=HTTPStatus.SERVICE_UNAVAILABLE, body=_cell("unavailable-service")),
            CreekVaultUnavailableError,
            id="no-model",
        ),
        pytest.param(
            _Vault(status=HTTPStatus.FORBIDDEN, body=_cell("refusal")),
            CreekVaultContractError,
            id="refused",
        ),
        pytest.param(
            _Vault(error=httpx.ReadTimeout(_BODY)), VaultCallTimedOutError, id="timed-out"
        ),
        pytest.param(
            _Vault(error=httpx.ConnectError(_BODY)), CreekVaultUnavailableError, id="down"
        ),
    ],
)
async def test_a_check_that_fails_is_classified_and_quotes_nothing(
    vault: _Vault, expected: type[CreekVaultError]
) -> None:
    """Every failure is a ``CreekVaultError`` with no writing and no cause attached."""
    with pytest.raises(expected) as raised:
        await _check(vault)

    assert _BODY not in str(raised.value)
    assert raised.value.__cause__ is None


@pytest.mark.asyncio
@pytest.mark.parametrize("advertised", [True, False], ids=["advertised", "not-advertised"])
async def test_the_writers_key_rides_only_to_a_vault_that_spends_it(advertised: bool) -> None:
    """The per-request relay, exactly as a reflection uses it."""
    capabilities = _capabilities("0.66")
    if not advertised:
        capabilities["request_key_providers"] = []
    vault = _Vault(capabilities)

    with forwarding_provider_key(_WRITER_KEY):
        await _check(vault)

    (request,) = vault.checks
    if advertised:
        assert request.headers[PROVIDER_HEADER] == "openai"
        assert request.headers[PROVIDER_KEY_HEADER] == _WRITER_SECRET
    else:
        assert PROVIDER_KEY_HEADER not in request.headers


@pytest.mark.parametrize(
    ("remaining", "expected"),
    [
        (None, _VAULT_TOTAL_DEADLINE_SECONDS),
        (4.0, 4.0),
        (_VAULT_TOTAL_DEADLINE_SECONDS + 1, _VAULT_TOTAL_DEADLINE_SECONDS),
    ],
    ids=["on-its-own", "little-left", "more-than-a-call"],
)
def test_a_check_departs_on_no_more_than_its_pass_has_left(
    remaining: float | None, expected: float
) -> None:
    """A check inside a pass can never outlast it; one asked alone gets a whole call."""
    assert _completion_check_departures(remaining).deadline == expected


def test_the_writing_and_the_names_stay_out_of_a_repr() -> None:
    """Neither the entry nor what its writer tracks can reach a log through a repr."""
    rendered = repr(_request()) + repr(
        VaultCompletionCheck(checked=True, hits=tuple(_cell("success")["hits"]))
    )

    assert _BODY not in rendered
    assert "Water" not in rendered
    assert "64 oz" not in rendered


def test_the_real_adapter_says_whether_it_can_be_asked() -> None:
    """The one runtime check the callers make holds for the production client."""
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY)

    assert isinstance(client, ChecksCompletions)
    assert client.offers_completion_checks() is False
