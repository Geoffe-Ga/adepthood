"""PostgreSQL proof that finish-vs-join cannot erase a vault write."""

from __future__ import annotations

import asyncio
from typing import cast

import pytest
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultClient,
    CreekVaultPipelineClient,
    VaultClassificationPass,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
)
from domain.vault_access_log import VaultAccessPage
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import VaultPraxisList, VaultPraxisRead
from models.user import User
from models.vault_pipeline_follow_up import VaultPipelineFollowUp
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import creek_vault_pipeline_join as join
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
)
from services.creek_vault_pipeline import _commit_finished_run as commit_finished_run
from services.creek_vault_pipeline import _StageCounts as StageCounts
from services.creek_vault_pipeline_join import (
    lock_classification_scheduler,
    pending_follow_up,
    persist_follow_up_intent,
)
from services.vault_pass_start import drive_vault_pipeline
from tests.support.tick_vault import recover_on_ticks

pytestmark = pytest.mark.integration


class _SynchronousPipeline:
    """Counts-only pipeline double used after the database race is released."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.active_classifications = 0
        self.maximum_active_classifications = 0

    def supports(self, capability: CreekCapability, /) -> bool:
        """Advertise only the capability exercised by the scheduler."""
        return capability is CreekCapability.PIPELINE

    async def handshake(self) -> None:
        """Answer the tick's per-step handshake; this double's capabilities never change."""

    async def classify_corpus(self) -> VaultClassificationPass:
        """Record one synchronous, successful classification pass."""
        self.active_classifications += 1
        self.maximum_active_classifications = max(
            self.maximum_active_classifications,
            self.active_classifications,
        )
        try:
            self.calls.append("classify")
            return VaultClassificationPass(
                total=2,
                classified=2,
                preserved_manual=0,
                preserved_llm=0,
                privacy_tiers_assigned=0,
                retiered=0,
                praxis_marked=0,
                tags_extracted=0,
                complete=True,
            )
        finally:
            self.active_classifications -= 1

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
        """Record each linker in its production order."""
        self.calls.append(stage.value)
        return VaultLinkPass(
            stage=stage,
            fragment_count=2,
            link_count=1,
            largest_cluster_fragments=1,
            clusters_split=0,
            oversized_discarded=0,
        )

    async def pipeline_job(
        self,
        _job: VaultPipelineJob,
        /,
    ) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
        """No call in this regression admits an asynchronous Creek job."""
        raise AssertionError("the synchronous pipeline returned no job id")


async def _pipeline_rows(engine: AsyncEngine, user_id: int) -> list[VaultPipelineRun]:
    """Read this regression's ordered scheduling ledger."""
    async with AsyncSession(engine) as session:
        result = await session.execute(
            select(VaultPipelineRun)
            .where(col(VaultPipelineRun.user_id) == user_id)
            .order_by(col(VaultPipelineRun.id))
        )
        return list(result.scalars().all())


async def _seed_active_import(engine: AsyncEngine) -> tuple[int, int]:
    """Persist one account and its already-admitted document classification."""
    async with AsyncSession(engine, expire_on_commit=False) as seed:
        user = User(
            email="vault-finish-join-race@example.test",
            password_hash="not-a-login-credential",  # pragma: allowlist secret
        )
        seed.add(user)
        await seed.flush()
        assert user.id is not None
        active = VaultPipelineRun(
            user_id=user.id,
            stage=VaultPipelineStage.CLASSIFY.value,
            trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
        seed.add(active)
        await seed.commit()
        assert active.id is not None
        return user.id, active.id


async def _assert_result_and_cleanup(
    engine: AsyncEngine,
    client: _SynchronousPipeline,
    user_id: int,
) -> None:
    """Assert exact convergence and remove the committed integration fixture."""
    rows = await _pipeline_rows(engine, user_id)
    assert [(row.stage, row.outcome) for row in rows] == [
        (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.EDDIES, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.THREADS, VaultPipelineOutcome.COMPLETED),
    ]
    assert rows[0].trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert rows[0].follow_up_trigger is None
    assert {row.trigger for row in rows[1:]} == {VaultPipelineTrigger.DOCUMENT_IMPORT.value}
    assert client.calls == ["classify", "embeddings", "eddies", "threads"]
    assert client.maximum_active_classifications == 1

    async with AsyncSession(engine) as checking:
        pending = await checking.scalar(
            select(VaultPipelineFollowUp).where(col(VaultPipelineFollowUp.user_id) == user_id)
        )
        assert pending is None
        await checking.execute(delete(User).where(col(User.id) == user_id))
        await checking.commit()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "terminal_reads_marker_first",
    [False, True],
    ids=("intent-wins", "terminalizer-wins"),
)
async def test_terminal_row_lock_cannot_erase_a_joining_write(
    pg_engine: AsyncEngine,
    monkeypatch: pytest.MonkeyPatch,
    *,
    terminal_reads_marker_first: bool,
) -> None:
    """A committed intent queues once even when terminalization owns the run."""
    client = _SynchronousPipeline()
    marker_persisted = asyncio.Event()
    release_terminalizer = asyncio.Event()
    original_persist = persist_follow_up_intent
    original_pending = pending_follow_up
    terminal_session: AsyncSession | None = None

    async def _observe_persisted_marker(
        session: AsyncSession,
        user_id: int,
        trigger: VaultPipelineTrigger,
    ) -> None:
        await original_persist(session, user_id, trigger)
        marker_persisted.set()

    # The join that persists the marker lives in the scheduler-row module.
    monkeypatch.setattr(join, "persist_follow_up_intent", _observe_persisted_marker)

    async def _hold_a_terminalizer_that_read_no_marker(
        session: AsyncSession,
        user_id: int,
        *,
        for_update: bool = False,
    ) -> VaultPipelineFollowUp | None:
        pending = await original_pending(
            session,
            user_id,
            for_update=for_update,
        )
        if terminal_reads_marker_first and session is terminal_session:
            assert pending is None
            await marker_persisted.wait()
        return pending

    # The terminalizer reads the marker through the driver's alias, the join through its own.
    monkeypatch.setattr(pipeline, "_pending_follow_up", _hold_a_terminalizer_that_read_no_marker)
    monkeypatch.setattr(join, "pending_follow_up", _hold_a_terminalizer_that_read_no_marker)

    user_id, run_id = await _seed_active_import(pg_engine)

    async def _terminalize_after_the_marker_is_visible() -> None:
        nonlocal terminal_session
        async with AsyncSession(pg_engine, expire_on_commit=False) as terminal:
            terminal_session = terminal
            await lock_classification_scheduler(terminal, user_id)
            result = await terminal.execute(
                select(VaultPipelineRun).where(col(VaultPipelineRun.id) == run_id).with_for_update()
            )
            locked = result.scalars().one()
            release_terminalizer.set()
            if not terminal_reads_marker_first:
                await marker_persisted.wait()
            await commit_finished_run(
                terminal,
                locked,
                VaultPipelineOutcome.COMPLETED,
                StageCounts(seen=1, touched=1),
            )

    terminalizer = asyncio.create_task(_terminalize_after_the_marker_is_visible())
    await release_terminalizer.wait()
    async with AsyncSession(pg_engine, expire_on_commit=False) as writer:
        await drive_vault_pipeline(
            writer,
            cast("CreekVaultClient", client),
            user_id=user_id,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
    await terminalizer

    async def _resolve(_session: AsyncSession, _user_id: int) -> CreekVaultPipelineClient:
        return cast("CreekVaultPipelineClient", client)

    await recover_on_ticks(
        async_sessionmaker(pg_engine, class_=AsyncSession, expire_on_commit=False), _resolve
    )

    await _assert_result_and_cleanup(pg_engine, client, user_id)
