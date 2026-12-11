"""Every way a vault pass starts takes one step and returns, leaving the row to the tick (#3994).

A pass used to live in an asyncio task the request started, polling its job for
hours in whichever web worker took the request. Now each entry point records
its first rung, submits it -- or finds it must wait behind a pass already
going -- gives the row a ``next_check_at`` and returns: no task outlives the
request, and no request reads a vault job. These scenarios pin that for every
occasion that starts a pass, and that what the request leaves is a row the
tick carries to the end.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline_scope import FIRST_CHECK_SECONDS, VaultPipelineTrigger
from services.creek_vault_pipeline_single import queue_linker_alone
from services.vault_pass_start import drive_vault_pipeline
from tests.support.tick_vault import (
    CLASSIFICATION_JOB,
    CLASSIFICATIONS_PATH,
    EMBEDDING_JOB,
    JOBS_PREFIX,
    LINKS_PATH,
    TickVault,
    recover_on_ticks,
    tick_vault_client,
)

_OWNER = 1
_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret
_FIRST_CHECK = timedelta(seconds=FIRST_CHECK_SECONDS)

#: Every occasion that starts a pass from a request or a driver, and the rung
#: it submits first on an account whose vault has never been classified.
_OCCASIONS = (
    VaultPipelineTrigger.DOCUMENT_IMPORT,
    VaultPipelineTrigger.BULK_IMPORT,
    VaultPipelineTrigger.JOURNAL_WRITE,
    VaultPipelineTrigger.ON_DEMAND,
    VaultPipelineTrigger.ON_DEMAND_STAGE,
)


@pytest_asyncio.fixture
async def db_session(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncSession]:
    """A session over the file-backed database, where the tick's sessions get their own."""
    async with concurrent_session_factory() as session:
        session.add(User(id=_OWNER, email="start@example.com", password_hash=_PASSWORD_HASH))
        await session.commit()
        yield session


@pytest_asyncio.fixture
async def vault() -> AsyncIterator[tuple[TickVault, HttpCreekVaultClient]]:
    """A scripted vault whose classification job runs once before it lands, handshaken."""
    scripted = TickVault(script={CLASSIFICATION_JOB: ["running"]})
    async with AsyncExitStack() as stack:
        client = await stack.enter_async_context(tick_vault_client(scripted))
        await client.handshake()
        scripted.paths.clear()
        scripted.bodies.clear()
        yield scripted, client


async def _rows(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every row, oldest first, as committed."""
    session.expire_all()
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


def _aware(moment: datetime | None) -> datetime:
    """SQLite hands zoned columns back naive; read them as UTC."""
    assert moment is not None
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


@pytest.mark.asyncio
@pytest.mark.parametrize("trigger", _OCCASIONS)
async def test_each_occasion_submits_its_first_rung_and_returns_with_no_task_left(
    db_session: AsyncSession,
    vault: tuple[TickVault, HttpCreekVaultClient],
    trigger: VaultPipelineTrigger,
) -> None:
    """Classification is admitted, its handle committed, the row due in five seconds; no poll."""
    scripted, client = vault
    before = asyncio.all_tasks()
    started = datetime.now(UTC)

    await drive_vault_pipeline(db_session, client, user_id=_OWNER, trigger=trigger)

    assert asyncio.all_tasks() == before
    assert scripted.count(CLASSIFICATIONS_PATH) == 1
    assert not any(path.startswith(JOBS_PREFIX) for path in scripted.paths)
    (row,) = await _rows(db_session)
    assert (row.stage, row.outcome, row.job_id) == (
        VaultPipelineStage.CLASSIFY.value,
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
    )
    assert started + _FIRST_CHECK <= _aware(row.next_check_at) <= datetime.now(UTC) + _FIRST_CHECK
    assert (row.resume_claim_id, row.resume_claimed_at) == (None, None)
    assert await pipeline.pipeline_pass_in_flight(db_session, _OWNER)


@pytest.mark.asyncio
async def test_a_linker_pressed_alone_is_submitted_and_left_due(
    db_session: AsyncSession, vault: tuple[TickVault, HttpCreekVaultClient]
) -> None:
    """A pressed embeddings rung is admitted in its request, and only its job id outlives it."""
    scripted, client = vault
    before = asyncio.all_tasks()

    await queue_linker_alone(
        db_session, client, user_id=_OWNER, stage=VaultPipelineStage.EMBEDDINGS
    )

    assert asyncio.all_tasks() == before
    assert scripted.link_methods == ["embeddings"]
    assert not any(path.startswith(JOBS_PREFIX) for path in scripted.paths)
    (row,) = await _rows(db_session)
    assert (row.stage, row.outcome, row.job_id) == (
        VaultPipelineStage.EMBEDDINGS.value,
        VaultPipelineOutcome.ATTEMPTED.value,
        EMBEDDING_JOB,
    )
    assert row.next_check_at is not None
    assert row.resume_claim_id is None


@pytest.mark.asyncio
async def test_an_occasion_behind_a_pass_already_going_records_nothing_and_sends_nothing(
    db_session: AsyncSession, vault: tuple[TickVault, HttpCreekVaultClient]
) -> None:
    """It folds its scope into the classification going, whose row is already the tick's."""
    scripted, client = vault
    due = datetime.now(UTC) + _FIRST_CHECK
    going = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        attempt_count=1,
        job_id=CLASSIFICATION_JOB,
        next_check_at=due,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )
    db_session.add(going)
    await db_session.commit()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert scripted.paths == []
    (row,) = await _rows(db_session)
    assert row.follow_up_trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert _aware(row.next_check_at) == due


@pytest.mark.asyncio
async def test_what_a_request_leaves_is_carried_to_the_end_by_ticks_alone(
    db_session: AsyncSession,
    vault: tuple[TickVault, HttpCreekVaultClient],
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """An import's pass, started in its request, lands every rung once on later ticks."""
    scripted, client = vault
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        return client

    await recover_on_ticks(concurrent_session_factory, _resolve)

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (stage.value, VaultPipelineOutcome.COMPLETED.value) for stage in pipeline.LADDER
    ]
    assert scripted.count(CLASSIFICATIONS_PATH) == 1
    assert scripted.count(LINKS_PATH) == len(pipeline.LADDER) - 1
