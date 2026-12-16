"""Two workers ticking at once on PostgreSQL advance one due row once (#3879).

Every web worker runs the vault pass tick, so two of them reaching the same due
row in the same instant is the ordinary case, not a race to be lucky about. The
lease's compare-and-set gives the row to one of them; the other finds nothing it
may take. The vault records every request, so a second submit -- of the queued
classification, or of the rung a landed one climbs to -- would show.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger
from services.creek_vault_pipeline_scope import FIRST_CHECK_SECONDS
from services.vault_pass_tick import tick_vault_passes
from tests.support.tick_vault import (
    CLASSIFICATION_JOB,
    CLASSIFICATIONS_PATH,
    EMBEDDING_JOB,
    JOBS_PREFIX,
    TickVault,
    tick_vault_client,
)

pytestmark = pytest.mark.integration

_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret
_FIRST_CHECK = timedelta(seconds=FIRST_CHECK_SECONDS)


@pytest_asyncio.fixture
async def account(pg_engine: AsyncEngine) -> AsyncIterator[int]:
    """One committed account, erased with its rows afterwards."""
    async with AsyncSession(pg_engine, expire_on_commit=False) as session:
        user = User(email=f"two-tickers-{uuid4()}@example.com", password_hash=_PASSWORD_HASH)
        session.add(user)
        await session.commit()
        assert user.id is not None
        user_id = user.id
    yield user_id
    async with AsyncSession(pg_engine) as session:
        await session.execute(delete(User).where(col(User.id) == user_id))
        await session.commit()


async def _seed(engine: AsyncEngine, user_id: int, now: datetime, **fields: object) -> None:
    """Commit one due classification row."""
    values: dict[str, object] = {
        "user_id": user_id,
        "stage": VaultPipelineStage.CLASSIFY.value,
        "trigger": VaultPipelineTrigger.BULK_IMPORT.value,
        "fragments_seen": 0,
        "fragments_touched": 0,
        "fragments_lost": 0,
        "next_check_at": now,
    }
    values.update(fields)
    async with AsyncSession(engine, expire_on_commit=False) as session:
        session.add(VaultPipelineRun(**values))
        await session.commit()


async def _rows(engine: AsyncEngine, user_id: int) -> list[VaultPipelineRun]:
    """This account's rows, oldest first."""
    async with AsyncSession(engine) as session:
        result = await session.execute(
            select(VaultPipelineRun)
            .where(col(VaultPipelineRun.user_id) == user_id)
            .order_by(col(VaultPipelineRun.id))
        )
        return list(result.scalars().all())


async def _two_workers_tick(engine: AsyncEngine, vault: TickVault, now: datetime) -> None:
    """Two workers, each with its own sessions, tick the same instant."""
    async with tick_vault_client(vault) as client:

        async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
            return client

        workers = [
            async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
            for _ in range(2)
        ]
        await asyncio.gather(*(tick_vault_passes(worker, _resolve, now=now) for worker in workers))


@pytest.mark.asyncio
async def test_two_tickers_submit_a_queued_classification_once(
    pg_engine: AsyncEngine, account: int
) -> None:
    """One admission, one job id, one next check: the other worker took nothing."""
    vault = TickVault()
    now = datetime.now(UTC)
    await _seed(pg_engine, account, now, outcome=VaultPipelineOutcome.QUEUED.value, attempt_count=0)

    await _two_workers_tick(pg_engine, vault, now)

    (row,) = await _rows(pg_engine, account)
    assert (row.outcome, row.job_id, row.attempt_count) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
        1,
    )
    assert row.next_check_at == now + _FIRST_CHECK
    assert row.resume_claim_id is None
    assert vault.count(CLASSIFICATIONS_PATH) == 1


@pytest.mark.asyncio
async def test_two_tickers_land_a_finished_job_and_submit_its_next_rung_once(
    pg_engine: AsyncEngine, account: int
) -> None:
    """One status read, one landing, one embeddings admission."""
    vault = TickVault()
    now = datetime.now(UTC)
    await _seed(
        pg_engine,
        account,
        now,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        attempt_count=1,
        job_id=CLASSIFICATION_JOB,
    )

    await _two_workers_tick(pg_engine, vault, now)

    rows = await _rows(pg_engine, account)
    assert [(row.stage, row.outcome, row.job_id) for row in rows] == [
        (
            VaultPipelineStage.CLASSIFY.value,
            VaultPipelineOutcome.COMPLETED.value,
            CLASSIFICATION_JOB,
        ),
        (VaultPipelineStage.EMBEDDINGS.value, VaultPipelineOutcome.ATTEMPTED.value, EMBEDDING_JOB),
    ]
    assert vault.count(f"{JOBS_PREFIX}{CLASSIFICATION_JOB}") == 1
    assert vault.link_methods == ["embeddings"]
