"""Creek contract 0.56's ``interrupted`` job failure code, read without moving the 0.22 pin.

0.56 (Creek-Vault#2203) re-queues a ``/v1`` job cut off by a restart when the
vault next starts, so a poll that arrives first reads ``queued``. A job cut off
again after its last allowed resume is given up ``failed`` with
``failure_code: "interrupted"``. Creek serves that code only to a caller
declaring 0.56 or later; a caller declaring 0.55 or earlier is served ``null``
for the same job, which reads exactly like a job a dead worker lost.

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
    VaultJobFailureCode,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
)
from domain.vault_job_failure import (
    INTERRUPTED_SINCE_MINOR,
    JOB_FAILURE_CODE_SINCE_MINOR_BY_CODE,
    TRANSIENT_JOB_FAILURE_CODES,
    failure_code_is_final,
)
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault commit the snapshot was copied from (a git SHA, not a secret).
_PINNED_COMMIT: Final = "63c7e874d9a798331154d740221141826e8283eb"  # pragma: allowlist secret
_FIXTURES: Final = Path(__file__).parent / "fixtures"
_ROOT: Final = _FIXTURES / "creek_jobs_v056"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-056-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_NO_MINOR: Final = "0.0"
#: Creek's own gates, as literals: the ``failure_code`` key (0.26) and ``interrupted`` (0.56).
_FAILURE_CODE_KEY_SINCE: Final = (0, 26)
_INTERRUPTED_SINCE: Final = (0, 56)
_INTERRUPTED_MINOR: Final = "0.56"
_PINNED_MINOR: Final = "0.22"
_JOBS: Final = "/v1/jobs/"
_JOB_ID: Final = "56565656-5656-4656-8656-565656565656"
_INTERRUPTED: Final = "interrupted"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _minor(text: str) -> tuple[int, ...]:
    """A declared ``"0.56"``-style minor as comparable integers."""
    return tuple(int(part) for part in text.split("."))


def _failed_status(**extra: object) -> dict[str, object]:
    """A failed job-status document, with any 0.26+ fields the test adds."""
    return {"status": "ok", "job_id": _JOB_ID, "state": "failed", "result": None, **extra}


def test_the_0_56_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.56.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert INTERRUPTED_SINCE_MINOR == _INTERRUPTED_MINOR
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


def test_an_interrupted_document_is_one_creek_publishes() -> None:
    """The failed body this suite serves validates against the 0.56 schema, and 0.56 is listed."""
    schema = _json(_ROOT / "schemas" / "JobStatusResponse.schema.json")
    jsonschema.validate(_failed_status(failure_code=_INTERRUPTED), schema)
    jsonschema.validate(
        {"status": "ok", "job_id": _JOB_ID, "state": "queued", "result": None}, schema
    )
    capabilities = _json(_ROOT / "examples" / "capabilities" / "success.json")
    assert _INTERRUPTED_MINOR in capabilities["supported_contract_minors"]


def test_interrupted_is_published_at_0_56_and_is_retried() -> None:
    """The member, its minor, and its remedy: resubmit, because the finished work is kept."""
    assert VaultJobFailureCode.INTERRUPTED.value == _INTERRUPTED
    assert JOB_FAILURE_CODE_SINCE_MINOR_BY_CODE[VaultJobFailureCode.INTERRUPTED] == "0.56"
    assert VaultJobFailureCode.INTERRUPTED in TRANSIENT_JOB_FAILURE_CODES
    assert failure_code_is_final(VaultJobFailureCode.INTERRUPTED) is False


def _served_interrupted(declared: str | None) -> dict[str, object]:
    """A job given up after its last resume, as Creek serves it to a poll declaring ``declared``."""
    body = _failed_status()
    minor = _minor(declared or _NO_MINOR)
    if minor >= _FAILURE_CODE_KEY_SINCE:
        body["failure_code"] = _INTERRUPTED if minor >= _INTERRUPTED_SINCE else None
    return body


class _InterruptedVault:
    """A vault whose one admitted link job was given up, recording what each request declared."""

    def __init__(self, capabilities: dict[str, Any]) -> None:
        """Serve ``capabilities`` at the handshake."""
        self.capabilities = capabilities
        self.declared: dict[str, str | None] = {}
        self.served: list[dict[str, object]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, the embeddings admission, and the job read."""
        declared = request.headers.get(_CONTRACT_HEADER)
        self.declared[request.url.path] = declared
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=self.capabilities)
        if request.url.path == "/v1/links":
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _JOB_ID, "state": "queued"}
            )
        body = _served_interrupted(declared)
        self.served.append(body)
        return httpx.Response(200, json=body)


async def _admit_and_poll(vault: _InterruptedVault) -> object:
    """Handshake, admit one embeddings job, and poll it through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        assert (await client.handshake()).available
        admitted = await client.link_corpus(VaultLinkStage.EMBEDDINGS)
        assert isinstance(admitted, VaultPipelineJob)
        return await client.pipeline_job(admitted)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("snapshot", "declared", "code"),
    [
        pytest.param("creek_jobs_v056", _INTERRUPTED_MINOR, _INTERRUPTED, id="lists-0.56"),
        pytest.param("creek_link_jobs_v055", "0.41", None, id="lists-0.55-not-0.56"),
        pytest.param("creek_jobs_v029", "0.29", None, id="lists-0.29"),
    ],
)
async def test_the_poll_declares_0_56_only_to_a_vault_listing_it(
    snapshot: str, declared: str, code: str | None
) -> None:
    """0.56 if listed, else the newest older failure-code minor -- never one Creek would refuse."""
    vault = _InterruptedVault(
        _json(_FIXTURES / snapshot / "examples" / "capabilities" / "success.json")
    )
    polled = await _admit_and_poll(vault)

    assert vault.declared[f"{_JOBS}{_JOB_ID}"] == declared
    assert vault.served == [_failed_status(failure_code=code)]
    expected = VaultJobFailureCode.INTERRUPTED if code is not None else None
    assert polled == VaultPipelineJob(
        job_id=UUID(_JOB_ID),
        stage=VaultPipelineStage.EMBEDDINGS,
        state=VaultPipelineJobState.FAILED,
        failure_code=expected,
    )


@pytest.mark.asyncio
async def test_the_admission_keeps_the_pin_against_a_0_56_vault() -> None:
    """Only the read declares 0.56; the embeddings admission stays on 0.22."""
    vault = _InterruptedVault(_json(_ROOT / "examples" / "capabilities" / "success.json"))
    await _admit_and_poll(vault)

    assert vault.declared["/v1/links"] == _PINNED_MINOR
    assert vault.declared["/v1/capabilities"] is None
