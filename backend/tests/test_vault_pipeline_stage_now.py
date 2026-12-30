"""``POST /vault/pipeline/stages/{stage}/run``: one row's "Retry" / "Complete".

The Corpus dashboard lists each stage's newest pass in a table, and each row
that is short of done carries its own button. This is the door behind it: it
queues *that one stage* for the caller's own vault, past its window, under the
``on_demand_stage`` scope, and answers ``202``.

Pinned here: the press runs the named rung and nothing after it; it is
idempotent for a rung already going (``202 already_running``, nothing queued);
a deeper pass another write left waiting keeps its own turn, neither folded into
the press nor dropped (#3874);
another rung going refuses it (``409``), as "Try to fix now" is refused; a
linker waits on what the ladder already makes it wait on -- a classification
that landed, and for eddies and threads a finished embeddings pass -- and says
so rather than running over nothing; it is the caller's own; and a vault that
is absent, out or without the pipeline is a sentence, not an error.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime
from http import HTTPStatus
from typing import cast

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekCapabilityUnsupportedError,
    CreekVaultPipelineClient,
    HandshakeResult,
    VaultLinkStage,
    VaultPipelineStage,
)
from domain.vault_access_log import VaultAccessPage
from domain.vault_pipeline_status import (
    VaultPipelineStatus,
    VaultStatusJob,
    VaultStatusJobKind,
    VaultStatusJobState,
)
from domain.vault_praxis import VaultPraxisList, VaultPraxisRead
from main import app
from models.vault_pipeline_follow_up import VaultPipelineFollowUp
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from schemas.corpus import CONSENT_RATE_LIMIT
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
)
from services.creek_vault_pipeline_scope import (
    STAGES_BY_TRIGGER,
    TRIGGER_DEPTH,
    WINDOW_FREE_TRIGGERS,
    due_stages,
    strongest_trigger,
)
from tests.support.tick_vault import held_by_bobs_worker, recover_on_ticks, settle_served_vault
from tests.test_corpus_import_complete import _signup
from tests.test_seed_run_vs_whole_corpus_pass import _receipt
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

_PRESSES_PER_MINUTE = int(CONSENT_RATE_LIMIT.split("/", maxsplit=1)[0])
_STAGE_SCOPE = VaultPipelineTrigger.ON_DEMAND_STAGE.value
_FOREIGN_JOB = "33333333-3333-4333-8333-333333333333"


def _path(stage: VaultPipelineStage | str) -> str:
    return f"/vault/pipeline/stages/{stage}/run"


class _UnreachableVault(_PipelineVaultDouble):
    """A connected vault that does not answer its handshake."""

    async def handshake(self) -> HandshakeResult:
        """Report no usable vault, as the adapter does for an outage."""
        return HandshakeResult.unavailable()

    def is_available(self) -> bool:
        """Report unavailable."""
        return False


class _NoPipelineVault(_PipelineVaultDouble):
    """A vault that takes writing but does not advertise the batch pipeline."""

    def supports(self, _capability: object, /) -> bool:
        """Advertise nothing."""
        return False


class _BusyVault(_PipelineVaultDouble):
    """A vault whose own status lists a durable job still running."""

    async def pipeline_status(self, _limit: int, /) -> VaultPipelineStatus:
        """Report one classification job going, as a pass started elsewhere reads."""
        return VaultPipelineStatus(
            folders=(),
            documents=(),
            documents_withheld=0,
            jobs=(
                VaultStatusJob(
                    job_id=_FOREIGN_JOB,
                    kind=VaultStatusJobKind.CLASSIFICATION,
                    method="llm",
                    state=VaultStatusJobState.RUNNING,
                    failure_code=None,
                    updated_at=datetime(2026, 11, 29, 17, 0, tzinfo=UTC),
                ),
            ),
        )

    async def list_praxis(self) -> VaultPraxisList:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def get_praxis(self, _praxis_id: str, /) -> VaultPraxisRead:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def access_log(self, _after: int, _limit: int, /) -> VaultAccessPage:
        """Refuse, as a vault predating contract 0.53's access log does."""
        raise CreekCapabilityUnsupportedError("the access log is not served by this double")


def _serve(double: _PipelineVaultDouble | LocalFallbackCreekVaultClient) -> None:
    app.dependency_overrides[get_creek_vault_client] = lambda: double


@pytest.fixture
def vault() -> Iterator[_PipelineVaultDouble]:
    """Serve a pipeline-capable vault for one test."""
    double = _PipelineVaultDouble()
    _serve(double)
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest_asyncio.fixture(autouse=True)
async def _settle() -> AsyncIterator[None]:
    """Never leave a continuation alive past its test, nor an override behind."""
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _rows(session: AsyncSession, user_id: int) -> list[VaultPipelineRun]:
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .order_by(col(VaultPipelineRun.id))
        .execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


def _run(
    user_id: int,
    stage: VaultPipelineStage,
    outcome: VaultPipelineOutcome = VaultPipelineOutcome.COMPLETED,
) -> VaultPipelineRun:
    """One earlier pass of ``stage``, as another occasion left it."""
    return VaultPipelineRun(
        user_id=user_id,
        stage=stage.value,
        trigger=VaultPipelineTrigger.BULK_IMPORT.value,
        outcome=outcome.value,
        attempt_count=0 if outcome is VaultPipelineOutcome.QUEUED else 1,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


async def _never_stepped(*_args: object) -> None:
    """The request ended between committing its row and stepping it."""


async def _seed(session: AsyncSession, *runs: VaultPipelineRun) -> None:
    for run in runs:
        session.add(run)
    await session.commit()


def _stage_scope_rows(rows: list[VaultPipelineRun]) -> list[tuple[str, str]]:
    """``(stage, outcome)`` of every row this door wrote."""
    return [(row.stage, row.outcome) for row in rows if row.trigger == _STAGE_SCOPE]


async def _pending_intent(session: AsyncSession, user_id: int) -> list[str]:
    """The scope another write left waiting for a classification, if any."""
    intents = await session.execute(
        select(col(VaultPipelineFollowUp.trigger)).where(
            col(VaultPipelineFollowUp.user_id) == user_id
        )
    )
    return list(intents.scalars().all())


def test_the_stage_scope_is_the_shallowest_and_climbs_nothing_after_its_rung() -> None:
    """A journal save joined to it still gets its own depth; a resumed rung has no successors."""
    scope = VaultPipelineTrigger.ON_DEMAND_STAGE

    assert TRIGGER_DEPTH[0] is scope
    assert STAGES_BY_TRIGGER[scope] == frozenset({VaultPipelineStage.CLASSIFY})
    assert scope in WINDOW_FREE_TRIGGERS
    closed_window = {VaultPipelineStage.CLASSIFY.value: datetime.now(UTC)}
    assert due_stages(scope, closed_window, datetime.now(UTC)) == (VaultPipelineStage.CLASSIFY,)
    assert strongest_trigger(scope.value, None) is scope
    assert (
        strongest_trigger(scope.value, VaultPipelineTrigger.JOURNAL_WRITE.value)
        is VaultPipelineTrigger.JOURNAL_WRITE
    )


@pytest.mark.asyncio
async def test_pressing_classify_runs_classification_and_nothing_after_it(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """202, then that one rung off-request: no linker follows a single-stage press."""
    headers, user_id = await _signup(async_client, "stage-now-classify")

    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json() == {"stage": "classify", "state": "started"}
    await settle_served_vault()
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("classify", "completed")]
    assert len(await _rows(db_session, user_id)) == 1
    assert vault.classification_calls == 1
    assert vault.link_stages == []


@pytest.mark.asyncio
async def test_pressing_a_linker_runs_that_linker_alone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Embeddings after a landed classification: one rung, one call, no reclassification."""
    headers, user_id = await _signup(async_client, "stage-now-embeddings")
    await _seed(db_session, _run(user_id, VaultPipelineStage.CLASSIFY))

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json() == {"stage": "embeddings", "state": "started"}
    await settle_served_vault()
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("embeddings", "completed")]
    assert vault.link_stages == [VaultLinkStage.EMBEDDINGS]
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_a_pressed_linker_reads_as_queued_before_it_is_sent(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The row is committed before the 202, so the dashboard's next read shows it going."""
    headers, user_id = await _signup(async_client, "stage-now-queued")
    await _seed(db_session, _run(user_id, VaultPipelineStage.CLASSIFY))
    monkeypatch.setattr("services.creek_vault_pipeline_single.take_first_step", _never_stepped)

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("embeddings", "queued")]
    assert vault.link_stages == []


@pytest.mark.asyncio
async def test_pressing_a_cluster_stage_after_embeddings_runs_it_alone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Eddies read the embedding cache; with a finished embeddings pass the press goes."""
    headers, user_id = await _signup(async_client, "stage-now-eddies")
    await _seed(
        db_session,
        _run(user_id, VaultPipelineStage.CLASSIFY),
        _run(user_id, VaultPipelineStage.EMBEDDINGS),
        _run(user_id, VaultPipelineStage.EDDIES, VaultPipelineOutcome.AMBIGUOUS),
    )

    resp = await async_client.post(_path(VaultPipelineStage.EDDIES), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    await settle_served_vault()
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("eddies", "completed")]
    assert vault.link_stages == [VaultLinkStage.EDDIES]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stage", "earlier"),
    [
        pytest.param(VaultPipelineStage.EMBEDDINGS, (), id="no-classification-ever-landed"),
        pytest.param(
            VaultPipelineStage.EMBEDDINGS,
            ((VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.FAILED),),
            id="classification-only-failed",
        ),
        pytest.param(
            VaultPipelineStage.EDDIES,
            ((VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),),
            id="eddies-before-any-embeddings",
        ),
        pytest.param(
            VaultPipelineStage.THREADS,
            (
                (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.INCOMPLETE),
                (VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.FAILED),
            ),
            id="threads-after-unfinished-embeddings",
        ),
    ],
)
async def test_a_stage_waiting_on_an_earlier_one_is_refused_and_queues_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    stage: VaultPipelineStage,
    earlier: tuple[tuple[VaultPipelineStage, VaultPipelineOutcome], ...],
) -> None:
    """The ladder's own prerequisites hold for a single press, and the refusal names them."""
    headers, user_id = await _signup(async_client, f"stage-now-waits-{stage.value}")
    await _seed(db_session, *(_run(user_id, was, outcome) for was, outcome in earlier))

    resp = await async_client.post(_path(stage), headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "stage_waiting_on_earlier"
    assert _stage_scope_rows(await _rows(db_session, user_id)) == []
    assert vault.link_stages == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "going", [VaultPipelineOutcome.QUEUED, VaultPipelineOutcome.ATTEMPTED], ids=str
)
async def test_pressing_a_stage_already_going_is_idempotent(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    going: VaultPipelineOutcome,
) -> None:
    """A second press of the same row is a 202 that queues nothing more."""
    headers, user_id = await _signup(async_client, f"stage-now-again-{going.value}")
    await _seed(
        db_session,
        _run(user_id, VaultPipelineStage.CLASSIFY),
        _run(user_id, VaultPipelineStage.EMBEDDINGS, going),
    )

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json() == {"stage": "embeddings", "state": "already_running"}
    assert _stage_scope_rows(await _rows(db_session, user_id)) == []
    assert vault.link_stages == []


@pytest.mark.asyncio
async def test_another_stage_going_refuses_the_press(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Single-flight per account, as for "Try to fix now": the page follows the one going."""
    headers, user_id = await _signup(async_client, "stage-now-other-going")
    await _seed(
        db_session, _run(user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.ATTEMPTED)
    )

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "pipeline_already_running"
    assert len(await _rows(db_session, user_id)) == 1
    assert vault.link_stages == []


@pytest.mark.asyncio
async def test_a_linker_is_not_sent_beside_a_pass_the_vault_itself_reports_going(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A pass started elsewhere holds the vault's lock; the linker would only be answered busy."""
    double = _BusyVault()
    _serve(double)
    headers, user_id = await _signup(async_client, "stage-now-vault-busy")
    await _seed(db_session, _run(user_id, VaultPipelineStage.CLASSIFY))

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "pipeline_already_running"
    assert _stage_scope_rows(await _rows(db_session, user_id)) == []
    assert double.link_stages == []


@pytest.mark.asyncio
async def test_a_press_that_loses_the_race_to_queue_its_stage_reads_as_already_running(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two workers, one row: the unique index admits one, and the loser says it is going."""
    headers, user_id = await _signup(async_client, "stage-now-race")
    await _seed(
        db_session,
        _run(user_id, VaultPipelineStage.CLASSIFY),
        _run(user_id, VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.QUEUED),
    )

    async def _nothing_seen(*_args: object) -> bool:
        return False

    # The other worker's row landed after this press read "nothing going".
    monkeypatch.setattr("services.vault_pipeline_stage_now._stage_going", _nothing_seen)
    monkeypatch.setattr("services.vault_pipeline_stage_now.pipeline_pass_in_flight", _nothing_seen)

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json() == {"stage": "embeddings", "state": "already_running"}
    assert _stage_scope_rows(await _rows(db_session, user_id)) == []
    assert vault.link_stages == []


@pytest.mark.asyncio
async def test_a_queued_linker_leaves_a_joined_writes_classification_intent_alone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The intent row asks for a classification; a linker neither spends it nor takes its scope."""
    headers, user_id = await _signup(async_client, "stage-now-intent")
    await _seed(db_session, _run(user_id, VaultPipelineStage.CLASSIFY))
    db_session.add(
        VaultPipelineFollowUp(user_id=user_id, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value)
    )
    await db_session.commit()

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("embeddings", "completed")]
    assert await _pending_intent(db_session, user_id) == [
        VaultPipelineTrigger.DOCUMENT_IMPORT.value
    ]
    assert vault.link_stages == [VaultLinkStage.EMBEDDINGS]
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_a_queued_classification_leaves_a_joined_writes_intent_alone(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Queued beside a waiting import, the press takes neither its scope nor its place (#3874)."""
    headers, user_id = await _signup(async_client, "stage-now-classify-intent-queued")
    db_session.add(
        VaultPipelineFollowUp(user_id=user_id, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value)
    )
    await db_session.commit()
    monkeypatch.setattr("services.vault_pass_start.take_first_step", _never_stepped)

    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("classify", "queued")]
    assert await _pending_intent(db_session, user_id) == [
        VaultPipelineTrigger.DOCUMENT_IMPORT.value
    ]
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_a_pressed_classification_runs_alone_and_the_waiting_import_then_climbs(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The press runs its one rung; landing it queues the import's own whole pass (#3874)."""
    headers, user_id = await _signup(async_client, "stage-now-classify-intent")
    imported = VaultPipelineTrigger.DOCUMENT_IMPORT.value
    db_session.add(VaultPipelineFollowUp(user_id=user_id, trigger=imported))
    await db_session.commit()

    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY), headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    pressed = await _rows(db_session, user_id)
    assert [(row.stage, row.trigger, row.outcome) for row in pressed] == [
        ("classify", _STAGE_SCOPE, "completed"),
        ("classify", imported, "queued"),
    ]
    assert vault.classification_calls == 1
    assert vault.link_stages == []
    assert await _pending_intent(db_session, user_id) == []

    await settle_served_vault()

    settled = await _rows(db_session, user_id)
    assert _stage_scope_rows(settled) == [("classify", "completed")]
    assert [(row.stage, row.outcome) for row in settled if row.trigger == imported] == [
        ("classify", "completed"),
        ("embeddings", "completed"),
        ("eddies", "completed"),
        ("threads", "completed"),
    ]
    assert vault.classification_calls == 2


@pytest.mark.asyncio
async def test_a_queued_stage_resumed_after_a_restart_runs_alone_too(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The process died after the 202: the next boot runs that rung, and still nothing after it."""
    headers, user_id = await _signup(async_client, "stage-now-restart")
    await _seed(db_session, _run(user_id, VaultPipelineStage.CLASSIFY))
    with monkeypatch.context() as died:
        died.setattr("services.creek_vault_pipeline_single.take_first_step", _never_stepped)
        resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=headers)
    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("embeddings", "queued")]

    async def _resolve(_session: AsyncSession, owner: int) -> CreekVaultPipelineClient:
        assert owner == user_id
        return cast("CreekVaultPipelineClient", vault)

    assert db_session.bind is not None
    factory = async_sessionmaker(db_session.bind, class_=AsyncSession, expire_on_commit=False)
    await recover_on_ticks(factory, _resolve)

    assert _stage_scope_rows(await _rows(db_session, user_id)) == [("embeddings", "completed")]
    assert vault.link_stages == [VaultLinkStage.EMBEDDINGS]
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_another_accounts_stage_going_blocks_nobody_else(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Every read is the caller's own: Bob's going rung is not Alice's, and stays untouched."""
    alice, alice_id = await _signup(async_client, "stage-now-alice")
    _bob, bob_id = await _signup(async_client, "stage-now-bob")
    await _seed(
        db_session,
        _run(alice_id, VaultPipelineStage.CLASSIFY),
        held_by_bobs_worker(
            _run(bob_id, VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.ATTEMPTED)
        ),
    )

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=alice)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json()["state"] == "started"
    await settle_served_vault()
    assert _stage_scope_rows(await _rows(db_session, alice_id)) == [("embeddings", "completed")]
    assert [(row.stage, row.outcome) for row in await _rows(db_session, bob_id)] == [
        ("embeddings", "attempted")
    ]
    assert vault.link_stages == [VaultLinkStage.EMBEDDINGS]


@pytest.mark.asyncio
async def test_a_stage_another_account_finished_does_not_satisfy_the_callers_prerequisite(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Bob's landed classification is not Alice's: her linker still waits on her own."""
    alice, alice_id = await _signup(async_client, "stage-now-own-prereq")
    _bob, bob_id = await _signup(async_client, "stage-now-other-prereq")
    await _seed(db_session, _run(bob_id, VaultPipelineStage.CLASSIFY))

    resp = await async_client.post(_path(VaultPipelineStage.EMBEDDINGS), headers=alice)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "stage_waiting_on_earlier"
    assert await _rows(db_session, alice_id) == []
    assert vault.link_stages == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("double", "status", "detail"),
    [
        pytest.param(
            LocalFallbackCreekVaultClient(),
            HTTPStatus.CONFLICT,
            "vault_not_connected",
            id="no-vault",
        ),
        pytest.param(
            _UnreachableVault(), HTTPStatus.SERVICE_UNAVAILABLE, "vault_unavailable", id="out"
        ),
        pytest.param(
            _NoPipelineVault(), HTTPStatus.CONFLICT, "pipeline_unsupported", id="no-pipeline"
        ),
    ],
)
async def test_a_vault_that_cannot_run_a_stage_says_why_and_records_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    double: _PipelineVaultDouble | LocalFallbackCreekVaultClient,
    status: HTTPStatus,
    detail: str,
) -> None:
    """Each refusal is one closed token the dashboard words; no row is written."""
    headers, user_id = await _signup(async_client, f"stage-now-{detail}")
    _serve(double)

    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY), headers=headers)

    assert resp.status_code == status
    assert resp.json()["detail"] == detail
    assert await _rows(db_session, user_id) == []


@pytest.mark.asyncio
async def test_a_seed_run_still_sending_holds_the_press_back(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A stage beside a Seed run would fight it for the same small vault (#3855)."""
    headers, user_id = await _signup(async_client, "stage-now-seeding")
    await _receipt(db_session, user_id, datetime.now(UTC))

    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY), headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "seed_run_active"
    assert await _rows(db_session, user_id) == []
    assert vault.classification_calls == 0


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
@pytest.mark.parametrize("name", ["everything", "temporal", "rules"])
async def test_a_stage_this_ladder_does_not_have_is_refused_by_name(
    async_client: AsyncClient, db_session: AsyncSession, name: str
) -> None:
    """The path names a closed vocabulary; anything else is a 422, never a guess.

    ``temporal`` was a rung once (#3817). It is refused like any other word.
    """
    headers, user_id = await _signup(async_client, f"stage-now-{name}")

    resp = await async_client.post(_path(name), headers=headers)

    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _rows(db_session, user_id) == []


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_stage_presses_are_rate_limited_per_account(async_client: AsyncClient) -> None:
    """Each press may cost a whole pass of its stage, so the budget is the bulk press's."""
    headers, _ = await _signup(async_client, "stage-now-limit")
    other, _ = await _signup(async_client, "stage-now-limit-other")
    path = _path(VaultPipelineStage.CLASSIFY)
    for _ in range(_PRESSES_PER_MINUTE):
        resp = await async_client.post(path, headers=headers)
        assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
        await settle_served_vault()

    refused = await async_client.post(path, headers=headers)
    others = await async_client.post(path, headers=other)
    await settle_served_vault()

    assert refused.status_code == HTTPStatus.TOO_MANY_REQUESTS
    assert others.status_code == HTTPStatus.ACCEPTED


@pytest.mark.asyncio
async def test_a_stage_press_without_a_token_is_refused(async_client: AsyncClient) -> None:
    """Owner-only: there is no anonymous stage to start."""
    resp = await async_client.post(_path(VaultPipelineStage.CLASSIFY))

    assert resp.status_code == HTTPStatus.UNAUTHORIZED
