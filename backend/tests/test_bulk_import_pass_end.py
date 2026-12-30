"""A bulk-import run ends only once its vault pass has, and says whether it settled (#3867).

The driver used to wait on this process's own continuation map alone. When the
pass belonged to another worker, was resumed, or was joined to one already
going, the map was empty, the wait returned at once, the sort started into a
busy vault, and the run read ``completed`` -- which the app said as "settled"
while the dashboard showed a stage that had not finished.

These scenarios pin the fix from both ends. The driver waits on the account's
durable pipeline rows: nothing queued or awaiting an answer, and no chain
still holding a live claim between its rungs. Then the run records whether
every stage of its own pass -- the ``bulk_import`` rows after its floor --
completed, and ``GET /corpus/import/complete/{id}`` says so. The pass is held
by a stand-in for another worker; its poll is a fake that lands that worker's
rows, so nothing sleeps.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import cast

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultClient, VaultPipelineStage
from main import app
from models.user import User
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import corpus_sort_run, vault_bulk_import_pass, vault_bulk_import_run
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    VaultPipelineTrigger,
    pipeline_pass_in_flight,
)
from tests.support.tick_vault import tick_while_bulk_runs_wait
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

_PASSWORD = "correct-horse-battery-staple-42"  # pragma: allowlist secret
_COMPLETE_PATH = "/corpus/import/complete"
_BATCH = "c3" * 16
_LANDED = 3
#: The claim another worker's continuation holds on the pass it is driving.
_WORKER_B_CLAIM = "worker-b-claim"
_JOB = "22222222-2222-4222-8222-222222222222"
_BULK = VaultPipelineTrigger.BULK_IMPORT.value
_LADDER = (
    VaultPipelineStage.CLASSIFY,
    VaultPipelineStage.EMBEDDINGS,
    VaultPipelineStage.EDDIES,
    VaultPipelineStage.THREADS,
)
_UNSENT = {VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.DEFERRED.value}
_LONG_AGO = timedelta(days=1)


@pytest.fixture
def vault() -> Iterator[_PipelineVaultDouble]:
    """Serve a pipeline-capable vault for one test."""
    double = _PipelineVaultDouble()
    app.dependency_overrides[get_creek_vault_client] = lambda: double
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest_asyncio.fixture(autouse=True)
async def _settle(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    """Tick a run's pass while its driver waits, and leave no driver alive past the test."""
    tick_while_bulk_runs_wait(monkeypatch)
    yield
    await vault_bulk_import_run.close_bulk_import_tasks()
    await corpus_sort_run.close_corpus_sort_tasks()


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Create an account and return its auth headers and id."""
    resp = await client.post(
        "/auth/signup", json={"email": f"{username}@example.com", "password": _PASSWORD}
    )
    assert resp.status_code == HTTPStatus.OK, resp.text
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, int(data["user_id"])


async def _read(client: AsyncClient, headers: dict[str, str]) -> dict[str, object]:
    """Read the batch's run as the client polls it."""
    resp = await client.get(f"{_COMPLETE_PATH}/{_BATCH}", headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text
    run = resp.json()["run"]
    assert isinstance(run, dict)
    return run


def _row(
    user_id: int,
    stage: VaultPipelineStage,
    outcome: VaultPipelineOutcome,
    *,
    claimed_at: datetime | None = None,
    trigger: str = _BULK,
) -> VaultPipelineRun:
    """One pipeline row, as the worker driving it would have written it."""
    return VaultPipelineRun(
        user_id=user_id,
        stage=stage.value,
        outcome=outcome.value,
        trigger=trigger,
        job_id=_JOB if outcome is VaultPipelineOutcome.ATTEMPTED else None,
        attempt_count=0 if outcome.value in _UNSENT else 1,
        resume_claim_id=None if claimed_at is None else _WORKER_B_CLAIM,
        resume_claimed_at=claimed_at,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


class _WorkerB:
    """Another worker holding this account's pass: it admits it, then lands it when polled.

    Stands in for ``drive_vault_pipeline`` (the pass is admitted, durably, but
    driven elsewhere) and for the driver's poll pause (each pause is a moment in
    which worker B gets further). Nothing sleeps.
    """

    def __init__(
        self, db_session: AsyncSession, client: AsyncClient, headers: dict[str, str]
    ) -> None:
        """Hold nothing yet; ``landing`` is what each stage ends as, in ladder order."""
        self.db_session = db_session
        self.client = client
        self.headers = headers
        self.landing: dict[VaultPipelineStage, VaultPipelineOutcome] = dict.fromkeys(
            _LADDER, VaultPipelineOutcome.COMPLETED
        )
        self.states_while_held: list[object] = []
        self.ended_when_swept: list[bool] = []

    async def admit(
        self,
        session: AsyncSession,
        _client: CreekVaultClient,
        *,
        user_id: int,
        trigger: VaultPipelineTrigger,
    ) -> None:
        """Record the pass's classification as admitted and owned by worker B."""
        assert trigger is VaultPipelineTrigger.BULK_IMPORT
        session.add(
            _row(
                user_id,
                VaultPipelineStage.CLASSIFY,
                VaultPipelineOutcome.ATTEMPTED,
                claimed_at=datetime.now(UTC),
            )
        )
        await session.commit()

    async def between_rungs(self, user_id: int) -> None:
        """Classification lands; the claim stays live while the linkers are still to come."""
        await self.db_session.execute(
            update(VaultPipelineRun)
            .where(col(VaultPipelineRun.user_id) == user_id)
            .values(
                outcome=self.landing[VaultPipelineStage.CLASSIFY].value,
                job_id=None,
                resume_claimed_at=datetime.now(UTC),
            )
        )
        await self.db_session.commit()

    async def finish(self, user_id: int) -> None:
        """Every linker ``landing`` names lands as it says, and worker B releases its claim."""
        for stage in _LADDER[1:]:
            if stage in self.landing:
                self.db_session.add(_row(user_id, stage, self.landing[stage]))
        await self.db_session.execute(
            update(VaultPipelineRun)
            .where(col(VaultPipelineRun.resume_claim_id) == _WORKER_B_CLAIM)
            .values(resume_claim_id=None, resume_claimed_at=None)
        )
        await self.db_session.commit()

    def pause_for(self, user_id: int) -> Callable[[float], Awaitable[None]]:
        """The driver's pause: each reads the run, then moves worker B one step on."""
        steps = [self.between_rungs, self.finish]

        async def pause(_seconds: float) -> None:
            self.states_while_held.append((await _read(self.client, self.headers))["state"])
            await steps.pop(0)(user_id)

        return pause

    async def sweep(self, session: AsyncSession, user_id: int, _client: CreekVaultClient) -> None:
        """Note whether the pass had ended by the time the sort was started."""
        self.ended_when_swept.append(
            await vault_bulk_import_pass.pass_has_ended(session, user_id, now=datetime.now(UTC))
        )


async def _held_by_worker_b(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    username: str,
) -> tuple[_WorkerB, dict[str, str], int]:
    """An account whose pressed pass worker B drives, with every seam it needs patched."""
    headers, user_id = await _signup(async_client, username)
    worker_b = _WorkerB(db_session, async_client, headers)
    monkeypatch.setattr(vault_bulk_import_run, "drive_vault_pipeline", worker_b.admit)
    monkeypatch.setattr(vault_bulk_import_run, "_start_the_sweep", worker_b.sweep)
    monkeypatch.setattr(vault_bulk_import_pass, "_pause", worker_b.pause_for(user_id))
    return worker_b, headers, user_id


async def _press(client: AsyncClient, headers: dict[str, str]) -> dict[str, object]:
    """Press complete for the batch, then let its driver run to its end."""
    resp = await client.post(
        _COMPLETE_PATH, json={"batch_id": _BATCH, "landed": _LANDED}, headers=headers
    )
    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    await vault_bulk_import_run.wait_for_bulk_import_tasks()
    return await _read(client, headers)


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_pass_held_by_another_worker_keeps_the_run_running_until_it_ends(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The run waits through worker B's admission and its gap between rungs, then settles."""
    worker_b, headers, _ = await _held_by_worker_b(
        async_client, db_session, monkeypatch, "pass-end-elsewhere"
    )

    run = await _press(async_client, headers)

    assert worker_b.states_while_held == [
        BulkImportRunState.RUNNING.value,
        BulkImportRunState.RUNNING.value,
    ]
    assert worker_b.ended_when_swept == [True]
    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is True


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_pass_whose_threads_ended_ambiguous_completes_the_run_unsettled(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The run still ends, and records that its pass did not finish every stage."""
    worker_b, headers, _ = await _held_by_worker_b(
        async_client, db_session, monkeypatch, "pass-end-ambiguous"
    )
    worker_b.landing[VaultPipelineStage.THREADS] = VaultPipelineOutcome.AMBIGUOUS

    run = await _press(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is False
    assert worker_b.ended_when_swept == [True]


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_classification_that_waits_for_ai_completes_the_run_unsettled(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A classification that failed -- no model to read with -- is not a settled pass."""
    worker_b, headers, _ = await _held_by_worker_b(
        async_client, db_session, monkeypatch, "pass-end-no-ai"
    )
    worker_b.landing = {VaultPipelineStage.CLASSIFY: VaultPipelineOutcome.FAILED}

    run = await _press(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is False


async def _account(db_session: AsyncSession, user_id: int) -> None:
    """A bare account for the read-side scenarios."""
    db_session.add(
        User(id=user_id, email=f"pass-end-{user_id}@example.com", password_hash="not-a-hash")
    )
    await db_session.commit()


_ACCOUNT = 7


@pytest.mark.asyncio
async def test_a_chain_between_its_rungs_has_not_ended_until_its_claim_goes_stale(
    db_session: AsyncSession,
) -> None:
    """A landed classification still claimed is a climb going on; a stale claim is not."""
    await _account(db_session, _ACCOUNT)
    now = datetime.now(UTC)
    db_session.add(
        _row(_ACCOUNT, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED, claimed_at=now)
    )
    await db_session.commit()

    assert not await vault_bulk_import_pass.pass_has_ended(db_session, _ACCOUNT, now=now)
    later = now + VAULT_PIPELINE_UNOWNED_GRACE + timedelta(seconds=1)
    assert await vault_bulk_import_pass.pass_has_ended(db_session, _ACCOUNT, now=later)


@pytest.mark.asyncio
async def test_a_queued_rung_has_not_ended(db_session: AsyncSession) -> None:
    """A rung promised but not yet sent keeps the pass going, whoever holds it."""
    await _account(db_session, _ACCOUNT)
    db_session.add(_row(_ACCOUNT, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.QUEUED))
    await db_session.commit()

    assert not await vault_bulk_import_pass.pass_has_ended(
        db_session, _ACCOUNT, now=datetime.now(UTC)
    )


@pytest.mark.asyncio
async def test_only_the_rows_after_the_floor_decide_whether_a_pass_settled(
    db_session: AsyncSession,
) -> None:
    """An earlier pass's threads are not this pass's, nor is another trigger's failure."""
    await _account(db_session, _ACCOUNT)
    for stage in _LADDER:
        db_session.add(_row(_ACCOUNT, stage, VaultPipelineOutcome.COMPLETED))
    await db_session.commit()
    floor = await vault_bulk_import_pass.pass_floor(db_session, _ACCOUNT)
    for stage in _LADDER[:-1]:
        db_session.add(_row(_ACCOUNT, stage, VaultPipelineOutcome.COMPLETED))
    db_session.add(
        _row(
            _ACCOUNT,
            VaultPipelineStage.EDDIES,
            VaultPipelineOutcome.FAILED,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        )
    )
    await db_session.commit()

    assert not await vault_bulk_import_pass.pass_settled(db_session, _ACCOUNT, floor)
    assert await vault_bulk_import_pass.pass_settled(db_session, _ACCOUNT, 0)


@pytest.mark.asyncio
async def test_the_floor_reaches_back_to_a_rung_still_going_so_a_joined_pass_counts_it(
    db_session: AsyncSession,
) -> None:
    """A queued classification the pass folds into is the pass's own first rung."""
    await _account(db_session, _ACCOUNT)
    db_session.add(_row(_ACCOUNT, VaultPipelineStage.THREADS, VaultPipelineOutcome.COMPLETED))
    await db_session.commit()
    going = _row(_ACCOUNT, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.QUEUED)
    db_session.add(going)
    await db_session.commit()
    db_session.add(_row(_ACCOUNT, VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.COMPLETED))
    await db_session.commit()

    assert going.id is not None
    assert await vault_bulk_import_pass.pass_floor(db_session, _ACCOUNT) == going.id - 1


@pytest.mark.asyncio
async def test_a_pass_with_no_rows_of_its_own_has_not_settled(db_session: AsyncSession) -> None:
    """Nothing recorded after the floor is nothing proven."""
    await _account(db_session, _ACCOUNT)

    assert await vault_bulk_import_pass.pass_floor(db_session, _ACCOUNT) == 0
    assert not await vault_bulk_import_pass.pass_settled(db_session, _ACCOUNT, 0)


def _dispatched_run(user_id: int, floor: int | None) -> VaultBulkImportRun:
    """A running run whose driver died after handing its pass on, at ``floor``."""
    return VaultBulkImportRun(
        user_id=user_id,
        batch_id=_BATCH,
        landed=_LANDED,
        state=BulkImportRunState.RUNNING.value,
        owner_id="f" * 32,
        heartbeat_at=datetime.now(UTC) - _LONG_AGO,
        dispatched_at=datetime.now(UTC) - _LONG_AGO,
        pass_floor_id=floor,
    )


async def _resume(db_session: AsyncSession, vault: _PipelineVaultDouble) -> None:
    """Let recovery take over every stale run, and wait for its drivers to end."""

    async def resolve(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        # The route double stands in for the whole protocol only where this run dials.
        return cast("CreekVaultClient", vault)

    await vault_bulk_import_run.resume_bulk_import_runs(
        vault_bulk_import_run.factory_for(db_session), resolve
    )
    await vault_bulk_import_run.wait_for_bulk_import_tasks()


@pytest.mark.asyncio
async def test_a_resumed_run_reads_its_pass_from_the_floor_it_recorded(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A driver that takes over a dispatched run hands nothing on and judges by its floor."""
    headers, user_id = await _signup(async_client, "pass-end-resumed")
    db_session.add(_row(user_id, VaultPipelineStage.THREADS, VaultPipelineOutcome.FAILED))
    await db_session.commit()
    floor = await vault_bulk_import_pass.pass_floor(db_session, user_id)
    for stage in _LADDER:
        db_session.add(_row(user_id, stage, VaultPipelineOutcome.COMPLETED))
    db_session.add(_dispatched_run(user_id, floor))
    await db_session.commit()

    await _resume(db_session, vault)
    run = await _read(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is True


@pytest.mark.asyncio
async def test_a_run_dispatched_before_floors_were_recorded_never_reads_as_settled(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """An older pass's completed rungs are not the resumed pass's (#3913).

    The run was handed on before #3867 recorded floors, so it has none. Its own
    pass has landed classification only; an earlier pass completed every stage.
    Judged from floor 0, the older linkers would count as this pass's, and the
    run would say "settled" for stages its pass never reached.
    """
    headers, user_id = await _signup(async_client, "pass-end-unrecorded-floor")
    for stage in _LADDER:
        db_session.add(_row(user_id, stage, VaultPipelineOutcome.COMPLETED))
    db_session.add(_dispatched_run(user_id, None))
    await db_session.commit()
    db_session.add(_row(user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED))
    await db_session.commit()

    await _resume(db_session, vault)
    run = await _read(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is False


class _NeverEnding:
    """A pass that is admitted and never answered, watched on a clock the test moves (#3914).

    Each of the driver's pauses moves the clock half the bound on, so the bound
    is reached in a few reads and nothing sleeps.
    """

    def __init__(self) -> None:
        """Start the clock now; nothing swept or paused yet."""
        self.now = datetime.now(UTC)
        self.pauses = 0
        self.swept: list[int] = []

    def clock(self) -> datetime:
        """The injected clock."""
        return self.now

    async def pause(self, _seconds: float) -> None:
        """Half the bound passes, and the pass is still going."""
        self.pauses += 1
        self.now += vault_bulk_import_pass.MAX_PASS_WAIT / 2

    async def admit(
        self,
        session: AsyncSession,
        _client: CreekVaultClient,
        *,
        user_id: int,
        trigger: VaultPipelineTrigger,
    ) -> None:
        """Queue a classification nothing will ever send; a later pass folds into it."""
        assert trigger is VaultPipelineTrigger.BULK_IMPORT
        if not await pipeline_pass_in_flight(session, user_id):
            session.add(_row(user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.QUEUED))
            await session.commit()

    async def sweep(self, _session: AsyncSession, user_id: int, _client: CreekVaultClient) -> None:
        """Note a sweep started; a pass still going must never get one."""
        self.swept.append(user_id)


@pytest.fixture
def never_ending(monkeypatch: pytest.MonkeyPatch) -> _NeverEnding:
    """Patch every seam a never-ending pass needs: admission, pause, clock and sweep."""
    double = _NeverEnding()
    monkeypatch.setattr(vault_bulk_import_run, "drive_vault_pipeline", double.admit)
    monkeypatch.setattr(vault_bulk_import_run, "_start_the_sweep", double.sweep)
    monkeypatch.setattr(vault_bulk_import_pass, "_pause", double.pause)
    monkeypatch.setattr(vault_bulk_import_pass, "_clock", double.clock)
    return double


def _expiries(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    """The bound-reached lines the run wrote."""
    return [
        record
        for record in caplog.records
        if record.getMessage() == vault_bulk_import_run.BOUND_REACHED_EVENT
    ]


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_pass_that_never_ends_completes_the_run_unsettled_and_frees_the_queue(
    async_client: AsyncClient,
    db_session: AsyncSession,
    never_ending: _NeverEnding,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """At the bound the run completes unsettled, says which stages stayed open, and steps aside."""
    headers, user_id = await _signup(async_client, "pass-end-never")
    queued = VaultBulkImportRun(
        user_id=user_id, batch_id="d4" * 16, landed=1, state=BulkImportRunState.QUEUED.value
    )
    db_session.add(queued)
    await db_session.commit()

    with caplog.at_level(logging.INFO, logger=vault_bulk_import_run.__name__):
        run = await _press(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is False
    assert never_ending.pauses >= 2
    assert never_ending.swept == []
    await db_session.refresh(queued)
    assert queued.state == BulkImportRunState.COMPLETED.value
    expiries = _expiries(caplog)
    assert [record.__dict__["open_stages"] for record in expiries] == [
        [VaultPipelineStage.CLASSIFY.value]
    ] * 2
    assert [record.__dict__["run_id"] for record in expiries][1] == queued.id
    assert all(set(record.__dict__) >= {"run_id", "open_stages"} for record in expiries)


@pytest.mark.asyncio
async def test_a_resumed_run_counts_its_bound_from_when_its_pass_was_handed_on(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    never_ending: _NeverEnding,
) -> None:
    """A driver that takes over a run past its bound does not start the wait afresh."""
    headers, user_id = await _signup(async_client, "pass-end-never-resumed")
    db_session.add(_row(user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.QUEUED))
    overdue = _dispatched_run(user_id, 0)
    overdue.dispatched_at = never_ending.now - vault_bulk_import_pass.MAX_PASS_WAIT
    db_session.add(overdue)
    await db_session.commit()

    await _resume(db_session, vault)
    run = await _read(async_client, headers)

    assert run["state"] == BulkImportRunState.COMPLETED.value
    assert run["pass_settled"] is False
    assert never_ending.pauses == 0
