"""What actually occasions a vault ontologization pass, driven through the routes.

The seam itself is covered in ``test_creek_vault_pipeline.py``. This module
answers the two questions that a test of the seam cannot: whether the write
paths reach it at all, and whether a person's writing survives it not working.
Since #3859 a journal save reaches none of it: only its Finish classifies, and
only that entry, through Creek's scoped pass.

Both matter more than they look. The user story is "journal *and* documents",
and a trigger hung off the journal path alone leaves exactly the corpus somebody
deliberately imported sitting inert -- which is the defect the pass exists to
fix. And the pass runs after a commit on both paths, so nothing it does may cost
the writer their entry or the uploader their document.
"""

from __future__ import annotations

import base64
from collections.abc import AsyncGenerator, Sequence
from http import HTTPStatus

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultClassification,
    VaultClassificationPass,
    VaultIngestAction,
    VaultIngestRequest,
    VaultIngestResult,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultReflection,
    VaultReflectionStatus,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
    VaultWheelBalance,
)
from domain.vault_access_log import VaultAccessPage
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import VaultPraxisList, VaultPraxisRead
from main import app
from models.journal_entry import JournalEntry
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_telemetry import VaultCallTimedOutError
from services.journal_vault_write import wait_for_deferred_journal_writes
from tests.support.tick_vault import settle_served_vault

_SIGNUP_PASSWORD = "correct-horse-battery-staple-42"  # pragma: allowlist secret
_IMPORT_PATH = "/corpus/import"
_JOURNAL_PATH = "/journal/"
_FILENAME = "field-notes.pdf"
_CONTENT_B64 = base64.b64encode(b"%PDF-1.7 a page of field notes").decode("ascii")
_ENTRY_BODY = "I sat with the thing I have been avoiding."

_PIPELINE_CAPABILITIES = frozenset(
    {CreekCapability.JOURNAL, CreekCapability.UPLOAD, CreekCapability.PIPELINE}
)


class _PipelineVaultDouble:
    """A vault that takes writing and advertises the batch pipeline.

    Written out in full rather than inheriting the shared no-pipeline base,
    because this is the one double in the suite whose pipeline half is the thing
    under test.
    """

    def __init__(self, *, pipeline_error: Exception | None = None) -> None:
        """Bind the failure, if any, that both pipeline calls should raise."""
        self.classification_calls = 0
        self.scoped_calls: list[tuple[int, ...]] = []
        self.link_stages: list[VaultLinkStage] = []
        self._pipeline_error = pipeline_error

    async def handshake(self) -> HandshakeResult:
        """Report available, advertising journal, upload and pipeline."""
        return HandshakeResult(
            available=True,
            contract_version=CONTRACT_VERSION,
            ontology_version="1.0.0",
            capabilities=_PIPELINE_CAPABILITIES,
            attestation=None,
        )

    def is_available(self) -> bool:
        """Always report available."""
        return True

    def supports(self, capability: CreekCapability, /) -> bool:
        """Report whether this double advertises ``capability``."""
        return capability in _PIPELINE_CAPABILITIES

    async def ingest(self, _request: VaultIngestRequest, /) -> VaultIngestResult:
        """Store the entry and hand back a ref."""
        return VaultIngestResult(stored=True, vault_ref="vault-ref-1")

    async def upload(self, _request: VaultUploadRequest, /) -> VaultUploadResult:
        """Store the document and hand back a ref."""
        return VaultUploadResult(
            stored=True,
            vault_ref="vault-fragment-1",
            action=VaultIngestAction.CREATED,
            tags=(),
        )

    async def classify(self, _body: str, _tier: VaultTierCeiling, /) -> VaultClassification:
        """Return no per-entry tags; this path does not exercise them."""
        return VaultClassification(tags=())

    async def reflect(
        self, _body: str, _tier: VaultTierCeiling, /, **_named: object
    ) -> VaultReflection:
        """Return an empty reflection; this path does not exercise it."""
        return VaultReflection(
            status=VaultReflectionStatus.EMPTY,
            notes=(),
            essay=None,
            essay_grounded=False,
            routed_tier=VaultTierCeiling.OPEN,
        )

    async def wheel(self) -> VaultWheelBalance:
        """Return an empty balance; this path does not exercise it."""
        return VaultWheelBalance(aspects=())

    async def classify_corpus(self) -> VaultClassificationPass:
        """Count the call, then fail or report a clean pass."""
        self.classification_calls += 1
        if self._pipeline_error is not None:
            raise self._pipeline_error
        return VaultClassificationPass(
            total=3,
            classified=3,
            preserved_manual=0,
            preserved_llm=0,
            privacy_tiers_assigned=0,
            retiered=0,
            praxis_marked=0,
            tags_extracted=0,
            complete=True,
        )

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass:
        """Record a Finish's scoped pass (#3859), then fail or report one fragment."""
        self.scoped_calls.append(tuple(entry_ids))
        if self._pipeline_error is not None:
            raise self._pipeline_error
        return VaultClassificationPass(
            total=1,
            classified=1,
            preserved_manual=0,
            preserved_llm=0,
            privacy_tiers_assigned=0,
            retiered=0,
            praxis_marked=0,
            tags_extracted=0,
            complete=True,
        )

    async def pipeline_status(self, _limit: int, /) -> VaultPipelineStatus:
        """Refuse, as a vault predating contract 0.34's status read does."""
        raise CreekCapabilityUnsupportedError("pipeline status is not served by this double")

    async def list_praxis(self) -> VaultPraxisList:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def get_praxis(self, _praxis_id: str, /) -> VaultPraxisRead:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def access_log(self, _after: int, _limit: int, /) -> VaultAccessPage:
        """Refuse, as a vault predating contract 0.53's access log does."""
        raise CreekCapabilityUnsupportedError("the access log is not served by this double")

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass:
        """Record the stage, then fail or report a clean pass."""
        self.link_stages.append(stage)
        if self._pipeline_error is not None:
            raise self._pipeline_error
        return VaultLinkPass(
            stage=stage,
            fragment_count=3,
            link_count=2,
            largest_cluster_fragments=2,
            clusters_split=0,
            oversized_discarded=0,
        )

    async def pipeline_job(
        self, _job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
        """Refuse: this synchronous route double never creates a durable job."""
        raise AssertionError("no durable job was admitted")


@pytest_asyncio.fixture
async def vault(request: pytest.FixtureRequest) -> AsyncGenerator[_PipelineVaultDouble, None]:
    """Install a pipeline-capable vault as the routes' dependency for one test."""
    double = _PipelineVaultDouble(**getattr(request, "param", {}))
    app.dependency_overrides[get_creek_vault_client] = lambda: double
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """Sign up a fresh user and return an Authorization header for it."""
    response = await client.post(
        "/auth/signup",
        json={"email": f"{username}@example.com", "password": _SIGNUP_PASSWORD},
    )
    assert response.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {response.json()['token']}"}


async def _runs(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every recorded pipeline attempt, in the order it was written."""
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_an_imported_document_alone_schedules_a_run(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A document import is enough on its own -- no journal entry required."""
    headers = await _signup(async_client, "pipeline-importer")

    response = await async_client.post(
        _IMPORT_PATH,
        json={
            "filename": _FILENAME,
            "content_base64": _CONTENT_B64,
            "classification": "personal",
        },
        headers=headers,
    )

    assert response.status_code == HTTPStatus.ACCEPTED
    assert vault.classification_calls == 1
    assert vault.link_stages == []
    # The request took the pass's first step and left the rest due (#3994), so
    # the reply says a pass is going.
    assert response.json()["vault_pass_running"] is True
    await settle_served_vault()
    assert vault.classification_calls == 1
    assert vault.link_stages == [
        VaultLinkStage.EMBEDDINGS,
        VaultLinkStage.EDDIES,
        VaultLinkStage.THREADS,
    ]
    assert len(await _runs(db_session)) == len(vault.link_stages) + 1


@pytest.mark.asyncio
async def test_a_journal_save_schedules_no_stage_and_its_finish_only_its_own_entry(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A save reaches no rung of the ladder; a Finish asks only for its entry (#3859)."""
    headers = await _signup(async_client, "pipeline-writer")
    # A Finish sorts only while the journal sorting switch is on (#4002).
    granted = await async_client.put(
        "/corpus/consent/journal", json={"granted": True}, headers=headers
    )
    assert granted.status_code == HTTPStatus.OK, granted.text

    response = await async_client.post(
        _JOURNAL_PATH, json={"message": _ENTRY_BODY}, headers=headers
    )

    assert response.status_code == HTTPStatus.CREATED
    assert vault.classification_calls == 0
    assert vault.link_stages == []
    assert vault.scoped_calls == []
    entry_id = int(response.json()["id"])
    finished = await async_client.patch(
        f"{_JOURNAL_PATH}{entry_id}", json={"status": "finished"}, headers=headers
    )
    assert finished.status_code == HTTPStatus.OK
    await wait_for_deferred_journal_writes()
    assert vault.scoped_calls == [(entry_id,)]
    assert vault.classification_calls == 0
    assert vault.link_stages == []
    assert await _runs(db_session) == []


@pytest.mark.parametrize(
    "vault",
    [
        {"pipeline_error": CreekVaultUnavailableError("vault call failed")},
        {"pipeline_error": VaultCallTimedOutError("creek vault call failed")},
    ],
    indirect=True,
)
@pytest.mark.asyncio
async def test_the_entry_persists_across_every_pipeline_failure_mode(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    vault: _PipelineVaultDouble,
) -> None:
    """A Finish whose pass the vault refuses, or never answers, still costs nobody their writing."""
    headers = await _signup(concurrent_async_client, "pipeline-degrader")
    # A Finish sorts only while the journal sorting switch is on (#4002).
    granted = await concurrent_async_client.put(
        "/corpus/consent/journal", json={"granted": True}, headers=headers
    )
    assert granted.status_code == HTTPStatus.OK, granted.text

    response = await concurrent_async_client.post(
        _JOURNAL_PATH, json={"message": _ENTRY_BODY}, headers=headers
    )
    entry_id = int(response.json()["id"])
    finished = await concurrent_async_client.patch(
        f"{_JOURNAL_PATH}{entry_id}", json={"status": "finished"}, headers=headers
    )
    await wait_for_deferred_journal_writes()

    assert response.status_code == HTTPStatus.CREATED
    assert finished.status_code == HTTPStatus.OK
    assert vault.scoped_calls == [(entry_id,)]
    async with concurrent_session_factory() as session:
        stored = await session.execute(
            select(JournalEntry).where(col(JournalEntry.message) == _ENTRY_BODY)
        )
        row = stored.scalars().first()
        assert row is not None
        assert row.status == "finished"


@pytest.mark.parametrize(
    "vault", [{"pipeline_error": CreekVaultUnavailableError("vault call failed")}], indirect=True
)
@pytest.mark.asyncio
async def test_a_failed_pipeline_still_returns_the_document_import_result(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    vault: _PipelineVaultDouble,
) -> None:
    """The uploader is told what became of their document, whatever the pass did."""
    headers = await _signup(concurrent_async_client, "pipeline-import-degrader")

    response = await concurrent_async_client.post(
        _IMPORT_PATH,
        json={
            "filename": _FILENAME,
            "content_base64": _CONTENT_B64,
            "classification": "personal",
        },
        headers=headers,
    )

    assert response.status_code == HTTPStatus.ACCEPTED
    assert response.json()["stored"] is True
    assert vault.classification_calls == 1
    async with concurrent_session_factory() as session:
        runs = await _runs(session)
        assert [run.outcome for run in runs] == [VaultPipelineOutcome.ATTEMPTED]
