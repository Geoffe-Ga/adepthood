"""Creek's ``/v1`` voice pass, declared at 0.50 without moving the 0.22 pin (#3816).

0.45 (Creek-Vault#2153) publishes ``voice-profiles``: ``POST
/v1/voice-profiles`` takes no body, answers ``202`` with a durable job handle,
and ``GET /v1/jobs/{job_id}`` serves the counts-only ``VoiceProfilesResponse``.
0.50 (Creek-Vault#2161) makes the pass a model's judgment and deletes the
keyword ranking 0.45 still ran. So adepthood offers the voice rung only to a
vault that advertises ``voice-profiles`` *and* lists 0.50, declares 0.50 on the
submit, and relays the writer's own provider key on it exactly as the
classification pass does (ADR 0009, amendment 2026-12-22): Creek honours a
relayed key on this route from 0.50 (``VOICE_REQUEST_KEY_SINCE_MINOR``).

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; the gate needs both halves of the handshake; the
submit is the published one; the job's counts parse and an unreadable or
over-ceiling result is refused; and a vault that does not offer the pass is sent
nothing. Expectations are literals, never values read off the pin, for the
reason ``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import copy
import hashlib
import json
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final
from uuid import UUID

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    VaultKeyProvider,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
    VaultProviderKey,
    VaultVoicePass,
)
from domain.vault_voice_profiles import VOICE_PROFILES_SINCE_MINOR, offers_voice_profiles
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_relay import forwarding_provider_key

#: The reviewed Creek-Vault merge of the model-judged voice pass, 0.50 (#2234; a git SHA).
_PINNED_COMMIT: Final = "2aad201d59c752250d2581390cf58b5425a553ec"  # pragma: allowlist secret
_FIXTURES: Final = Path(__file__).parent / "fixtures"
_ROOT: Final = _FIXTURES / "creek_voice_profiles_v050"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-050-voice-test-key"  # pragma: allowlist secret
#: A writer key in the request context, which the voice submit relays (ADR 0009, 2026-12-22).
_WRITER_SECRET: Final = "sk-voice-relayed"  # pragma: allowlist secret
_WRITER_KEY: Final = VaultProviderKey(provider=VaultKeyProvider.OPENAI, _secret=_WRITER_SECRET)
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_PROVIDER_HEADER: Final = "X-Creek-Provider"
_PROVIDER_KEY_HEADER: Final = "X-Creek-Provider-Key"
_VOICE_MINOR: Final = "0.50"
_VOICE_PATH: Final = "/v1/voice-profiles"
_CAPABILITIES_PATH: Final = "/v1/capabilities"
_JOB_ID: Final = "50505050-5050-4050-8050-505050505050"
_PROFILES: Final = 4
_SAMPLES_WRITTEN: Final = 37
_SAMPLES_REMOVED: Final = 2


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _capabilities() -> dict[str, Any]:
    """The 0.50 handshake: ``voice-profiles`` advertised and 0.50 listed."""
    return _json(_ROOT / "examples" / "capabilities" / "success.json")


def _accepted() -> dict[str, object]:
    """The published durable-admission body."""
    return {"status": "accepted", "job_id": _JOB_ID, "state": "queued"}


def _succeeded(result: dict[str, Any]) -> dict[str, object]:
    """A succeeded job status carrying ``result``."""
    return {"status": "ok", "job_id": _JOB_ID, "state": "succeeded", "result": result}


def _voice_result() -> dict[str, Any]:
    """Creek's own published voice result."""
    return _json(_ROOT / "examples" / "voice-profiles" / "success.json")


def test_the_0_50_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.50.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert VOICE_PROFILES_SINCE_MINOR == _VOICE_MINOR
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


def test_the_bodies_this_suite_serves_are_ones_creek_publishes() -> None:
    """The 202, the job status and its result validate; 0.50 and the name are advertised."""
    jsonschema.validate(_accepted(), _json(_ROOT / "schemas" / "JobAcceptedResponse.schema.json"))
    jsonschema.validate(
        _voice_result(), _json(_ROOT / "schemas" / "VoiceProfilesResponse.schema.json")
    )
    jsonschema.validate(
        _succeeded(_voice_result()), _json(_ROOT / "schemas" / "JobStatusResponse.schema.json")
    )
    capabilities = _capabilities()
    assert "voice-profiles" in capabilities["capabilities"]
    assert _VOICE_MINOR in capabilities["supported_contract_minors"]


class _VoiceVault:
    """A vault answering the handshake, the voice submit and its job, recording each request."""

    def __init__(self, capabilities: dict[str, Any], result: dict[str, Any] | None = None) -> None:
        """Serve ``capabilities`` at the handshake and ``result`` from the job."""
        self.capabilities = capabilities
        self.result = _voice_result() if result is None else result
        self.requests: list[httpx.Request] = []

    def paths(self) -> list[str]:
        """Every path this vault was sent, in order."""
        return [request.url.path for request in self.requests]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, the voice submit and the job read."""
        self.requests.append(request)
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(200, json=self.capabilities)
        if request.url.path == _VOICE_PATH:
            return httpx.Response(202, json=_accepted())
        return httpx.Response(200, json=_succeeded(self.result))


async def _handshaken(http: httpx.AsyncClient) -> HttpCreekVaultClient:
    """An adapter that has heard the handshake ``http`` serves."""
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    assert (await client.handshake()).available
    return client


def _without(capabilities: dict[str, Any], *, name: str | None = None) -> dict[str, Any]:
    """``capabilities`` less the advertised ``name``, or less 0.50 when no name is given."""
    changed = copy.deepcopy(capabilities)
    if name is None:
        changed["supported_contract_minors"] = [
            minor for minor in changed["supported_contract_minors"] if minor != _VOICE_MINOR
        ]
    else:
        changed["capabilities"] = [item for item in changed["capabilities"] if item != name]
    return changed


@pytest.mark.asyncio
async def test_a_0_50_vault_offering_voice_is_sent_the_published_submit() -> None:
    """No body, 0.50 declared, the pipeline ceiling, the writer's key; the job lands the counts."""
    vault = _VoiceVault(_capabilities())
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = await _handshaken(http)
        assert client.supports(CreekCapability.VOICE_PROFILES)
        assert offers_voice_profiles(client)
        with forwarding_provider_key(_WRITER_KEY):
            admitted = await client.voice_corpus()
        landed = await client.pipeline_job(admitted)

    submit = vault.requests[1]
    assert submit.method == "POST"
    assert submit.url.path == _VOICE_PATH
    assert submit.content == b""
    assert submit.headers[_CONTRACT_HEADER] == _VOICE_MINOR
    assert submit.headers[_CEILING_HEADER] == "personal"
    assert submit.headers[_PROVIDER_HEADER] == "openai"
    assert submit.headers[_PROVIDER_KEY_HEADER] == _WRITER_SECRET
    assert admitted == VaultPipelineJob(
        job_id=UUID(_JOB_ID), stage=VaultPipelineStage.VOICE, state=VaultPipelineJobState.QUEUED
    )
    assert landed == VaultVoicePass(
        profiles=_PROFILES, samples_written=_SAMPLES_WRITTEN, samples_removed=_SAMPLES_REMOVED
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capabilities",
    [
        pytest.param(_without(_capabilities(), name="voice-profiles"), id="0.50-no-capability"),
        pytest.param(_without(_capabilities()), id="capability-below-0.50"),
        pytest.param(
            _json(_FIXTURES / "creek_v1" / "examples" / "capabilities" / "success.json"),
            id="the-pin-only",
        ),
    ],
)
async def test_a_vault_not_offering_the_model_judged_pass_is_sent_nothing(
    capabilities: dict[str, Any],
) -> None:
    """Below 0.50 the pass is keyword-ranked: refused locally, before any request is built."""
    vault = _VoiceVault(capabilities)
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = await _handshaken(http)
        assert not offers_voice_profiles(client)
        with pytest.raises(CreekCapabilityUnsupportedError):
            await client.voice_corpus()

    assert vault.paths() == [_CAPABILITIES_PATH]


@pytest.mark.asyncio
async def test_a_vault_that_does_not_spend_the_writers_vendor_is_sent_no_key() -> None:
    """The relay's own gate holds here too: a vendor the handshake omits never leaves."""
    capabilities = _capabilities()
    capabilities["request_key_providers"] = ["anthropic"]
    vault = _VoiceVault(capabilities)
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = await _handshaken(http)
        with forwarding_provider_key(_WRITER_KEY):
            await client.voice_corpus()

    submit = vault.requests[1]
    assert submit.url.path == _VOICE_PATH
    assert _PROVIDER_HEADER not in submit.headers
    assert _PROVIDER_KEY_HEADER not in submit.headers


@pytest.mark.asyncio
async def test_a_voice_submit_outside_any_relay_carries_no_key() -> None:
    """With no key in the request context, the submit departs keyless."""
    vault = _VoiceVault(_capabilities())
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = await _handshaken(http)
        await client.voice_corpus()

    assert _PROVIDER_KEY_HEADER not in vault.requests[1].headers


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "result",
    [
        pytest.param({**_voice_result(), "tier_ceiling": "intimate"}, id="wider-ceiling"),
        pytest.param({**_voice_result(), "profiles": "4"}, id="count-not-an-integer"),
        pytest.param({**_voice_result(), "samples_removed": -1}, id="negative-count"),
        pytest.param(
            {key: value for key, value in _voice_result().items() if key != "samples_written"},
            id="missing-count",
        ),
        pytest.param({**_voice_result(), "status": "partial"}, id="not-ok"),
    ],
)
async def test_an_unreadable_voice_result_is_refused_whole(result: dict[str, Any]) -> None:
    """A result outside the published shape is a payload fault, never a pass that landed."""
    vault = _VoiceVault(_capabilities(), result)
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = await _handshaken(http)
        admitted = await client.voice_corpus()
        assert isinstance(admitted, VaultPipelineJob)
        with pytest.raises(CreekVaultPayloadError):
            await client.pipeline_job(admitted)


@pytest.mark.asyncio
async def test_a_refused_voice_submit_raises_the_classified_failure() -> None:
    """Creek's own ``unavailable`` answer to the submit is an outage, not an admitted job."""
    refusal = _json(_ROOT / "examples" / "voice-profiles" / "unavailable-service.json")

    def _answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(HTTPStatus.OK, json=_capabilities())
        return httpx.Response(HTTPStatus.SERVICE_UNAVAILABLE, json=refusal)

    async with httpx.AsyncClient(transport=httpx.MockTransport(_answer)) as http:
        client = await _handshaken(http)
        with pytest.raises(CreekVaultUnavailableError):
            await client.voice_corpus()
