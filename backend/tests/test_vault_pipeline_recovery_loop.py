"""A vault pass whose driving task died is taken back by a running process (#3864).

Before this, the only thing that ever resumed a ``vaultpipelinerun`` row was the
startup scan. A ladder task that ended while its process lived -- the account
barrier refusing its lock connection, a socket breaking under the driver --
left the row ``attempted``, every later trigger joined it, "Try to fix now"
answered ``ALREADY_RUNNING``, and nothing moved until the next deploy.

These scenarios pin the three halves of the fix: the dying step yields rather
than faulting (and its claim is released, or at worst goes stale), the scan is
safe to run on a timer in every worker because it never hands over a pass a
live owner holds, and the vault pass tick is what carries the pass on (#3879).
Every clock is injected; nothing here sleeps.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import cast

import pytest
import pytest_asyncio
from fastapi import HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import creek_vault_pipeline_lease as pipeline_lease
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    VaultPipelineTrigger,
    resume_vault_pipeline_runs,
)
from services.creek_vault_pipeline_scope import KEEP_AWAKE_MAX_CHECK_SECONDS
from services.creek_vault_pipeline_unresolved import UNRESOLVED_EVENT
from services.creek_vault_pipeline_yield import YIELDED_EVENT
from services.vault_pass_tick import tick_vault_passes
from tests.support.tick_vault import (
    API_KEY,
    CLASSIFICATION_JOB,
    JOBS_PREFIX,
    VAULT_URL,
    TickVault,
    tick_vault_client,
)

_OWNER = 1
_OWNER_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret

#: When the scenario's pass was started, and how long before "now" that was.
_LONG_AGO = timedelta(hours=1)
#: Short of the stale horizon, and just past it.
_WITHIN_HORIZON = timedelta(minutes=1)
_PAST_HORIZON = VAULT_PIPELINE_UNOWNED_GRACE + timedelta(seconds=1)
#: A foreground request's pass, started this long before the tick that sees it.
_A_REQUEST_AGO = timedelta(seconds=30)
#: How far a claim pushes its row back, so the tick after a yield is this much later.
_PAST_CLAIM_HOLD = timedelta(seconds=KEEP_AWAKE_MAX_CHECK_SECONDS + 1)


@pytest_asyncio.fixture
async def vault() -> AsyncGenerator[tuple[TickVault, HttpCreekVaultClient], None]:
    """A recording vault whose classification job has already finished, and its adapter."""
    recorder = TickVault()
    async with tick_vault_client(recorder) as client:
        yield recorder, client


def _polls(recorder: TickVault) -> int:
    """How many job status reads reached the wire."""
    return sum(path.startswith(JOBS_PREFIX) for path in recorder.paths)


@pytest_asyncio.fixture(autouse=True)
async def _owner(db_session: AsyncSession) -> None:
    """The live account whose pass is being recovered."""
    db_session.add(
        User(
            id=_OWNER,
            email=f"recovery-owner-{_OWNER}@example.com",
            password_hash=_OWNER_PASSWORD_HASH,
        )
    )
    await db_session.commit()


@pytest_asyncio.fixture(autouse=True)
async def _isolated_tasks() -> AsyncGenerator[None, None]:
    """Give every scenario an empty in-process continuation registry."""
    await pipeline.close_vault_pipeline_tasks()
    try:
        yield
    finally:
        await pipeline.close_vault_pipeline_tasks()


@pytest_asyncio.fixture
async def db_session(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncSession]:
    """The scenario's own session, over a database where every session has its own connection.

    A tick advances up to eight rows at once. Over the shared in-memory
    connection one slot's checkin would roll back another slot's open write, so
    these scenarios use the file-backed database the concurrency tests use.
    """
    async with concurrent_session_factory() as session:
        yield session


@pytest.fixture
def factory(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> async_sessionmaker[AsyncSession]:
    """Independent sessions over the scenario's database."""
    return concurrent_session_factory


async def _a_pass_in_flight(
    session: AsyncSession,
    *,
    ran_at: datetime,
    claim: tuple[str, datetime] | None = None,
    user_id: int = _OWNER,
) -> int:
    """Record one admitted classification job, optionally under someone's claim."""
    run = VaultPipelineRun(
        user_id=user_id,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        job_id=CLASSIFICATION_JOB,
        attempt_count=1,
        resume_claim_id=None if claim is None else claim[0],
        resume_claimed_at=None if claim is None else claim[1],
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
        ran_at=ran_at,
    )
    session.add(run)
    await session.commit()
    assert run.id is not None
    return run.id


async def _the_run(session: AsyncSession, run_id: int) -> VaultPipelineRun:
    """Re-read one row as committed."""
    session.expire_all()
    found = await session.scalar(select(VaultPipelineRun).where(col(VaultPipelineRun.id) == run_id))
    assert found is not None
    return found


def _aware(moment: datetime | None) -> datetime | None:
    """SQLite hands zoned columns back naive; read them as UTC."""
    if moment is None:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def _barrier_that_fails_once(
    monkeypatch: pytest.MonkeyPatch, fault: BaseException
) -> list[BaseException]:
    """Make the account barrier fail its first acquisition, then order normally."""
    real = pipeline.hold_account
    raised: list[BaseException] = []

    @asynccontextmanager
    async def _hold(session: AsyncSession, user_id: int) -> AsyncIterator[None]:
        if not raised:
            raised.append(fault)
            raise fault
        async with real(session, user_id):
            yield

    monkeypatch.setattr(pipeline, "hold_account", _hold)
    return raised


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fault",
    [
        HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE),
        OSError("lock connection reset"),
    ],
    ids=["barrier-refused", "socket-broke"],
)
async def test_a_step_that_cannot_order_yields_and_a_later_tick_finishes_its_pass(
    factory: async_sessionmaker[AsyncSession],
    vault: tuple[TickVault, HttpCreekVaultClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    fault: BaseException,
) -> None:
    """The step ends quietly with its claim let go; a later tick carries the pass on."""
    recorder, client = vault
    raised = _barrier_that_fails_once(monkeypatch, fault)
    now = datetime.now(UTC)
    async with factory() as session:
        run_id = await _a_pass_in_flight(session, ran_at=now - _LONG_AGO)

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        return client

    caplog.set_level(logging.INFO)
    await resume_vault_pipeline_runs(factory, now=now)
    await tick_vault_passes(factory, _resolve, now=now)

    assert raised == [fault]
    async with factory() as session:
        yielded = await _the_run(session, run_id)
    assert (yielded.outcome, yielded.job_id) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
    )
    assert (yielded.resume_claim_id, yielded.resume_claimed_at) == (None, None)
    assert _polls(recorder) == 0
    assert [r.__dict__["user_id"] for r in caplog.records if r.getMessage() == YIELDED_EVENT] == [
        _OWNER
    ]
    assert not [r for r in caplog.records if "failed" in r.getMessage()]

    await tick_vault_passes(factory, _resolve, now=now + _PAST_CLAIM_HOLD)

    async with factory() as session:
        landed = await _the_run(session, run_id)
    assert landed.outcome == VaultPipelineOutcome.COMPLETED.value
    assert _polls(recorder) == 1


@pytest.mark.asyncio
async def test_a_claim_a_dead_task_left_behind_is_handed_over_only_past_the_stale_horizon(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession]
) -> None:
    """Two workers: a fresh claim is the owner's; one that stopped beating is the tick's."""
    claimed_at = datetime.now(UTC)
    run_id = await _a_pass_in_flight(
        db_session, ran_at=claimed_at - _LONG_AGO, claim=("worker-a", claimed_at)
    )

    await resume_vault_pipeline_runs(
        factory, now=claimed_at + _WITHIN_HORIZON, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )
    held = await _the_run(db_session, run_id)
    assert (held.resume_claim_id, held.next_check_at) == ("worker-a", None)

    handed_at = claimed_at + _PAST_HORIZON
    await resume_vault_pipeline_runs(
        factory, now=handed_at, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )
    assert _aware((await _the_run(db_session, run_id)).next_check_at) == handed_at


@pytest.mark.asyncio
async def test_a_scan_leaves_a_pass_a_live_request_is_still_driving(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession]
) -> None:
    """A foreground request takes no claim, so its fresh row is not the timer's to adopt."""
    tick = datetime.now(UTC)
    run_id = await _a_pass_in_flight(db_session, ran_at=tick - _A_REQUEST_AGO)

    await resume_vault_pipeline_runs(factory, now=tick, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE)
    left = await _the_run(db_session, run_id)
    assert (left.resume_claim_id, left.next_check_at) == (None, None)

    handed_at = tick - _A_REQUEST_AGO + _PAST_HORIZON
    await resume_vault_pipeline_runs(
        factory, now=handed_at, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )
    assert _aware((await _the_run(db_session, run_id)).next_check_at) == handed_at


@pytest.mark.asyncio
async def test_a_claim_whose_release_cannot_connect_is_left_to_go_stale(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A broken socket on the way out is logged; the claim simply stops beating."""

    class _CannotConnect:
        def __call__(self) -> AsyncSession:
            raise OSError("connection refused")

    caplog.set_level(logging.WARNING)
    await pipeline_lease.release_resume_claim(
        cast("async_sessionmaker[AsyncSession]", _CannotConnect()), "a-claim"
    )

    assert any("could not release" in record.getMessage() for record in caplog.records)


#: Three accounts, each with one abandoned pass; the middle one's vault is broken.
_FIRST, _BROKEN, _THIRD = 1, 2, 3
#: The recovery loop's interval between scans (``main._PROVISIONING_RECOVERY_INTERVAL_SECONDS``).
_NEXT_TICK = timedelta(seconds=30)
#: What the broken account's resolver raises; it must never reach a log line.
_UNRESOLVABLE_DETAIL = f"stored connection for {VAULT_URL} with key {API_KEY} is unreadable"


@pytest.mark.asyncio
async def test_one_run_whose_client_cannot_be_resolved_does_not_hold_back_the_rest(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vault: tuple[TickVault, HttpCreekVaultClient],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The bad run is logged by id and set aside; its neighbours advance in the same tick."""
    for user_id in (_BROKEN, _THIRD):
        db_session.add(
            User(
                id=user_id,
                email=f"recovery-owner-{user_id}@example.com",
                password_hash=_OWNER_PASSWORD_HASH,
            )
        )
    await db_session.commit()
    tick = datetime.now(UTC)
    run_ids = {
        user_id: await _a_pass_in_flight(db_session, ran_at=tick - _LONG_AGO, user_id=user_id)
        for user_id in (_FIRST, _BROKEN, _THIRD)
    }
    resolved: list[int] = []

    recorder, client = vault

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        resolved.append(user_id)
        if user_id == _BROKEN:
            raise ValueError(_UNRESOLVABLE_DETAIL)
        return client

    caplog.set_level(logging.INFO)
    await resume_vault_pipeline_runs(factory, now=tick)
    await tick_vault_passes(factory, _resolve, now=tick)

    assert sorted(resolved) == [_FIRST, _BROKEN, _THIRD]
    for user_id in (_FIRST, _THIRD):
        landed = await _the_run(db_session, run_ids[user_id])
        assert landed.outcome == VaultPipelineOutcome.COMPLETED.value
    unresolved = [r for r in caplog.records if r.getMessage() == UNRESOLVED_EVENT]
    assert [(r.__dict__["run_id"], r.__dict__["user_id"]) for r in unresolved] == [
        (run_ids[_BROKEN], _BROKEN)
    ]
    assert unresolved[0].__dict__["error"] == "ValueError"
    assert unresolved[0].exc_info is None
    for record in caplog.records:
        assert API_KEY not in record.getMessage()
        assert _UNRESOLVABLE_DETAIL not in str(record.__dict__)
    assert _polls(recorder) == 2
    aside = await _the_run(db_session, run_ids[_BROKEN])
    assert aside.outcome == VaultPipelineOutcome.ATTEMPTED.value
    assert _aware(aside.next_check_at) == tick + VAULT_PIPELINE_UNOWNED_GRACE

    await tick_vault_passes(factory, _resolve, now=tick + _NEXT_TICK)

    assert resolved.count(_BROKEN) == 1

    await tick_vault_passes(factory, _resolve, now=tick + _PAST_HORIZON)

    assert resolved.count(_BROKEN) == 2
