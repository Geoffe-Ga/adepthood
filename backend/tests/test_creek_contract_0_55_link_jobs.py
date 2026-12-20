"""Creek contract 0.55's paced link jobs, declared without moving the 0.22 pin.

0.55 (Creek-Vault#2192) answers ``POST /v1/links`` for ``eddies`` and
``threads`` with ``202`` and a durable job handle, as ``embeddings`` already
does, and runs the stage detached under the managed-vault CPU pacer. A caller
declaring 0.54 or earlier is served both stages synchronously with ``200``,
exactly as before. So adepthood declares 0.55 on those two submits, and only to
a vault whose handshake lists it; an older vault is asked what it is asked
today and answers inline.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Final
from uuid import UUID

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
)
from domain.vault_link_jobs import LINK_JOB_STAGES, LINK_JOBS_SINCE_MINOR
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault commit the snapshot was copied from (a git SHA, not a secret).
_PINNED_COMMIT: Final = "6adfdd6b0cbb4c1d60d66f4c8a17b1b94f422f30"  # pragma: allowlist secret
_FIXTURES: Final = Path(__file__).parent / "fixtures"
_ROOT: Final = _FIXTURES / "creek_link_jobs_v055"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-055-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_NO_MINOR: Final = "0.0"
#: Creek's own gate, as a literal: link jobs for the clustering stages (0.55).
_LINK_JOBS_SINCE: Final = (0, 55)
_LINK_JOBS_MINOR: Final = "0.55"
_PINNED_MINOR: Final = "0.22"
_LINKS: Final = "/v1/links"
_JOBS: Final = "/v1/jobs/"
_JOB_ID: Final = "55555555-5555-4555-8555-555555555555"
_FRAGMENTS: Final = 12
_LINK_COUNT: Final = 7


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _minor(text: str) -> tuple[int, ...]:
    """A declared ``"0.55"``-style minor as comparable integers."""
    return tuple(int(part) for part in text.split("."))


def _link_result(stage: str) -> dict[str, object]:
    """Creek's ``LinkResponse`` for ``stage``, as the inline route and the job both serve it."""
    body = _json(_FIXTURES / "creek_v1" / "examples" / "pipeline" / "empty.json")
    body["method"] = stage
    body["fragment_count"] = _FRAGMENTS
    body["link_count"] = _LINK_COUNT
    return body


def _accepted() -> dict[str, object]:
    """The published durable-admission body."""
    return {"status": "accepted", "job_id": _JOB_ID, "state": "queued"}


def test_the_0_55_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.55.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert LINK_JOBS_SINCE_MINOR == _LINK_JOBS_MINOR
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
    """Both clustering submits, the 202 and the job's result validate; 0.55 is listed."""
    request = _json(_ROOT / "schemas" / "LinkRequest.schema.json")
    for stage in LINK_JOB_STAGES:
        jsonschema.validate({"method": stage.value}, request)
    jsonschema.validate(_accepted(), _json(_ROOT / "schemas" / "JobAcceptedResponse.schema.json"))
    for stage in LINK_JOB_STAGES:
        jsonschema.validate(
            _link_result(stage.value), _json(_ROOT / "schemas" / "LinkResponse.schema.json")
        )
    capabilities = _json(_ROOT / "examples" / "capabilities" / "success.json")
    assert _LINK_JOBS_MINOR in capabilities["supported_contract_minors"]


def test_only_the_two_clustering_stages_became_jobs_at_0_55() -> None:
    """``embeddings`` was already a job; eddies and threads are what 0.55 moved."""
    assert frozenset({VaultLinkStage.EDDIES, VaultLinkStage.THREADS}) == LINK_JOB_STAGES


class _LinkingVault:
    """A vault answering links as Creek does by the declared minor, recording what each declared."""

    def __init__(self, capabilities: dict[str, Any]) -> None:
        """Serve ``capabilities`` at the handshake."""
        self.capabilities = capabilities
        self.declared: dict[str, str | None] = {}
        self.submitted: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, a link submit, and the job read."""
        declared = request.headers.get(_CONTRACT_HEADER)
        path = request.url.path
        self.declared[path] = declared
        if path == "/v1/capabilities":
            return httpx.Response(200, json=self.capabilities)
        if path == _LINKS:
            method = json.loads(request.content)["method"]
            self.submitted.append(method)
            if _minor(declared or _NO_MINOR) >= _LINK_JOBS_SINCE:
                return httpx.Response(202, json=_accepted())
            return httpx.Response(200, json=_link_result(method))
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "job_id": _JOB_ID,
                "state": "succeeded",
                "result": _link_result(self.submitted[-1]),
            },
        )


async def _link(vault: _LinkingVault, stage: VaultLinkStage) -> tuple[object, bool, object]:
    """Handshake, submit ``stage``, and read its job if one was admitted."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        assert (await client.handshake()).available
        admitted = await client.link_corpus(stage)
        landed = (
            await client.pipeline_job(admitted)
            if isinstance(admitted, VaultPipelineJob)
            else admitted
        )
        return admitted, client.admits_link_jobs(), landed


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", [VaultLinkStage.EDDIES, VaultLinkStage.THREADS], ids=str)
async def test_a_vault_listing_0_55_admits_the_clustering_stage_as_a_job(
    stage: VaultLinkStage,
) -> None:
    """The submit alone declares 0.55, is answered 202, and the job lands the stage's counts."""
    vault = _LinkingVault(_json(_ROOT / "examples" / "capabilities" / "success.json"))
    admitted, admits, landed = await _link(vault, stage)

    assert vault.declared[_LINKS] == _LINK_JOBS_MINOR
    assert vault.declared["/v1/capabilities"] is None
    assert admits is True
    assert admitted == VaultPipelineJob(
        job_id=UUID(_JOB_ID),
        stage=VaultPipelineStage(stage.value),
        state=VaultPipelineJobState.QUEUED,
    )
    assert isinstance(landed, VaultLinkPass)
    assert (landed.stage, landed.fragment_count, landed.link_count) == (
        stage,
        _FRAGMENTS,
        _LINK_COUNT,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "snapshot",
    [
        pytest.param("creek_jobs_v029", id="lists-0.29-not-0.55"),
        pytest.param("creek_v1", id="lists-the-pin-only"),
    ],
)
@pytest.mark.parametrize("stage", [VaultLinkStage.EDDIES, VaultLinkStage.THREADS], ids=str)
async def test_an_older_vault_is_asked_at_the_pin_and_answers_inline(
    snapshot: str, stage: VaultLinkStage
) -> None:
    """Exactly what an older vault is asked today: the pin, and a synchronous answer."""
    vault = _LinkingVault(
        _json(_FIXTURES / snapshot / "examples" / "capabilities" / "success.json")
    )
    admitted, admits, _landed = await _link(vault, stage)

    assert vault.declared[_LINKS] == _PINNED_MINOR
    assert admits is False
    assert isinstance(admitted, VaultLinkPass)
    assert admitted.stage is stage
    assert f"{_JOBS}{_JOB_ID}" not in vault.declared


@pytest.mark.asyncio
async def test_embedding_preparation_keeps_the_pin_against_a_0_55_vault() -> None:
    """0.55 changes only the clustering stages, so the embeddings submit still declares 0.22."""
    vault = _LinkingVault(_json(_ROOT / "examples" / "capabilities" / "success.json"))
    await _link(vault, VaultLinkStage.EMBEDDINGS)

    assert vault.declared[_LINKS] == _PINNED_MINOR
