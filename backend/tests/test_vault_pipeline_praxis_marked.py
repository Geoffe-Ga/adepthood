"""A classification row keeps how many fragments the model raised to praxis (#3814).

The Corpus dashboard says "Read for praxis" with that count. The owner's rule is
that nothing keyword-made is shown as progress ("I'd rather fail than pass on
keywords and rules"), and Creek's ``praxis_marked`` was keyword-made until
Creek-Vault#2158: through contract 0.42 it counted only what the keyword
signal table added after the model. From 0.43 it counts the model's raises
alone, and Creek serves the same body to every declared minor -- so what tells
the two apart is the vault's own ``supported_contract_minors``, not the minor
adepthood declares. A count is kept only from a vault that lists
:data:`PRAXIS_BY_MODEL_SINCE_MINOR`; from any other the column stays ``NULL``
and the dashboard shows no praxis line.

Pinned at three seams: the adapter (the count is vouched for only by a vault
listing the minor), the scheduler (the row stores it, for classification
alone), and the read (``GET /vault/pipeline`` carries it).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Final

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import (
    HandshakeResult,
    VaultClassificationPass,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
)
from domain.vault_model_only import (
    PRAXIS_BY_MODEL_SINCE_MINOR,
    model_praxis_count,
    vouch_praxis_count,
)
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger, drive_vault_pipeline
from services.creek_vault_pipeline_results import counts_from_result, persisted_counts
from tests.test_creek_vault_pipeline import _OWNER, _seed_owner

_FIXTURES: Final = Path(__file__).parent / "fixtures" / "creek_v1"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "praxis-marked-test-key"  # pragma: allowlist secret
_JOB_ID: Final = "55555555-5555-4555-8555-555555555555"
_CLASSIFICATIONS: Final = "/v1/classifications"
_JOBS: Final = "/v1/jobs/"
_MARKED: Final = 9
_VOUCHED: Final = 4
_FAST: Final = 0.001


def _example(capability: str, cell: str) -> dict[str, Any]:
    """One vendored ``/v1`` example body."""
    loaded: dict[str, Any] = json.loads(
        (_FIXTURES / "examples" / capability / f"{cell}.json").read_bytes()
    )
    return loaded


def _capabilities(*extra_minors: str) -> dict[str, Any]:
    """The vendored handshake, also listing ``extra_minors``."""
    loaded = _example("capabilities", "success")
    loaded["supported_contract_minors"] = [*extra_minors, *loaded["supported_contract_minors"]]
    return loaded


def _model_pass(praxis_marked: int) -> dict[str, Any]:
    """The vendored classification answer, as the model gave it, with this praxis count."""
    body = _example("pipeline", "success")
    body["method"] = "llm"
    body["praxis_marked"] = praxis_marked
    return body


class _PraxisVault:
    """A vault that admits one classification job and answers it with ``praxis_marked``."""

    def __init__(self, capabilities: dict[str, Any], praxis_marked: int = _MARKED) -> None:
        """Serve ``capabilities`` at the handshake and ``praxis_marked`` in the job."""
        self.capabilities = capabilities
        self.praxis_marked = praxis_marked

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, the admission and the poll."""
        path = request.url.path
        if path == "/v1/capabilities":
            return httpx.Response(200, json=self.capabilities)
        if path == _CLASSIFICATIONS:
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _JOB_ID, "state": "queued"}
            )
        assert path == f"{_JOBS}{_JOB_ID}"
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "job_id": _JOB_ID,
                "state": "succeeded",
                "result": _model_pass(self.praxis_marked),
            },
        )


async def _polled_pass(vault: _PraxisVault) -> VaultClassificationPass:
    """Handshake, admit one classification, and poll its job through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        assert (await client.handshake()).available
        admitted = await client.classify_corpus()
        assert isinstance(admitted, VaultPipelineJob)
        polled = await client.pipeline_job(admitted)
    assert isinstance(polled, VaultClassificationPass)
    return polled


def _pass(*, vouched: bool) -> VaultClassificationPass:
    """A clean model pass marking 4, from a vault that does or does not vouch the count."""
    bare = VaultClassificationPass(
        total=12,
        classified=10,
        preserved_manual=0,
        preserved_llm=0,
        privacy_tiers_assigned=0,
        retiered=0,
        praxis_marked=_VOUCHED,
        tags_extracted=0,
        complete=True,
    )
    minors = frozenset({PRAXIS_BY_MODEL_SINCE_MINOR} if vouched else {"0.42"})
    handshake = HandshakeResult(
        available=True,
        contract_version="0.22.0",
        ontology_version=None,
        capabilities=frozenset(),
        attestation=None,
        supported_contract_minors=minors,
    )
    return vouch_praxis_count(bare, handshake)


# --- the adapter ------------------------------------------------------------


def test_the_minor_is_the_one_after_classification_went_model_only() -> None:
    """0.42 made classification model-only; praxis followed at the next minor."""
    assert PRAXIS_BY_MODEL_SINCE_MINOR == "0.43"


@pytest.mark.asyncio
async def test_a_vault_listing_the_minor_vouches_its_praxis_count_as_the_models() -> None:
    """The count Creek published is carried as the model's own."""
    polled = await _polled_pass(_PraxisVault(_capabilities(PRAXIS_BY_MODEL_SINCE_MINOR)))

    assert polled.praxis_marked == _MARKED
    assert model_praxis_count(polled) == _MARKED


@pytest.mark.asyncio
async def test_a_vault_on_an_older_contract_vouches_for_no_praxis_count() -> None:
    """Through 0.42 the count is the keyword table's, so it is never read as the model's."""
    polled = await _polled_pass(_PraxisVault(_capabilities("0.42", "0.41")))

    assert polled.praxis_marked == _MARKED
    assert model_praxis_count(polled) is None


@pytest.mark.asyncio
async def test_a_synchronous_answer_is_vouched_the_same_way() -> None:
    """A compatible vault answering the counts inline is read through the same gate."""

    def _inline(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=_capabilities(PRAXIS_BY_MODEL_SINCE_MINOR))
        return httpx.Response(200, json=_model_pass(0))

    async with httpx.AsyncClient(transport=httpx.MockTransport(_inline)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        answered = await client.classify_corpus()

    assert isinstance(answered, VaultClassificationPass)
    assert model_praxis_count(answered) == 0


# --- the recorded counts ----------------------------------------------------


def test_a_vouched_count_is_what_the_row_will_store() -> None:
    """The vouched count, never the bare wire count."""
    _, counts = counts_from_result(_pass(vouched=True))

    assert counts.praxis_marked == _VOUCHED


def test_an_unvouched_count_stores_nothing() -> None:
    """A pass whose count may be keyword-made records no praxis count at all."""
    _, counts = counts_from_result(_pass(vouched=False))

    assert counts.praxis_marked is None


def test_a_linker_stage_never_records_a_praxis_count() -> None:
    """Praxis is read inside classification; no linker reports it."""
    link = VaultLinkPass(
        stage=VaultLinkStage.EDDIES,
        fragment_count=12,
        link_count=3,
        largest_cluster_fragments=4,
        clusters_split=0,
        oversized_discarded=0,
    )

    _, counts = counts_from_result(link)

    assert counts.praxis_marked is None


def test_a_reused_answer_keeps_its_praxis_count() -> None:
    """Another worker's published row is reused with its praxis count intact."""
    run = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        outcome=VaultPipelineOutcome.COMPLETED.value,
        fragments_seen=12,
        fragments_touched=10,
        fragments_lost=0,
        praxis_marked=_MARKED,
    )

    _, counts = persisted_counts(run)

    assert counts.praxis_marked == _MARKED


# --- the scheduler ------------------------------------------------------------


@pytest_asyncio.fixture
async def _owner(db_session: AsyncSession) -> None:
    """A live owner for the detached ladder, and an empty continuation registry."""
    await _seed_owner(db_session)
    await pipeline.close_vault_pipeline_tasks()


@pytest.fixture
def _fast_polls(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every poll and backoff in these scenarios is milliseconds."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", _FAST)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", _FAST)


async def _classification_row(session: AsyncSession, vault: _PraxisVault) -> VaultPipelineRun:
    """Drive one journal-write classification against ``vault``; answer its stored row."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
        )
        await pipeline.wait_for_vault_pipeline_tasks()
    await pipeline.close_vault_pipeline_tasks()
    session.expire_all()
    result = await session.execute(
        select(VaultPipelineRun).where(
            col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value
        )
    )
    return result.scalars().one()


@pytest.mark.asyncio
@pytest.mark.usefixtures("_owner", "_fast_polls")
@pytest.mark.parametrize("marked", [_MARKED, 0])
async def test_a_model_pass_stores_how_many_fragments_it_marked(
    db_session: AsyncSession, marked: int
) -> None:
    """The classification row keeps the count, zero included: zero is "nothing new"."""
    row = await _classification_row(
        db_session, _PraxisVault(_capabilities(PRAXIS_BY_MODEL_SINCE_MINOR), marked)
    )

    assert row.outcome == VaultPipelineOutcome.COMPLETED.value
    assert row.praxis_marked == marked


@pytest.mark.asyncio
@pytest.mark.usefixtures("_owner", "_fast_polls")
async def test_a_pass_on_an_older_contract_stores_no_praxis_count(
    db_session: AsyncSession,
) -> None:
    """The pass itself lands as before; only the count that may be keyword-made is left out."""
    row = await _classification_row(db_session, _PraxisVault(_capabilities("0.42")))

    assert row.outcome == VaultPipelineOutcome.COMPLETED.value
    assert (row.fragments_seen, row.fragments_touched) == (12, 10)
    assert row.praxis_marked is None


# --- the column ---------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("_owner")
@pytest.mark.parametrize(
    ("stage", "marked"),
    [(VaultPipelineStage.CLASSIFY, -1), (VaultPipelineStage.EDDIES, 0)],
)
async def test_the_column_holds_a_count_and_only_on_a_classification_row(
    db_session: AsyncSession, stage: VaultPipelineStage, marked: int
) -> None:
    """Negative counts and a praxis count on a linker row are refused by the CHECK."""
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage=stage.value,
            outcome=VaultPipelineOutcome.COMPLETED.value,
            fragments_seen=1,
            fragments_touched=1,
            fragments_lost=0,
            praxis_marked=marked,
        )
    )
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()
