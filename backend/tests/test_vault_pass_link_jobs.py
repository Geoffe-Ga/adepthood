"""Eddies and threads as resumable jobs, and an interrupted job, on ticks alone (#3995).

Creek 0.55 admits the two clustering stages as durable jobs, exactly as it
admits classification and embedding preparation; Creek 0.56 names a job its
restarted worker abandoned ``interrupted``. These scenarios drive a vault
serving both through nothing but ticks on an injected clock: the whole ladder
as four jobs, a job still ``queued`` after the vault restarted left to run, and
an interrupted job resubmitted after the lost-job cooldown under the attempt
bound and recorded when it spends the run. An older vault keeps answering the
clustering stages inline, which ``tests/test_vault_pass_tick.py`` pins.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta
from typing import Final

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import VaultJobFailureCode, VaultPipelineStage
from domain.vault_link_jobs import LINK_JOBS_SINCE_MINOR
from domain.vault_pass_waits import TICK
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    VaultPipelineTrigger,
    resume_vault_pipeline_runs,
)
from services.vault_pass_start import drive_vault_pipeline
from services.vault_pass_tick import tick_vault_passes
from tests.support.tick_vault import (
    CLASSIFICATIONS_PATH,
    EDDIES_JOB,
    FRAGMENTS,
    JOBS_PREFIX,
    LINKS_PATH,
    THREADS_JOB,
    VOICE_JOB,
    TickVault,
    link_job_capabilities,
    tick_vault_client,
)

_OWNER: Final = 1
_PASSWORD_HASH: Final = "not-a-real-hash"  # pragma: allowlist secret
_FIRST_CHECK: Final = TICK
_LOST_JOB_COOLDOWN: Final = timedelta(minutes=5)
_TICK: Final = _FIRST_CHECK
_MAX_TICKS: Final = 40
_LAST_ATTEMPT: Final = 3
_INTERRUPTED: Final = VaultJobFailureCode.INTERRUPTED.value
#: The minor a job read declares to a vault listing 0.56.
_INTERRUPTED_MINOR: Final = "0.56"

Resolver = Callable[[AsyncSession, int], Awaitable[HttpCreekVaultClient]]
VaultBuilder = Callable[..., Awaitable[tuple[TickVault, Resolver]]]


@pytest_asyncio.fixture(autouse=True)
async def _account(db_session: AsyncSession) -> None:
    """A live account, because a step stands down for one that is gone."""
    db_session.add(User(id=_OWNER, email="link-jobs@example.com", password_hash=_PASSWORD_HASH))
    await db_session.commit()


@pytest_asyncio.fixture
async def db_session(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncSession]:
    """The scenario's own session, over the file-backed database ticks need."""
    async with concurrent_session_factory() as session:
        yield session


@pytest.fixture
def factory(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> async_sessionmaker[AsyncSession]:
    """Independent sessions over the scenario's database."""
    return concurrent_session_factory


@pytest_asyncio.fixture
async def vaults() -> AsyncIterator[VaultBuilder]:
    """Build a scripted vault serving 0.56 and a resolver that hands every account its adapter."""
    async with AsyncExitStack() as stack:

        async def _build(
            *, script: dict[str, list[str]] | None = None, failure_code: str | None = None
        ) -> tuple[TickVault, Resolver]:
            vault = TickVault(
                script=script, failure_code=failure_code, capabilities=link_job_capabilities()
            )
            client = await stack.enter_async_context(tick_vault_client(vault))

            async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
                return client

            return vault, _resolve

        yield _build


async def _seed(session: AsyncSession, **fields: object) -> int:
    """Record one eddies row holding a job, due by default."""
    values: dict[str, object] = {
        "user_id": _OWNER,
        "stage": VaultPipelineStage.EDDIES.value,
        "trigger": VaultPipelineTrigger.BULK_IMPORT.value,
        "outcome": VaultPipelineOutcome.ATTEMPTED.value,
        "attempt_count": 1,
        "fragments_seen": 0,
        "fragments_touched": 0,
        "fragments_lost": 0,
        "job_id": EDDIES_JOB,
    }
    values.update(fields)
    run = VaultPipelineRun(**values)
    session.add(run)
    await session.commit()
    assert run.id is not None
    return run.id


async def _row(session: AsyncSession, run_id: int) -> VaultPipelineRun:
    """Re-read one row as committed."""
    session.expire_all()
    found = await session.get(VaultPipelineRun, run_id)
    assert found is not None
    return found


def _aware(moment: datetime | None) -> datetime | None:
    """SQLite hands zoned columns back naive; read them as UTC."""
    if moment is None:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def _declared_on(vault: TickVault, path: str) -> set[str | None]:
    """Every minor the vault heard declared on ``path``."""
    return {minor for heard, minor in vault.declared if heard == path}


@pytest.mark.asyncio
async def test_a_vault_listing_0_55_runs_the_whole_ladder_as_jobs_on_ticks_alone(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """Eddies and threads are submitted declaring 0.55, then read like classify and embeddings.

    The vault lists 0.50 and advertises ``voice-profiles``, so it climbs the voice
    rung as a job too (#3816).
    """
    vault, resolve = await vaults(script={EDDIES_JOB: ["running"], THREADS_JOB: ["queued"]})
    client = await resolve(db_session, _OWNER)
    await client.handshake()
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.BULK_IMPORT
    )

    clock = datetime.now(UTC) + VAULT_PIPELINE_UNOWNED_GRACE + _TICK
    await resume_vault_pipeline_runs(factory, now=clock, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE)
    for _ in range(_MAX_TICKS):
        await tick_vault_passes(factory, resolve, now=clock)
        if not await pipeline.pipeline_pass_in_flight(db_session, _OWNER):
            break
        clock += _TICK

    db_session.expire_all()
    rows = list(
        (await db_session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id))))
        .scalars()
        .all()
    )
    assert [(row.stage, row.outcome) for row in rows] == [
        (stage.value, VaultPipelineOutcome.COMPLETED.value) for stage in pipeline.LADDER
    ]
    assert rows[-1].fragments_seen == FRAGMENTS
    assert [row.job_id for row in rows[3:]] == [EDDIES_JOB, THREADS_JOB]
    assert rows[1].job_id == VOICE_JOB
    assert vault.link_methods == ["embeddings", "eddies", "threads"]
    assert vault.count(JOBS_PREFIX + EDDIES_JOB) == 2
    assert vault.count(JOBS_PREFIX + THREADS_JOB) == 2
    assert _declared_on(vault, JOBS_PREFIX + THREADS_JOB) == {_INTERRUPTED_MINOR}
    assert vault.count(CLASSIFICATIONS_PATH) == 1


@pytest.mark.asyncio
async def test_a_clustering_job_still_queued_after_a_vault_restart_is_left_to_run(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """``queued`` is a job still going: the row keeps its handle and nothing is resubmitted."""
    vault, resolve = await vaults(script={EDDIES_JOB: ["queued"]})
    now = datetime.now(UTC)
    run_id = await _seed(db_session, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    kept = await _row(db_session, run_id)
    assert (kept.outcome, kept.job_id, kept.attempt_count) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        EDDIES_JOB,
        1,
    )
    assert _aware(kept.next_check_at) is not None
    assert vault.count(JOBS_PREFIX + EDDIES_JOB) == 1
    assert vault.count(LINKS_PATH) == 0


@pytest.mark.asyncio
async def test_an_interrupted_job_waits_the_lost_job_cooldown_and_is_then_resubmitted(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """The read declares 0.56 and hears ``interrupted``; the resubmit declares 0.55 again."""
    vault, resolve = await vaults(
        script={EDDIES_JOB: ["failed", "running"]}, failure_code=_INTERRUPTED
    )
    now = datetime.now(UTC)
    run_id = await _seed(db_session, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    cooling = await _row(db_session, run_id)
    assert (cooling.outcome, cooling.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, None)
    assert _aware(cooling.next_check_at) == now + _LOST_JOB_COOLDOWN
    assert _declared_on(vault, JOBS_PREFIX + EDDIES_JOB) == {_INTERRUPTED_MINOR}
    assert vault.count(LINKS_PATH) == 0

    await tick_vault_passes(factory, resolve, now=now + _LOST_JOB_COOLDOWN - _TICK)
    assert vault.count(LINKS_PATH) == 0

    later = now + _LOST_JOB_COOLDOWN
    await tick_vault_passes(factory, resolve, now=later)

    resent = await _row(db_session, run_id)
    assert (resent.attempt_count, resent.job_id) == (2, EDDIES_JOB)
    assert _aware(resent.next_check_at) == later + _FIRST_CHECK
    assert vault.link_methods == ["eddies"]
    assert _declared_on(vault, LINKS_PATH) == {LINK_JOBS_SINCE_MINOR}


@pytest.mark.asyncio
async def test_an_interrupted_job_that_spends_the_run_closes_failed_naming_interrupted(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """Under the attempt bound, the last interrupted attempt is recorded on the row."""
    vault, resolve = await vaults(script={EDDIES_JOB: ["failed"]}, failure_code=_INTERRUPTED)
    now = datetime.now(UTC)
    run_id = await _seed(db_session, attempt_count=_LAST_ATTEMPT, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    closed = await _row(db_session, run_id)
    assert (closed.outcome, closed.failure_code) == (
        VaultPipelineOutcome.FAILED.value,
        _INTERRUPTED,
    )
    assert vault.count(LINKS_PATH) == 0
