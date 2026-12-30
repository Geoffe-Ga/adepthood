"""Creek contract 0.61's ``split_route``, read without moving the 0.22 pin.

A classification pass publishes one ``inference_source``. When that route may
not see intimate content, the vault sends intimate fragments to its own model,
so one pass can use two routes and name one. 0.61 (Creek-Vault#1921) adds
``split_route`` to say so. Creek serves it only to a poll declaring 0.61 or
later, and omits it on a job recorded before it.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    VaultClassificationPass,
    VaultPipelineJob,
)
from domain.vault_inference_route import SPLIT_ROUTE_SINCE_MINOR
from domain.vault_model_only import ModelPraxisPass
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault merge of 0.61 (a git SHA, not a secret).
_PINNED_COMMIT: Final = "a7165dff7ccd8ece7584df3413790c1500b69e32"  # pragma: allowlist secret
_FIXTURES: Final = Path(__file__).parent / "fixtures"
_ROOT: Final = _FIXTURES / "creek_jobs_v061"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-061-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_SPLIT_MINOR: Final = "0.61"
_PINNED_MINOR: Final = "0.22"
_JOB_ID: Final = "61616161-6161-4161-8161-616161616161"
_JOB_PATH: Final = f"/v1/jobs/{_JOB_ID}"
_ABSENT: Final = object()


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _capabilities(snapshot: str = "creek_jobs_v061") -> dict[str, Any]:
    """The handshake one vendored snapshot publishes."""
    return _json(_FIXTURES / snapshot / "examples" / "capabilities" / "success.json")


def _status(**changes: object) -> dict[str, object]:
    """A succeeded classification job, with Creek's own example as its result."""
    result = _json(_ROOT / "examples" / "pipeline" / "success.json") | changes
    return {
        "status": "ok",
        "job_id": _JOB_ID,
        "state": "succeeded",
        "result": {key: value for key, value in result.items() if value is not _ABSENT},
        "failure_code": None,
    }


class _PassVault:
    """A vault whose one classification job has finished, recording each declared minor."""

    def __init__(self, capabilities: dict[str, Any], **changes: object) -> None:
        """Serve ``capabilities``, and Creek's example result with ``changes``."""
        self.capabilities = capabilities
        self.changes = changes
        self.declared: dict[str, str | None] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, the admission and the job read."""
        declared = request.headers.get(_CONTRACT_HEADER)
        self.declared[request.url.path] = declared
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=self.capabilities)
        if request.url.path == "/v1/classifications":
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _JOB_ID, "state": "queued"}
            )
        withheld = {} if declared == _SPLIT_MINOR else {"split_route": _ABSENT}
        return httpx.Response(200, json=_status(**{**self.changes, **withheld}))


async def _classified(vault: _PassVault) -> VaultClassificationPass:
    """Handshake, admit one classification, and read its finished job."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        assert (await client.handshake()).available
        admitted = await client.classify_corpus()
        assert isinstance(admitted, VaultPipelineJob)
        answer = await client.pipeline_job(admitted)
    assert isinstance(answer, VaultClassificationPass)
    return answer


def test_the_0_61_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.61.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert SPLIT_ROUTE_SINCE_MINOR == _SPLIT_MINOR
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
    """With the key true, false or absent, the job validates; and 0.61 is listed."""
    schema = _json(_ROOT / "schemas" / "JobStatusResponse.schema.json")
    for split in (True, False, _ABSENT):
        jsonschema.validate(_status(split_route=split), schema)
    assert _SPLIT_MINOR in _capabilities()["supported_contract_minors"]


@pytest.mark.asyncio
@pytest.mark.parametrize("split", [True, False])
async def test_a_0_61_vault_says_whether_the_pass_split(*, split: bool) -> None:
    """The named route and the split are both surfaced, on the vouched pass too."""
    vault = _PassVault(_capabilities(), split_route=split)
    answer = await _classified(vault)

    assert vault.declared[_JOB_PATH] == _SPLIT_MINOR
    assert isinstance(answer, ModelPraxisPass)
    assert answer.inference_source == "pool:creek"
    assert answer.split_route is split


@pytest.mark.asyncio
async def test_an_older_vault_never_hears_0_61_and_its_split_is_unknown() -> None:
    """A vault listing 0.56 is polled at 0.56, and silence is not read as ``False``."""
    vault = _PassVault(_capabilities("creek_jobs_v056"), split_route=True)
    answer = await _classified(vault)

    assert vault.declared[_JOB_PATH] == "0.56"
    assert answer.inference_source == "pool:creek"
    assert answer.split_route is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("changes", "source", "split"),
    [
        pytest.param({"split_route": _ABSENT}, "pool:creek", None, id="recorded-before-0.61"),
        pytest.param({"split_route": None}, "pool:creek", None, id="null"),
        pytest.param({"split_route": "true"}, "pool:creek", None, id="text"),
        pytest.param({"split_route": 1}, "pool:creek", None, id="number"),
        pytest.param({"inference_source": _ABSENT}, None, True, id="unlabelled-route"),
        pytest.param({"inference_source": "pool"}, None, True, id="unpublished-label"),
    ],
)
async def test_an_unreadable_route_answer_is_unknown_and_never_costs_the_pass(
    changes: dict[str, object], source: str | None, *, split: bool | None
) -> None:
    """The counts still land: only the fact that could not be read is dropped."""
    answer = await _classified(_PassVault(_capabilities(), **changes))

    assert (answer.inference_source, answer.split_route) == (source, split)
    assert (answer.total, answer.classified, answer.complete) == (12, 10, True)


@pytest.mark.asyncio
async def test_the_admission_keeps_the_pin_against_a_0_61_vault() -> None:
    """Only the read declares 0.61; the classification request stays on 0.22."""
    vault = _PassVault(_capabilities())
    await _classified(vault)

    assert vault.declared["/v1/classifications"] == _PINNED_MINOR
    assert vault.declared["/v1/capabilities"] is None
