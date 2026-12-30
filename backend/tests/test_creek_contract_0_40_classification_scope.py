"""Creek contract 0.40's scoped classification, called without moving the 0.22 pin (#3859).

0.40 (Creek-Vault#2182) lets ``POST /v1/classifications`` carry
``journal_external_ids``: the writer's own journal entries, by the ids their
journal writes used. The pass then visits only those entries' fragments rather
than walking the whole corpus under the vault's content lock.

These tests drive the real adapter against a ``MockTransport`` vault and pin:
the snapshot is the producer's; a vault listing 0.40 is asked at 0.40 with a
body Creek's own 0.40 schema accepts, naming exactly the entry ids given; and a
vault that does not list 0.40 is asked nothing at all, so the Finish path can
never fall back to a whole-corpus pass by accident.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import hashlib
import json
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final
from uuid import uuid4

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapabilityUnsupportedError,
    VaultPipelineJob,
)
from domain.vault_classification_scope import CLASSIFICATION_SCOPE_SINCE_MINOR
from domain.vault_model_only import CreekVaultClassifierRefusedError
from services.creek_vault_client import HttpCreekVaultClient

#: The reviewed Creek-Vault merge of the 0.40 scope (#2187; a git SHA, not a secret).
_PINNED_COMMIT: Final = "79787ae7a09f019ce98cdfd8aa0168abaf3488fb"  # pragma: allowlist secret
_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_classification_scope_v040"
#: Creek's own synchronous classification example, which a keyword sort answers.
_SYNCHRONOUS_PASS: Final = Path(__file__).parent / "fixtures" / "creek_v1" / "examples" / "pipeline"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "contract-040-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CLASSIFY_PATH: Final = "/v1/classifications"
_SCOPE_MINOR: Final = "0.40"
_PINNED_MINOR: Final = "0.22"


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _capabilities_listing(*minors: str) -> dict[str, Any]:
    """The 0.40 capability document, listing only ``minors`` and adepthood's own pin."""
    document = _json(_ROOT / "examples" / "capabilities" / "success.json")
    return document | {"supported_contract_minors": [*minors, _PINNED_MINOR]}


class _ClassifyVault:
    """A vault answering its handshake and admitting any classification as a job."""

    def __init__(
        self, capabilities: dict[str, Any], *, answer: dict[str, Any] | None = None
    ) -> None:
        """Serve ``capabilities``; admit each classification as a job, or answer ``answer``."""
        self.capabilities = capabilities
        self.answer = answer
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record the request, then answer it."""
        self.requests.append(request)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.capabilities)
        if self.answer is not None:
            return httpx.Response(HTTPStatus.OK, json=self.answer)
        return httpx.Response(
            HTTPStatus.ACCEPTED,
            json={"status": "accepted", "job_id": str(uuid4()), "state": "queued"},
        )

    def classify_requests(self) -> list[httpx.Request]:
        """Every request that reached the classification route."""
        return [r for r in self.requests if r.url.path == _CLASSIFY_PATH]


async def _classify(
    vault: _ClassifyVault, entry_ids: tuple[int, ...], *, handshake_first: bool = True
) -> object:
    """Optionally handshake, then ask for the scoped pass through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        if handshake_first:
            await client.handshake()
        return await client.classify_journal_entries(entry_ids)


def test_the_snapshot_matches_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(_ROOT / "vendor.json")
    manifest = _json(_ROOT / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.40.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert CLASSIFICATION_SCOPE_SINCE_MINOR == _SCOPE_MINOR
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((_ROOT / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


@pytest.mark.asyncio
async def test_a_vault_listing_0_40_is_asked_for_exactly_the_named_entries() -> None:
    """One request, declared at 0.40, whose body Creek's 0.40 schema accepts."""
    vault = _ClassifyVault(_capabilities_listing(_SCOPE_MINOR))

    answer = await _classify(vault, (7, 12))

    assert isinstance(answer, VaultPipelineJob)
    (request,) = vault.classify_requests()
    assert request.headers[_CONTRACT_HEADER] == _SCOPE_MINOR
    body = json.loads(request.content)
    assert body["journal_external_ids"] == ["7", "12"]
    assert body["method"] == "llm"
    jsonschema.validate(body, _json(_ROOT / "schemas" / "ClassificationRequest.schema.json"))


@pytest.mark.asyncio
async def test_a_vault_without_0_40_is_asked_nothing() -> None:
    """A 0.39 vault refuses locally: no scoped body, and no whole-corpus pass either."""
    vault = _ClassifyVault(_capabilities_listing("0.39", "0.37", "0.34"))

    with pytest.raises(CreekCapabilityUnsupportedError):
        await _classify(vault, (7,))

    assert vault.classify_requests() == []


@pytest.mark.asyncio
async def test_a_client_that_has_not_handshaken_probes_before_it_asks() -> None:
    """A status-only Finish's request wrote nothing first, so the pass handshakes itself."""
    vault = _ClassifyVault(_capabilities_listing(_SCOPE_MINOR))

    answer = await _classify(vault, (7,), handshake_first=False)

    assert isinstance(answer, VaultPipelineJob)
    assert [request.url.path for request in vault.requests] == ["/v1/capabilities", _CLASSIFY_PATH]


@pytest.mark.asyncio
async def test_a_keyword_sort_answering_the_scoped_pass_is_refused() -> None:
    """A Finish's scoped pass admits only the model's answer, as the corpus pass does (#3817).

    A vault before Creek-Vault#2156 answers a keyless ``llm`` pass inline with
    ``method: "rules"``. The scoped pass reads its answer through the same
    reader as :meth:`~services.creek_vault_client.HttpCreekVaultClient.classify_corpus`,
    so that keyword sort is refused rather than taken for the entry's sort.
    """
    keyword_sort = _json(_SYNCHRONOUS_PASS / "success.json") | {"method": "rules"}
    vault = _ClassifyVault(_capabilities_listing(_SCOPE_MINOR), answer=keyword_sort)

    with pytest.raises(CreekVaultClassifierRefusedError):
        await _classify(vault, (7,))

    (request,) = vault.classify_requests()
    assert json.loads(request.content)["method"] == "llm"
