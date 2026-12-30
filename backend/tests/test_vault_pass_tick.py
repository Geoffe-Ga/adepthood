"""A vault pass advanced one bounded step at a time from its durable row (#3879).

Before this, a pass was one asyncio task per account, polling its job every few
seconds for up to six hours in whichever web worker took the request, and every
deploy cancelled it. Here each ``vaultpipelinerun`` row carries a
``next_check_at``; a tick claims the due rows and takes exactly one step on
each. These scenarios pin the step's decision table, the cadence, the lease,
the recovery hand-off, the isolation of one slow vault from the rest, and a
whole pass driven across a simulated deploy by nothing but ticks on an injected
clock. Nothing here sleeps.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta
from typing import Protocol, cast
from unittest.mock import patch

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from domain.vault_pass_waits import (
    JOB_CEILING,
    KEEP_AWAKE_MAX_CHECK,
    TICK,
    PassCondition,
    pass_wait,
)
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import vault_pass_step, vault_pass_tick
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import (
    VAULT_PIPELINE_UNOWNED_GRACE,
    VaultPipelineTrigger,
    resume_vault_pipeline_runs,
)
from services.creek_vault_pipeline_unresolved import UNRESOLVED_EVENT
from services.vault_pass_start import drive_vault_pipeline
from services.vault_pass_tick import _advance_within_budget as advance_within_budget
from services.vault_pass_tick import run_vault_pass_ticks, tick_vault_passes
from tests.support.tick_vault import (
    CLASSIFICATION_JOB,
    CLASSIFICATIONS_PATH,
    EMBEDDING_JOB,
    FRAGMENTS,
    JOBS_PREFIX,
    UNGATED_LADDER,
    TickVault,
    tick_vault_client,
)

_OWNER = 1
_NEIGHBOUR = 2
_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret

_FIRST_CHECK = TICK
_CAP = KEEP_AWAKE_MAX_CHECK
_LOST_JOB_COOLDOWN = timedelta(minutes=5)
_TRANSIENT_RETRY = timedelta(seconds=1)
_LONG_AGO = timedelta(hours=1)
#: A tick's spacing on the injected clock: one first-check interval.
_TICK = _FIRST_CHECK
#: Enough ticks for a four-rung pass with room to spare; a loop past it is a hang.
_MAX_TICKS = 40
#: How long a scenario waits on an event another task sets before calling it a hang.
_SETTLE_SECONDS = 30.0
#: A step budget short enough to cut a step that is hanging on purpose.
_CUT_BUDGET_SECONDS = 0.2

Resolver = Callable[[AsyncSession, int], Awaitable[HttpCreekVaultClient]]


class VaultBuilder(Protocol):
    """Build one scripted vault and a resolver that hands its adapter to every account."""

    async def __call__(
        self,
        *,
        script: dict[str, list[str]] | None = None,
        refuse_classifications: int = 0,
        failure_code: str | None = None,
    ) -> tuple[TickVault, Resolver]:
        """See :class:`tests.support.tick_vault.TickVault`."""


@pytest_asyncio.fixture(autouse=True)
async def _accounts(db_session: AsyncSession) -> None:
    """Two live accounts, because a step stands down for one that is gone."""
    for user_id in (_OWNER, _NEIGHBOUR):
        db_session.add(
            User(id=user_id, email=f"tick-{user_id}@example.com", password_hash=_PASSWORD_HASH)
        )
    await db_session.commit()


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


@pytest_asyncio.fixture
async def vaults() -> AsyncIterator[VaultBuilder]:
    """Build a scripted vault and a resolver that hands its adapter to every account."""
    async with AsyncExitStack() as stack:

        async def _build(
            *,
            script: dict[str, list[str]] | None = None,
            refuse_classifications: int = 0,
            failure_code: str | None = None,
        ) -> tuple[TickVault, Resolver]:
            vault = TickVault(
                script=script,
                refuse_classifications=refuse_classifications,
                failure_code=failure_code,
            )
            client = await stack.enter_async_context(tick_vault_client(vault))

            async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
                return client

            return vault, _resolve

        yield _build


async def _seed(session: AsyncSession, **fields: object) -> int:
    """Record one row, due by default."""
    values: dict[str, object] = {
        "user_id": _OWNER,
        "stage": VaultPipelineStage.CLASSIFY.value,
        "trigger": VaultPipelineTrigger.BULK_IMPORT.value,
        "outcome": VaultPipelineOutcome.ATTEMPTED.value,
        "attempt_count": 1,
        "fragments_seen": 0,
        "fragments_touched": 0,
        "fragments_lost": 0,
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


async def _rows(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every row, oldest first, as committed."""
    session.expire_all()
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


def _aware(moment: datetime | None) -> datetime | None:
    """SQLite hands zoned columns back naive; read them as UTC."""
    if moment is None:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


# -- The cadence --------------------------------------------------------------


@pytest.mark.parametrize(
    ("elapsed", "delay"),
    [
        (timedelta(0), _FIRST_CHECK),
        (_FIRST_CHECK, _FIRST_CHECK),
        (timedelta(seconds=20), timedelta(seconds=20)),
        (timedelta(seconds=40), timedelta(seconds=40)),
        (timedelta(seconds=80), _CAP),
        (timedelta(hours=5), _CAP),
    ],
)
def test_a_job_still_going_is_checked_on_a_doubling_cadence_capped_at_a_minute(
    elapsed: timedelta, delay: timedelta
) -> None:
    """Five seconds, then the age of the row: each check at ``t`` is followed by one at ``2t``."""
    going = pass_wait(VaultPipelineStage.CLASSIFY, PassCondition.JOB_GOING)
    assert going.delay(age=elapsed) == delay


def test_the_keep_awake_cap_stays_inside_the_fly_idle_stop() -> None:
    """The proxy stops a Machine about four minutes after traffic stops; the cap is a minute."""
    fly_idle_stop = timedelta(minutes=4)
    assert fly_idle_stop > _CAP * 3


# -- The step's decision table -------------------------------------------------


@pytest.mark.asyncio
async def test_a_queued_classification_is_submitted_and_first_checked_five_seconds_later(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """The submit commits ``attempted`` and then its job id, and the row is released."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session, outcome=VaultPipelineOutcome.QUEUED.value, attempt_count=0, next_check_at=now
    )

    await tick_vault_passes(factory, resolve, now=now)

    row = await _row(db_session, run_id)
    assert (row.outcome, row.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, CLASSIFICATION_JOB)
    assert _aware(row.next_check_at) == now + _FIRST_CHECK
    assert (row.resume_claim_id, row.resume_claimed_at) == (None, None)
    assert vault.count(CLASSIFICATIONS_PATH) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("age", "delay"),
    [
        (timedelta(0), _FIRST_CHECK),
        (timedelta(seconds=20), timedelta(seconds=20)),
        (_LONG_AGO, _CAP),
    ],
)
async def test_a_job_still_running_is_released_until_its_next_check(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    age: timedelta,
    delay: timedelta,
) -> None:
    """One read, nothing landed, and the next check written by the cadence."""
    vault, resolve = await vaults(script={CLASSIFICATION_JOB: ["running"]})
    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, ran_at=now - age, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    row = await _row(db_session, run_id)
    assert (row.outcome, row.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, CLASSIFICATION_JOB)
    assert _aware(row.next_check_at) == now + delay
    assert row.resume_claim_id is None
    assert vault.count(f"{JOBS_PREFIX}{CLASSIFICATION_JOB}") == 1


@pytest.mark.asyncio
async def test_a_job_that_succeeded_lands_and_its_next_rung_is_submitted(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """Counts land on the classification; embeddings are admitted with a row of their own."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    landed, successor = await _rows(db_session)
    assert landed.id == run_id
    assert landed.outcome == VaultPipelineOutcome.COMPLETED.value
    assert landed.fragments_seen > 0
    assert (successor.stage, successor.outcome, successor.job_id) == (
        VaultPipelineStage.EMBEDDINGS.value,
        VaultPipelineOutcome.ATTEMPTED.value,
        EMBEDDING_JOB,
    )
    assert _aware(successor.next_check_at) == now + _FIRST_CHECK
    assert successor.resume_claim_id is None
    assert vault.link_methods == ["embeddings"]


@pytest.mark.asyncio
async def test_a_job_lost_without_a_reason_waits_its_cooldown_as_a_row_and_is_then_resubmitted(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """No step sleeps: the cooldown is the row's next check, and only then is the pass resent."""
    vault, resolve = await vaults(script={CLASSIFICATION_JOB: ["failed", "running"]})
    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)

    await tick_vault_passes(factory, resolve, now=now)

    cooling = await _row(db_session, run_id)
    assert (cooling.outcome, cooling.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, None)
    assert _aware(cooling.next_check_at) == now + _LOST_JOB_COOLDOWN
    assert vault.count(CLASSIFICATIONS_PATH) == 0

    await tick_vault_passes(factory, resolve, now=now + _LOST_JOB_COOLDOWN - _TICK)
    assert vault.count(CLASSIFICATIONS_PATH) == 0

    later = now + _LOST_JOB_COOLDOWN
    await tick_vault_passes(factory, resolve, now=later)

    resent = await _row(db_session, run_id)
    assert (resent.attempt_count, resent.job_id) == (2, CLASSIFICATION_JOB)
    assert _aware(resent.next_check_at) == later + _FIRST_CHECK
    assert resent.admission_unanswered is False
    assert vault.count(CLASSIFICATIONS_PATH) == 1


@pytest.mark.asyncio
async def test_an_unanswered_admission_is_marked_and_retried_after_its_backoff(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """A dial that fails is doubt the row keeps, and its retry is written, not slept."""
    vault, resolve = await vaults(refuse_classifications=1)
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session, outcome=VaultPipelineOutcome.QUEUED.value, attempt_count=0, next_check_at=now
    )

    await tick_vault_passes(factory, resolve, now=now)

    unanswered = await _row(db_session, run_id)
    assert (unanswered.outcome, unanswered.job_id) == (VaultPipelineOutcome.ATTEMPTED.value, None)
    assert unanswered.admission_unanswered is True
    assert _aware(unanswered.next_check_at) == now + _TRANSIENT_RETRY

    await tick_vault_passes(factory, resolve, now=now + _TRANSIENT_RETRY)

    admitted = await _row(db_session, run_id)
    assert (admitted.attempt_count, admitted.job_id) == (2, CLASSIFICATION_JOB)
    assert vault.count(CLASSIFICATIONS_PATH) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("unanswered", "closed_as"),
    [
        (False, (VaultPipelineOutcome.FAILED.value, "busy")),
        (True, (VaultPipelineOutcome.AMBIGUOUS.value, None)),
    ],
    ids=["every-admission-answered", "an-earlier-admission-unanswered"],
)
async def test_a_run_that_spends_its_attempts_closes_failed_only_when_nothing_was_doubted(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    unanswered: bool,
    closed_as: tuple[str, str | None],
) -> None:
    """The doubt carried on the row decides the close exactly as the in-process retry did."""
    _vault, resolve = await vaults(script={CLASSIFICATION_JOB: ["failed"]}, failure_code="busy")
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        job_id=CLASSIFICATION_JOB,
        attempt_count=3,
        admission_unanswered=unanswered,
        next_check_at=now,
    )

    await tick_vault_passes(factory, resolve, now=now)

    closed = await _row(db_session, run_id)
    assert (closed.outcome, closed.failure_code) == closed_as


@pytest.mark.asyncio
async def test_a_job_past_its_ceiling_ends_ambiguous_measured_from_the_row(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """Six hours after the row was recorded, nobody could reconcile it: ``ambiguous``, unpolled."""
    vault, resolve = await vaults(script={CLASSIFICATION_JOB: ["running"]})
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        job_id=CLASSIFICATION_JOB,
        ran_at=now - JOB_CEILING,
        next_check_at=now,
    )

    await tick_vault_passes(factory, resolve, now=now)

    assert (await _row(db_session, run_id)).outcome == VaultPipelineOutcome.AMBIGUOUS.value
    assert vault.count(f"{JOBS_PREFIX}{CLASSIFICATION_JOB}") == 0


@pytest.mark.asyncio
async def test_a_row_not_yet_due_is_left_alone(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """Only ``next_check_at <= now`` is claimed; a row with none is no tick's at all."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now + _TICK)
    await _seed(db_session, stage=VaultPipelineStage.EMBEDDINGS.value, job_id=EMBEDDING_JOB)

    await tick_vault_passes(factory, resolve, now=now)

    assert vault.paths == []


@pytest.mark.asyncio
async def test_a_row_another_step_holds_is_not_touched_by_the_tick(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """A fresh claim is a step in progress; only a claim that stopped beating is the tick's."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        job_id=CLASSIFICATION_JOB,
        next_check_at=now,
        resume_claim_id="another-step",
        resume_claimed_at=now - timedelta(seconds=30),
    )

    await tick_vault_passes(factory, resolve, now=now)

    held = await _row(db_session, run_id)
    assert (held.outcome, held.resume_claim_id) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        "another-step",
    )
    assert vault.paths == []

    await tick_vault_passes(factory, resolve, now=now + timedelta(minutes=3))

    assert (await _row(db_session, run_id)).outcome == VaultPipelineOutcome.COMPLETED.value


# -- Linkers: held back, or waiting as a row ----------------------------------


@pytest.mark.asyncio
async def test_a_clustering_rung_on_a_cold_cache_is_held_back_as_before(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """No finished embeddings pass: eddies and the threads after them are ``deferred``, unsent."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        stage=VaultPipelineStage.EDDIES.value,
        outcome=VaultPipelineOutcome.QUEUED.value,
        attempt_count=0,
        next_check_at=now,
    )

    await tick_vault_passes(factory, resolve, now=now)

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (VaultPipelineStage.EDDIES.value, VaultPipelineOutcome.DEFERRED.value),
        (VaultPipelineStage.THREADS.value, VaultPipelineOutcome.DEFERRED.value),
    ]
    assert rows[0].id == run_id
    assert vault.link_methods == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "aged_into",
    [
        (timedelta(0), VaultPipelineOutcome.QUEUED.value),
        (timedelta(hours=6), VaultPipelineOutcome.DEFERRED.value),
    ],
    ids=["waits-as-a-row", "held-back-past-the-foreign-pass-ceiling"],
)
async def test_a_linker_waits_while_the_vault_reports_another_pass(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    monkeypatch: pytest.MonkeyPatch,
    aged_into: tuple[timedelta, str],
) -> None:
    """The foreign-pass wait is a row due again later, bounded by its old ceiling."""
    vault, resolve = await vaults()

    async def _going(*_args: object) -> bool:
        return True

    monkeypatch.setattr(vault_pass_step, "vault_reports_a_pass_going", _going)
    age, outcome = aged_into
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        stage=VaultPipelineStage.EMBEDDINGS.value,
        trigger=VaultPipelineTrigger.ON_DEMAND.value,
        outcome=VaultPipelineOutcome.QUEUED.value,
        attempt_count=0,
        ran_at=now - age,
        next_check_at=now,
    )

    await tick_vault_passes(factory, resolve, now=now)

    assert (await _row(db_session, run_id)).outcome == outcome
    assert vault.link_methods == []


@pytest.mark.asyncio
async def test_a_timed_out_linker_is_not_resent_while_the_vault_is_still_busy(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#3866 as a row: the resubmit waits for the vault, checked on the cadence."""
    vault, resolve = await vaults()

    async def _going(*_args: object) -> bool:
        return True

    monkeypatch.setattr(vault_pass_step, "vault_reports_a_pass_going", _going)
    now = datetime.now(UTC)
    run_id = await _seed(
        db_session,
        stage=VaultPipelineStage.EDDIES.value,
        admission_unanswered=True,
        ran_at=now - _LONG_AGO,
        next_check_at=now,
    )

    await tick_vault_passes(factory, resolve, now=now)

    waiting = await _row(db_session, run_id)
    assert (waiting.outcome, waiting.attempt_count) == (VaultPipelineOutcome.ATTEMPTED.value, 1)
    assert _aware(waiting.next_check_at) == now + _CAP
    assert vault.link_methods == []


@pytest.mark.asyncio
async def test_a_resubmit_held_by_a_pass_that_never_ends_stops_at_the_lock_ceiling(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#4072: the resubmit's lock wait ends ``ambiguous`` at the ceiling, as a job's does.

    The vault reports a pass going on every tick. The row waits on the held
    lock's cadence while it is younger than the ceiling, and on the first tick
    at or past it closes ``ambiguous``, unsent: the timed-out linker it waited
    for may have run or not, which is what ``ambiguous`` records.
    """
    vault, resolve = await vaults()

    async def _going(*_args: object) -> bool:
        return True

    monkeypatch.setattr(vault_pass_step, "vault_reports_a_pass_going", _going)
    caplog.set_level(logging.WARNING, logger=vault_pass_step.__name__)
    held = pass_wait(VaultPipelineStage.EDDIES, PassCondition.LOCK_HELD)
    assert held.ceiling is not None
    clock = datetime.now(UTC)
    ran_at = clock - held.ceiling + 3 * _CAP
    run_id = await _seed(
        db_session,
        stage=VaultPipelineStage.EDDIES.value,
        admission_unanswered=True,
        ran_at=ran_at,
        next_check_at=clock,
    )

    for _ in range(_MAX_TICKS):
        await tick_vault_passes(factory, resolve, now=clock)
        row = await _row(db_session, run_id)
        if row.outcome != VaultPipelineOutcome.ATTEMPTED.value:
            break
        assert clock - ran_at < held.ceiling
        due = _aware(row.next_check_at)
        assert due is not None
        clock = due

    assert (row.outcome, row.attempt_count) == (VaultPipelineOutcome.AMBIGUOUS.value, 1)
    assert clock - ran_at >= held.ceiling
    assert vault.link_methods == []
    assert vault_pass_step.LOCK_CEILING_EVENT in caplog.messages


# -- What the tick sets aside -------------------------------------------------


@pytest.mark.asyncio
async def test_a_row_whose_vault_cannot_be_resolved_is_set_aside_for_the_stale_horizon(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#3897 on the tick: logged by id, due again a stale horizon later, never fatal."""
    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)

    async def _broken(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        raise ValueError("stored connection is unreadable")

    caplog.set_level(logging.WARNING)
    await tick_vault_passes(factory, _broken, now=now)

    aside = await _row(db_session, run_id)
    assert _aware(aside.next_check_at) == now + timedelta(minutes=2)
    assert aside.resume_claim_id is None
    assert [r.__dict__["run_id"] for r in caplog.records if r.getMessage() == UNRESOLVED_EVENT] == [
        run_id
    ]


@pytest.mark.asyncio
async def test_a_job_whose_vault_answered_no_handshake_is_set_back_one_tick(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession]
) -> None:
    """#3900 on the tick: an unheard vault is not taken to have lost the job."""

    def _unreachable(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("vault is asleep")

    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)
    async with httpx.AsyncClient(transport=httpx.MockTransport(_unreachable)) as http:
        client = HttpCreekVaultClient("https://vault.example.test", "k", http_client=http)

        async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
            return client

        await tick_vault_passes(factory, _resolve, now=now)

    set_back = await _row(db_session, run_id)
    assert (set_back.outcome, set_back.job_id) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
    )
    assert _aware(set_back.next_check_at) == now + _FIRST_CHECK


@pytest.mark.asyncio
async def test_a_vault_that_never_answers_holds_only_its_own_slot(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """While one cold vault's step hangs, another account's row lands in the same tick."""
    cold, resolve_cold = await vaults(script={CLASSIFICATION_JOB: ["hang"]})
    _warm, resolve_warm = await vaults()

    async def _resolve(session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        return await (resolve_cold if user_id == _OWNER else resolve_warm)(session, user_id)

    neighbour_done = asyncio.Event()

    async def _observed(
        session_factory: async_sessionmaker[AsyncSession],
        resolve: Resolver,
        run: VaultPipelineRun,
        at: datetime,
    ) -> None:
        user_id = run.user_id
        await advance_within_budget(session_factory, resolve, run, at)
        if user_id == _NEIGHBOUR:
            neighbour_done.set()

    monkeypatch.setattr(vault_pass_tick, "_advance_within_budget", _observed)
    now = datetime.now(UTC)
    stuck = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)
    moving = await _seed(
        db_session,
        user_id=_NEIGHBOUR,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        job_id=CLASSIFICATION_JOB,
        next_check_at=now,
    )

    ticking = asyncio.create_task(tick_vault_passes(factory, _resolve, now=now))
    try:
        await asyncio.wait_for(neighbour_done.wait(), _SETTLE_SECONDS)
        assert (await _row(db_session, moving)).outcome == VaultPipelineOutcome.COMPLETED.value
        held = await _row(db_session, stuck)
        assert (held.outcome, held.resume_claim_id is not None) == (
            VaultPipelineOutcome.ATTEMPTED.value,
            True,
        )
        assert cold.count(f"{JOBS_PREFIX}{CLASSIFICATION_JOB}") == 1
        assert not ticking.done()
    finally:
        ticking.cancel()
        await asyncio.gather(ticking, return_exceptions=True)


@pytest.mark.asyncio
async def test_a_step_that_outlives_its_budget_is_cut_and_its_row_kept(
    db_session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    vaults: VaultBuilder,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A vault that never answers costs its row one budget: logged, released, due again later."""
    cold, resolve_cold = await vaults(script={CLASSIFICATION_JOB: ["hang"]})
    monkeypatch.setattr(vault_pass_tick, "VAULT_PASS_STEP_BUDGET_SECONDS", _CUT_BUDGET_SECONDS)
    now = datetime.now(UTC)
    stuck = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)

    caplog.set_level(logging.WARNING)
    await tick_vault_passes(factory, resolve_cold, now=now)

    left = await _row(db_session, stuck)
    assert (left.outcome, left.job_id, left.resume_claim_id) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
        None,
    )
    assert _aware(left.next_check_at) == now + _CAP
    assert vault_pass_tick.STEP_OUTLIVED_EVENT in [r.getMessage() for r in caplog.records]
    assert cold.count(f"{JOBS_PREFIX}{CLASSIFICATION_JOB}") == 1


@pytest.mark.asyncio
async def test_a_step_for_an_erased_account_stands_down(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """The account is gone: nothing is dialled on its behalf."""
    vault, resolve = await vaults()
    now = datetime.now(UTC)
    await _seed(db_session, user_id=_NEIGHBOUR, job_id=CLASSIFICATION_JOB, next_check_at=now)
    with patch.object(vault_pass_tick, "_stands_down", return_value=True):
        await tick_vault_passes(factory, resolve, now=now)

    assert vault.paths == []


# -- Recovery hands orphans to the tick ----------------------------------------


@pytest.mark.asyncio
async def test_recovery_makes_an_orphan_due_now_and_never_shortens_a_wait(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession]
) -> None:
    """No task, no dial: an abandoned row is handed over; a scheduled one keeps its time."""
    now = datetime.now(UTC)
    with_job = await _seed(db_session, job_id=CLASSIFICATION_JOB, ran_at=now - _LONG_AGO)
    unanswered = await _seed(
        db_session, stage=VaultPipelineStage.EMBEDDINGS.value, ran_at=now - _LONG_AGO
    )
    cooling = await _seed(
        db_session,
        stage=VaultPipelineStage.EDDIES.value,
        ran_at=now - _LONG_AGO,
        next_check_at=now + _LOST_JOB_COOLDOWN,
    )
    a_request = await _seed(
        db_session, stage=VaultPipelineStage.THREADS.value, ran_at=now - timedelta(seconds=30)
    )

    await resume_vault_pipeline_runs(factory, now=now, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE)

    assert _aware((await _row(db_session, with_job)).next_check_at) == now
    handed = await _row(db_session, unanswered)
    assert (_aware(handed.next_check_at), handed.admission_unanswered) == (now, True)
    assert (await _row(db_session, with_job)).admission_unanswered is False
    assert _aware((await _row(db_session, cooling)).next_check_at) == now + _LOST_JOB_COOLDOWN
    assert (await _row(db_session, a_request)).next_check_at is None


# -- A whole pass across a deploy, by ticks alone ------------------------------


@pytest.mark.asyncio
async def test_a_pass_survives_a_deploy_and_climbs_its_whole_ladder_on_ticks_alone(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """The request submits and returns with no task left; then nothing but ticks carry it."""
    vault, resolve = await vaults(script={CLASSIFICATION_JOB: ["running", "running"]})
    client = await resolve(db_session, _OWNER)
    await client.handshake()
    before = asyncio.all_tasks()
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.BULK_IMPORT
    )
    assert asyncio.all_tasks() == before

    clock = datetime.now(UTC) + VAULT_PIPELINE_UNOWNED_GRACE + _TICK
    await resume_vault_pipeline_runs(factory, now=clock, unowned_grace=VAULT_PIPELINE_UNOWNED_GRACE)
    for _ in range(_MAX_TICKS):
        await tick_vault_passes(factory, resolve, now=clock)
        if not await pipeline.pipeline_pass_in_flight(db_session, _OWNER):
            break
        clock += _TICK

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (stage.value, VaultPipelineOutcome.COMPLETED.value) for stage in UNGATED_LADDER
    ]
    assert rows[0].fragments_seen > 0
    assert rows[-1].fragments_seen == FRAGMENTS
    assert vault.count(CLASSIFICATIONS_PATH) == 1
    assert vault.link_methods == ["embeddings", "eddies", "threads"]


@pytest.mark.asyncio
async def test_a_tick_stopped_mid_step_loses_nothing_and_the_next_tick_carries_on(
    db_session: AsyncSession, factory: async_sessionmaker[AsyncSession], vaults: VaultBuilder
) -> None:
    """A deploy cancels a tick inside a status read; another worker's tick lands the pass (#3994).

    Nothing of the pass lived in the cancelled task: its row keeps its job id
    and is due again, and a tick in any worker -- here a second vault adapter,
    as a fresh process would build -- reads it and climbs on.
    """
    hanging, resolve_hanging = await vaults(script={CLASSIFICATION_JOB: ["hang"]})
    fresh, resolve_fresh = await vaults()
    now = datetime.now(UTC)
    run_id = await _seed(db_session, job_id=CLASSIFICATION_JOB, next_check_at=now)

    ticking = asyncio.create_task(tick_vault_passes(factory, resolve_hanging, now=now))
    await asyncio.wait_for(hanging.hung.wait(), timeout=_SETTLE_SECONDS)
    ticking.cancel()
    with pytest.raises(asyncio.CancelledError):
        await ticking

    kept = await _row(db_session, run_id)
    assert (kept.outcome, kept.job_id) == (
        VaultPipelineOutcome.ATTEMPTED.value,
        CLASSIFICATION_JOB,
    )
    assert kept.next_check_at is not None

    later = now + VAULT_PIPELINE_UNOWNED_GRACE + _TICK
    for _ in range(_MAX_TICKS):
        await tick_vault_passes(factory, resolve_fresh, now=later)
        if not await pipeline.pipeline_pass_in_flight(db_session, _OWNER):
            break
        later += _TICK

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (stage.value, VaultPipelineOutcome.COMPLETED.value) for stage in UNGATED_LADDER
    ]
    assert fresh.count(CLASSIFICATIONS_PATH) == 0
    assert all(row.resume_claim_id is None for row in rows)


# -- The loop -------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_tick_that_cannot_reach_the_database_is_logged_and_the_loop_goes_on() -> None:
    """A database outage never kills the loop; the next tick simply tries again."""
    ticks: list[object] = []

    async def _cannot_connect(*args: object, **_kwargs: object) -> None:
        ticks.append(args)
        raise OSError("database connection unavailable")

    async def _stop_after_one(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch.object(vault_pass_tick, "tick_vault_passes", new=_cannot_connect),
        patch.object(vault_pass_tick.asyncio, "sleep", new=_stop_after_one),
        patch("services.vault_pass_tick._LOGGER.warning") as warned,
        pytest.raises(asyncio.CancelledError),
    ):
        await run_vault_pass_ticks(
            cast("async_sessionmaker[AsyncSession]", object()), cast("Resolver", object())
        )

    assert len(ticks) == 1
    assert [call.args[0] for call in warned.call_args_list] == [vault_pass_tick.TICK_FAILED_EVENT]
