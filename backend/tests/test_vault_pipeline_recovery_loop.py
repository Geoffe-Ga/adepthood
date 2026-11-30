"""A vault pass whose driving task died is taken back by a running process (#3864).

Before this, the only thing that ever resumed a ``vaultpipelinerun`` row was the
startup scan. A ladder task that ended while its process lived -- the account
barrier refusing its lock connection, a socket breaking under the driver --
left the row ``attempted``, every later trigger joined it, "Try to fix now"
answered ``ALREADY_RUNNING``, and nothing moved until the next deploy.

These scenarios pin the three halves of the fix: the dying chain yields rather
than faulting (and its claim is released, or at worst goes stale), the scan is
safe to run on a timer in every worker because it never takes a pass a live
owner holds, and the recovery tick is what carries the pass on. Every clock is
injected; nothing here sleeps.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Protocol, cast

import httpx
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
from services.creek_vault_pipeline import _BACKGROUND_TASKS as BACKGROUND_TASKS
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    VaultPipelineTrigger,
    resume_vault_pipeline_runs,
)
from services.creek_vault_pipeline_unresolved import UNRESOLVED_EVENT
from services.creek_vault_pipeline_yield import YIELDED_EVENT

_OWNER = 1
_OWNER_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret
_VAULT_URL = "https://vault.example.test"
_API_KEY = "test-key"  # pragma: allowlist secret
_JOB = "11111111-1111-4111-8111-111111111111"
_JOBS_PREFIX = "/v1/jobs/"
_BUNDLE = Path(__file__).parent / "fixtures" / "creek_v1"

#: When the scenario's pass was started, and how long before "now" that was.
_LONG_AGO = timedelta(hours=1)
#: Short of the stale horizon, and just past it.
_WITHIN_HORIZON = timedelta(minutes=1)
_PAST_HORIZON = VAULT_PIPELINE_UNOWNED_GRACE + timedelta(seconds=1)
#: A foreground request's pass, started this long before the tick that sees it.
_A_REQUEST_AGO = timedelta(seconds=30)


def _example(capability: str, cell: str) -> dict[str, Any]:
    """Load one vendored example body."""
    path = _BUNDLE / "examples" / capability / f"{cell}.json"
    loaded: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


class _Vault:
    """A contract vault whose one classification job has already finished."""

    def __init__(self) -> None:
        """Start with nothing on the wire."""
        self.paths: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake and the job's status; nothing else is expected."""
        self.paths.append(request.url.path)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=_example("capabilities", "success"))
        assert request.url.path == f"{_JOBS_PREFIX}{_JOB}"
        result = _example("pipeline", "success")
        result["method"] = "llm"
        return httpx.Response(
            200,
            json={"status": "ok", "job_id": _JOB, "state": "succeeded", "result": result},
        )

    @property
    def polls(self) -> int:
        """How many job status reads reached the wire."""
        return sum(path.startswith(_JOBS_PREFIX) for path in self.paths)


@pytest_asyncio.fixture
async def vault() -> AsyncGenerator[tuple[_Vault, HttpCreekVaultClient], None]:
    """A recording vault and the adapter that dials it."""
    recorder = _Vault()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    yield recorder, HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await http.aclose()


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


def _sessions_beside(db_session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Independent sessions over the scenario's database."""
    assert db_session.bind is not None
    return async_sessionmaker(db_session.bind, class_=AsyncSession, expire_on_commit=False)


@pytest.fixture
def factory(db_session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Independent sessions over the scenario's database."""
    return _sessions_beside(db_session)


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
        job_id=_JOB,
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


def _record_resumes(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Stand in for scheduling, so a scan's choice is all a scenario observes."""
    resumed: list[int] = []

    async def _record(
        _factory: object, _resolve: object, _session: AsyncSession, run: VaultPipelineRun
    ) -> None:
        assert run.id is not None
        resumed.append(run.id)

    monkeypatch.setattr(pipeline, "_resume_run", _record)
    return resumed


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
async def test_a_chain_that_cannot_order_yields_and_the_recovery_tick_finishes_its_pass(
    db_session: AsyncSession,
    vault: tuple[_Vault, HttpCreekVaultClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    fault: BaseException,
) -> None:
    """The task ends quietly with its claim let go; the next tick carries the pass on."""
    factory = _sessions_beside(db_session)
    recorder, client = vault
    raised = _barrier_that_fails_once(monkeypatch, fault)
    run_id = await _a_pass_in_flight(db_session, ran_at=datetime.now(UTC) - _LONG_AGO)

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        return client

    caplog.set_level(logging.INFO)
    await resume_vault_pipeline_runs(factory, _resolve)
    await pipeline.wait_for_vault_pipeline_tasks()

    assert raised == [fault]
    yielded = await _the_run(db_session, run_id)
    assert (yielded.outcome, yielded.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, _JOB)
    assert (yielded.resume_claim_id, yielded.resume_claimed_at) == (None, None)
    assert recorder.polls == 0
    assert [r.__dict__["user_id"] for r in caplog.records if r.getMessage() == YIELDED_EVENT] == [
        _OWNER
    ]
    assert not [r for r in caplog.records if "continuation failed" in r.getMessage()]

    await resume_vault_pipeline_runs(factory, _resolve, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE)
    await pipeline.wait_for_vault_pipeline_tasks()

    landed = await _the_run(db_session, run_id)
    assert landed.outcome == VaultPipelineOutcome.COMPLETED.value
    assert recorder.polls == 1


@pytest.mark.asyncio
async def test_a_claim_a_dead_task_left_behind_is_taken_only_past_the_stale_horizon(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two workers: a fresh claim is the owner's; one that stopped beating is anyone's."""
    claimed_at = datetime.now(UTC)
    run_id = await _a_pass_in_flight(
        db_session, ran_at=claimed_at - _LONG_AGO, claim=("worker-a", claimed_at)
    )
    resumed = _record_resumes(monkeypatch)

    async def _never_resolved(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        raise AssertionError

    await resume_vault_pipeline_runs(
        factory,
        _never_resolved,
        now=claimed_at + _WITHIN_HORIZON,
        unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE,
    )
    assert resumed == []
    held = await _the_run(db_session, run_id)
    assert held.resume_claim_id == "worker-a"

    await resume_vault_pipeline_runs(
        factory,
        _never_resolved,
        now=claimed_at + _PAST_HORIZON,
        unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE,
    )
    assert resumed == [run_id]
    taken = await _the_run(db_session, run_id)
    assert taken.resume_claim_id not in {None, "worker-a"}


@pytest.mark.asyncio
async def test_a_tick_leaves_a_pass_a_live_request_is_still_driving(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A foreground request takes no claim, so its fresh row is not the timer's to adopt."""
    tick = datetime.now(UTC)
    run_id = await _a_pass_in_flight(db_session, ran_at=tick - _A_REQUEST_AGO)
    resumed = _record_resumes(monkeypatch)

    async def _never_resolved(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        raise AssertionError

    await resume_vault_pipeline_runs(
        factory, _never_resolved, now=tick, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )
    assert resumed == []
    left = await _the_run(db_session, run_id)
    assert left.resume_claim_id is None

    await resume_vault_pipeline_runs(
        factory,
        _never_resolved,
        now=tick - _A_REQUEST_AGO + _PAST_HORIZON,
        unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE,
    )
    assert resumed == [run_id]


@pytest.mark.asyncio
async def test_a_claim_this_process_cannot_schedule_is_let_go_at_once(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vault: tuple[_Vault, HttpCreekVaultClient],
) -> None:
    """A tick that finds this process already driving the stage does not sit on the row."""
    _recorder, client = vault
    run_id = await _a_pass_in_flight(db_session, ran_at=datetime.now(UTC) - _LONG_AGO)
    still_running = asyncio.get_running_loop().create_future()
    occupant = asyncio.ensure_future(still_running)
    BACKGROUND_TASKS[(_OWNER, VaultPipelineStage.CLASSIFY)] = occupant

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        return client

    try:
        await resume_vault_pipeline_runs(factory, _resolve)
        released = await _the_run(db_session, run_id)
        assert (released.resume_claim_id, released.resume_claimed_at) == (None, None)
    finally:
        still_running.cancel()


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
#: The recovery loop's interval between ticks (``main._PROVISIONING_RECOVERY_INTERVAL_SECONDS``).
_NEXT_TICK = timedelta(seconds=30)
#: What the broken account's resolver raises; it must never reach a log line.
_UNRESOLVABLE_DETAIL = f"stored connection for {_VAULT_URL} with key {_API_KEY} is unreadable"


class _ScheduledFor(Protocol):
    """The one field of a continuation this scenario reads: whose pass it carries."""

    user_id: int


@pytest.mark.asyncio
async def test_one_run_whose_client_cannot_be_resolved_does_not_hold_back_the_rest(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vault: tuple[_Vault, HttpCreekVaultClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The bad run is logged by id and cooled down; its neighbours resume in the same tick."""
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
    scheduled: list[int] = []

    recorder, client = vault

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        resolved.append(user_id)
        if user_id == _BROKEN:
            raise ValueError(_UNRESOLVABLE_DETAIL)
        return client

    def _schedule(continuation: _ScheduledFor) -> bool:
        scheduled.append(continuation.user_id)
        return True

    monkeypatch.setattr(pipeline, "_schedule_continuation", _schedule)
    caplog.set_level(logging.INFO)

    await resume_vault_pipeline_runs(
        factory, _resolve, now=tick, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )

    assert resolved == [_FIRST, _BROKEN, _THIRD]
    assert scheduled == [_FIRST, _THIRD]
    unresolved = [r for r in caplog.records if r.getMessage() == UNRESOLVED_EVENT]
    assert [(r.__dict__["run_id"], r.__dict__["user_id"]) for r in unresolved] == [
        (run_ids[_BROKEN], _BROKEN)
    ]
    assert unresolved[0].__dict__["error"] == "ValueError"
    assert unresolved[0].exc_info is None
    for record in caplog.records:
        assert _API_KEY not in record.getMessage()
        assert _UNRESOLVABLE_DETAIL not in str(record.__dict__)
    assert recorder.polls == 0
    cooling = await _the_run(db_session, run_ids[_BROKEN])
    assert cooling.outcome == VaultPipelineOutcome.ATTEMPTED.value
    assert cooling.resume_claimed_at is not None

    await resume_vault_pipeline_runs(
        factory, _resolve, now=tick + _NEXT_TICK, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )

    assert resolved == [_FIRST, _BROKEN, _THIRD]

    await resume_vault_pipeline_runs(
        factory, _resolve, now=tick + _PAST_HORIZON, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE
    )

    assert resolved.count(_BROKEN) == 2
