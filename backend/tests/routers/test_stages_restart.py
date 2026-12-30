"""Restart begins the program again at Beige, today, for anyone, at any time (#3954).

``POST /stages/restart`` is the Settings action. Owner decisions (sheet
2026-12-03-return-mode, recorded on #3954 and #3952): anyone may take it at any
stage, and like the Return's relaunch it stays in the SAME cycle (ADR 0013).
The running pass closes and a ``restart`` pass opens today, the lifetime and
Course high-water marks hold, a running Return is left in the same commit, and
no engagement history moves. The active practice follows the stage: with the
record back on stage 1, the stage-1 selection is the live one again.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, func, select

from domain.dates import ensure_aware, to_user_date
from domain.stage_progress import ensure_user_progress
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.metta_return_arc import MettaReturnArc
from models.practice import Practice
from models.practice_session import PracticeSession
from models.program_pass import PassOrigin, ProgramPass
from models.stage_progress import StageProgress
from models.user_practice import UserPractice
from seed_practices import seed_practices
from seed_stages import seed_stages

_RESTART_URL = "/stages/restart"
_TZ = "Pacific/Kiritimati"
# Day 50 of the first pass falls in stage 3.
_CURRENT_STAGE = 3
_HIGHEST = 3
_PASS_DAYS = 50
# A scheduled re-run whose day came this many days ago, unsettled by any read.
_PENDING_DAYS_AGO = 3


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Create an account in ``_TZ`` and return ``(auth headers, user_id)``."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
            "timezone": _TZ,
        },
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, data["user_id"]


async def _passes(session: AsyncSession, user_id: int) -> list[ProgramPass]:
    """Every pass ``user_id`` has, oldest first, read fresh."""
    session.expire_all()
    result = await session.execute(
        select(ProgramPass)
        .where(col(ProgramPass.user_id) == user_id)
        .order_by(col(ProgramPass.pass_number))
    )
    return list(result.scalars().all())


async def _progress(session: AsyncSession, user_id: int) -> StageProgress:
    """The caller's progress row, read fresh."""
    session.expire_all()
    result = await session.execute(
        select(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    return result.scalar_one()


async def _mid_stage_three(session: AsyncSession, user_id: int) -> StageProgress:
    """Put the account in stage 3 of its first cycle, with a live pass that began then."""
    await ensure_user_progress(session, user_id)
    progress = await _progress(session, user_id)
    (live,) = await _passes(session, user_id)
    anchor = datetime.now(UTC) - timedelta(days=_PASS_DAYS)
    progress.program_started_at = anchor
    progress.stage_started_at = anchor
    progress.current_stage = _CURRENT_STAGE
    progress.completed_stages = list(range(1, _CURRENT_STAGE))
    progress.highest_stage_reached = _HIGHEST
    live.started_on = to_user_date(_TZ, anchor)
    session.add_all([progress, live])
    await session.commit()
    return await _progress(session, user_id)


def _today() -> date:
    return to_user_date(_TZ, datetime.now(UTC))


@pytest.mark.asyncio
async def test_restart_at_stage_three_lands_on_beige_of_the_same_cycle(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 1, same cycle, a calendar from today; the lifetime mark holds."""
    headers, user_id = await _signup(async_client, "restart_beige")
    before = await _mid_stage_three(db_session, user_id)
    started = datetime.now(UTC)

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["current_stage"] == 1
    assert body["completed_stages"] == []
    assert body["cycle_number"] == before.cycle_number
    after = await _progress(db_session, user_id)
    assert after.current_stage == 1
    assert after.completed_stages == []
    assert after.cycle_number == before.cycle_number
    assert after.highest_stage_reached == _HIGHEST
    assert after.program_started_at is not None
    assert ensure_aware(after.program_started_at) >= started
    assert after.pending_pass_starts_on is None


@pytest.mark.asyncio
async def test_restart_closes_the_pass_and_opens_a_restart_pass_today(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The outgoing pass keeps what it reached; the new ribbon starts empty today."""
    headers, user_id = await _signup(async_client, "restart_pass")
    await _mid_stage_three(db_session, user_id)

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    outgoing, incoming = await _passes(db_session, user_id)
    assert outgoing.ended_on == _today() - timedelta(days=1)
    assert outgoing.reached_stage == _CURRENT_STAGE
    assert incoming.origin == PassOrigin.RESTART
    assert incoming.started_on == _today()
    assert incoming.ended_on is None


@pytest.mark.asyncio
async def test_restart_over_an_arrived_pending_pass_keeps_the_cycle(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A re-run whose day came unread is recorded, but never loops the cycle.

    Restart is the relaunch's own path, so the scheduled pass it is first to
    open ends as a ``rescaffold`` pass while the cycle and its retained anchors
    stay the Restart's own (ADR 0013).
    """
    headers, user_id = await _signup(async_client, "restart_pending")
    before = await _mid_stage_three(db_session, user_id)
    held_anchors = list(before.past_cycle_anchors or [])
    before.pending_pass_starts_on = _today() - timedelta(days=_PENDING_DAYS_AGO)
    db_session.add(before)
    await db_session.commit()

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["cycle_number"] == before.cycle_number
    after = await _progress(db_session, user_id)
    assert after.cycle_number == before.cycle_number
    assert (after.past_cycle_anchors or []) == held_anchors
    assert after.current_stage == 1
    assert after.pending_pass_starts_on is None
    _original, arrived, restarted = await _passes(db_session, user_id)
    assert arrived.origin == PassOrigin.RESCAFFOLD
    assert arrived.ended_on == _today() - timedelta(days=1)
    assert restarted.origin == PassOrigin.RESTART
    assert restarted.started_on == _today()


@pytest.mark.asyncio
async def test_restart_is_open_to_anyone_even_on_day_one(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """No stage, cycle or Return gate: a brand-new account can restart too."""
    headers, user_id = await _signup(async_client, "restart_day_one")
    await ensure_user_progress(db_session, user_id)

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    after = await _progress(db_session, user_id)
    assert after.current_stage == 1
    assert [p.origin for p in await _passes(db_session, user_id)][-1] == PassOrigin.RESTART


@pytest.mark.asyncio
async def test_restart_with_no_progress_row_is_404_and_creates_none(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Nothing to restart; no row is made as a side effect."""
    headers, user_id = await _signup(async_client, "restart_no_row")
    db_session.expire_all()
    existing = await db_session.execute(
        select(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    for row in existing.scalars().all():
        await db_session.delete(row)
    await db_session.commit()

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.NOT_FOUND
    db_session.expire_all()
    count = await db_session.execute(
        select(func.count()).select_from(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    assert count.scalar_one() == 0


@pytest.mark.asyncio
async def test_restart_during_a_return_leaves_the_arc_in_the_same_commit(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A running arc is set down; it is never left dangling over the new pass."""
    headers, user_id = await _signup(async_client, "restart_arc")
    await _mid_stage_three(db_session, user_id)
    arc = MettaReturnArc(user_id=user_id, started_at=datetime.now(UTC) - timedelta(days=3))
    db_session.add(arc)
    await db_session.commit()
    await db_session.refresh(arc)
    arc_id = arc.id

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    db_session.expire_all()
    left = await db_session.get(MettaReturnArc, arc_id)
    assert left is not None
    assert left.left_at is not None
    state = await async_client.get("/metta-return", headers=headers)
    assert state.json()["arc"] is None


@pytest.mark.asyncio
async def test_restart_with_no_arc_leaves_no_arc_behind(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """With no Return running, the restart writes no arc row."""
    headers, user_id = await _signup(async_client, "restart_no_arc")
    await _mid_stage_three(db_session, user_id)

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    db_session.expire_all()
    arcs = await db_session.execute(
        select(func.count())
        .select_from(MettaReturnArc)
        .where(col(MettaReturnArc.user_id) == user_id)
    )
    assert arcs.scalar_one() == 0


async def _history(session: AsyncSession, user_id: int) -> tuple[int, int, int, int, int]:
    """The caller's habit, goal-completion, practice-selection and session ids."""
    habit = Habit(
        user_id=user_id,
        name="Morning sit",
        icon="🧘",
        start_date=_today(),
        energy_cost=1,
        energy_return=2,
        revealed=True,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    assert habit.id is not None
    goal = Goal(
        habit_id=habit.id,
        title="Sit",
        tier="low",
        target=10.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
    )
    practice = Practice(
        stage_number=_CURRENT_STAGE,
        name="Stage three sitting",
        description="d",
        instructions="i",
        default_duration_minutes=10.0,
    )
    session.add_all([goal, practice])
    await session.commit()
    await session.refresh(goal)
    await session.refresh(practice)
    assert goal.id is not None
    assert practice.id is not None
    completion = GoalCompletion(
        goal_id=goal.id,
        user_id=user_id,
        timestamp=datetime.now(UTC),
        local_day=_today(),
        completed_units=10.0,
    )
    selection = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=_CURRENT_STAGE,
        start_date=_today() - timedelta(days=5),
    )
    session.add_all([completion, selection])
    await session.commit()
    await session.refresh(completion)
    await session.refresh(selection)
    assert completion.id is not None
    assert selection.id is not None
    sitting = PracticeSession(
        user_id=user_id,
        user_practice_id=selection.id,
        duration_minutes=10.0,
        timestamp=datetime.now(UTC),
    )
    session.add(sitting)
    await session.commit()
    await session.refresh(sitting)
    assert sitting.id is not None
    return habit.id, goal.id, completion.id, selection.id, sitting.id


@pytest.mark.asyncio
async def test_restart_keeps_habits_check_ins_and_practice_history(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Every habit, check-in, practice selection and session survives as it was."""
    headers, user_id = await _signup(async_client, "restart_history")
    await _mid_stage_three(db_session, user_id)
    habit_id, goal_id, completion_id, selection_id, session_id = await _history(db_session, user_id)

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    db_session.expire_all()
    assert await db_session.get(Habit, habit_id) is not None
    assert await db_session.get(Goal, goal_id) is not None
    assert await db_session.get(GoalCompletion, completion_id) is not None
    assert await db_session.get(PracticeSession, session_id) is not None
    selection = await db_session.get(UserPractice, selection_id)
    assert selection is not None
    # The stage-3 selection is history, not deleted or closed: it is live again
    # when the person reaches stage 3 on the new pass.
    assert selection.end_date is None


@pytest.mark.asyncio
async def test_restart_requires_auth(async_client: AsyncClient) -> None:
    """No credential, no restart."""
    resp = await async_client.post(_RESTART_URL)
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_restart_turns_the_practice_banner_back_to_beige(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The server's own current practice follows the stage back to stage 1."""
    await seed_stages(db_session)
    await seed_practices(db_session)
    headers, user_id = await _signup(async_client, "restart_practice")
    await _mid_stage_three(db_session, user_id)
    before = await async_client.get("/user-practices/current/frequency", headers=headers)
    assert before.status_code == HTTPStatus.OK
    assert before.json()["stage_number"] == _CURRENT_STAGE

    resp = await async_client.post(_RESTART_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    after = await async_client.get("/user-practices/current/frequency", headers=headers)
    assert after.status_code == HTTPStatus.OK
    assert after.json()["stage_number"] == 1
