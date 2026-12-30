"""Tests for the completion-candidate gathering service (#816)."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from conftest import test_engine
from models.goal import Goal
from models.habit import Habit
from models.practice import Practice
from models.user import User
from models.user_practice import UserPractice
from services.completion_candidates import (
    MAX_CANDIDATES,
    gather_candidates,
)

_MAX_GATHER_QUERIES = 3  # habits + goals (selectinload) — constant in habit count


async def _user(session: AsyncSession, email: str = "cand@example.com") -> int:
    user = User(email=email, password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.commit()
    await session.refresh(user)
    assert user.id is not None
    return user.id


async def _habit(
    session: AsyncSession,
    user_id: int,
    name: str,
    *,
    tiers: tuple[str, ...],
    revealed: bool = True,
) -> Habit:
    """Create a habit ``name`` with one goal per tier in ``tiers`` (in order)."""
    habit = Habit(
        name=name,
        icon="🧘",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
        revealed=revealed,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    for tier in tiers:
        session.add(
            Goal(
                habit_id=habit.id,
                title=tier,
                tier=tier,
                target=1.0,
                target_unit="x",
                frequency=1.0,
                frequency_unit="per_day",
                is_additive=True,
            ),
        )
    await session.commit()
    await session.refresh(habit)
    return habit


async def _goal_id(session: AsyncSession, habit_id: int, tier: str) -> int:
    result = await session.execute(
        select(Goal.id).where(Goal.habit_id == habit_id, Goal.tier == tier),
    )
    gid = result.scalars().one()
    assert gid is not None
    return int(gid)


@contextmanager
def _count_selects() -> Iterator[list[str]]:
    """Count SELECT statements run against the shared test engine."""
    counter: list[str] = []

    def _before(
        _conn: object,
        _cursor: object,
        statement: str,
        _params: object,
        _context: object,
        _executemany: bool,  # SQLAlchemy event positional contract
    ) -> None:
        if statement.lstrip().upper().startswith("SELECT"):
            counter.append(statement)

    sync_engine = test_engine.sync_engine
    event.listen(sync_engine, "before_cursor_execute", _before)
    try:
        yield counter
    finally:
        event.remove(sync_engine, "before_cursor_execute", _before)


@pytest.mark.asyncio
async def test_clear_tier_goal_is_the_target(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    habit = await _habit(db_session, user_id, "Meditate", tiers=("low", "clear", "stretch"))
    assert habit.id is not None
    clear_id = await _goal_id(db_session, habit.id, "clear")

    candidates = await gather_candidates(db_session, user_id)

    assert len(candidates) == 1
    assert candidates[0].target_id == clear_id
    assert candidates[0].target_type == "habit"
    assert candidates[0].name == "Meditate"
    assert candidates[0].index == 0


@pytest.mark.asyncio
async def test_first_goal_fallback_when_no_clear_tier(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    habit = await _habit(db_session, user_id, "Stretch only", tiers=("low", "stretch"))
    assert habit.id is not None
    low_id = await _goal_id(db_session, habit.id, "low")

    candidates = await gather_candidates(db_session, user_id)

    assert len(candidates) == 1
    assert candidates[0].target_id == low_id  # first goal (lowest id), no clear tier


@pytest.mark.asyncio
async def test_goalless_habit_is_skipped(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    await _habit(db_session, user_id, "Has goal", tiers=("clear",))
    await _habit(db_session, user_id, "No goals", tiers=())

    candidates = await gather_candidates(db_session, user_id)

    assert [c.name for c in candidates] == ["Has goal"]


@pytest.mark.asyncio
async def test_dense_indices_and_deterministic_order(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    await _habit(db_session, user_id, "A", tiers=("clear",))
    await _habit(db_session, user_id, "B", tiers=("clear",))
    await _habit(db_session, user_id, "C", tiers=("clear",))

    candidates = await gather_candidates(db_session, user_id)

    assert [c.index for c in candidates] == [0, 1, 2]
    assert [c.name for c in candidates] == ["A", "B", "C"]  # habit-id order


@pytest.mark.asyncio
async def test_empty_when_no_habits(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    assert await gather_candidates(db_session, user_id) == []


@pytest.mark.asyncio
async def test_caps_at_max_candidates_and_warns(
    db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    user_id = await _user(db_session)
    for i in range(MAX_CANDIDATES + 2):
        await _habit(db_session, user_id, f"H{i:03d}", tiers=("clear",))

    with caplog.at_level(logging.WARNING):
        candidates = await gather_candidates(db_session, user_id)

    assert len(candidates) == MAX_CANDIDATES
    assert [c.index for c in candidates] == list(range(MAX_CANDIDATES))
    assert any("truncated" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_the_budget_covers_a_full_set_of_habits_and_practices(
    db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """Thirty habits and a practice are all offered, none cut (#4162)."""
    user_id = await _user(db_session)
    names = [f"H{i:03d}" for i in range(30)]
    for name in names:
        await _habit(db_session, user_id, name, tiers=("clear",))
    await _active_practice(db_session, user_id, "Morning sit")

    with caplog.at_level(logging.WARNING):
        candidates = await gather_candidates(db_session, user_id, include_practices=True)

    assert [c.name for c in candidates] == [*names, "Morning sit"]
    assert not any("truncated" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_locked_habits_are_the_first_to_go_when_the_budget_is_spent(
    db_session: AsyncSession,
) -> None:
    """A locked habit is still offered, but never at the cost of an open one or a practice."""
    user_id = await _user(db_session)
    await _habit(db_session, user_id, "Locked", tiers=("clear",), revealed=False)
    for i in range(MAX_CANDIDATES - 2):
        await _habit(db_session, user_id, f"H{i:03d}", tiers=("clear",))

    with_room = await gather_candidates(db_session, user_id)
    assert with_room[-1].name == "Locked"
    await _habit(db_session, user_id, "Last open", tiers=("clear",))
    await _active_practice(db_session, user_id, "Morning sit")
    spent = await gather_candidates(db_session, user_id, include_practices=True)

    assert [c.name for c in spent[-2:]] == ["Last open", "Morning sit"]
    assert [c.index for c in spent] == list(range(MAX_CANDIDATES))


async def _active_practice(session: AsyncSession, user_id: int, name: str) -> int:
    """Seed a Practice + active UserPractice; return the user_practice id."""
    practice = Practice(
        stage_number=1,
        name=name,
        description="x",
        instructions="x",
        default_duration_minutes=10.0,
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": 10},
    )
    session.add(practice)
    await session.commit()
    await session.refresh(practice)
    user_practice = UserPractice(
        user_id=user_id, practice_id=practice.id, stage_number=1, start_date=date(2025, 1, 1)
    )
    session.add(user_practice)
    await session.commit()
    await session.refresh(user_practice)
    assert user_practice.id is not None
    return user_practice.id


@pytest.mark.asyncio
async def test_include_practices_adds_active_practices(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    await _habit(db_session, user_id, "Only habit", tiers=("clear",))
    up_id = await _active_practice(db_session, user_id, "Morning sit")

    off = await gather_candidates(db_session, user_id, include_practices=False)
    on = await gather_candidates(db_session, user_id, include_practices=True)

    assert [c.name for c in off] == ["Only habit"]  # practices excluded by default
    assert [c.name for c in on] == ["Only habit", "Morning sit"]  # appended, shared budget
    practice = next(c for c in on if c.target_type == "practice")
    assert practice.target_id == up_id
    assert practice.index == 1  # dense index continues after the habit


@pytest.mark.asyncio
async def test_a_habits_unit_reaches_the_candidate_and_a_practices_stays_none(
    db_session: AsyncSession,
) -> None:
    """The representative goal's unit travels; a practice tracks none.

    That asymmetry is not cosmetic: ``normalise_unit`` returns ``None`` for a
    ``target_unit`` of ``None``, which is exactly what makes a practice
    structurally incapable of carrying a detected amount.
    """
    user_id = await _user(db_session)
    await _habit(db_session, user_id, "Drink water", tiers=("clear",))
    await _active_practice(db_session, user_id, "Morning sit")

    candidates = await gather_candidates(db_session, user_id, include_practices=True)

    habit = next(c for c in candidates if c.target_type == "habit")
    practice = next(c for c in candidates if c.target_type == "practice")
    assert habit.target_unit == "x"  # what ``_habit`` seeds on its goals
    assert practice.target_unit is None


@pytest.mark.asyncio
async def test_the_unit_comes_from_the_representative_goal_not_the_first_row(
    db_session: AsyncSession,
) -> None:
    """A tiered habit reports the CLEAR tier's unit, matching its target_id."""
    user_id = await _user(db_session)
    habit = await _habit(db_session, user_id, "Run", tiers=("low", "clear", "stretch"))
    clear_id = await _goal_id(db_session, habit.id or 0, "clear")
    # Only the CLEAR tier is re-denominated, so a helper reading the first row
    # (the LOW tier, still "x") reports a unit that does not match target_id.
    clear_goal = await db_session.get(Goal, clear_id)
    assert clear_goal is not None
    clear_goal.target_unit = "miles"
    await db_session.commit()

    candidates = await gather_candidates(db_session, user_id)

    assert candidates[0].target_id == clear_id
    assert candidates[0].target_unit == "miles"


@pytest.mark.asyncio
async def test_no_n_plus_one(db_session: AsyncSession) -> None:
    user_id = await _user(db_session)
    for i in range(5):
        await _habit(db_session, user_id, f"H{i}", tiers=("low", "clear"))

    with _count_selects() as queries:
        candidates = await gather_candidates(db_session, user_id)

    assert len(candidates) == 5
    assert len(queries) <= _MAX_GATHER_QUERIES, (
        f"expected <= {_MAX_GATHER_QUERIES} SELECTs (no N+1), got {len(queries)}"
    )


@pytest.mark.asyncio
async def test_only_the_callers_habits(db_session: AsyncSession) -> None:
    mine = await _user(db_session, "mine@example.com")
    other = await _user(db_session, "other@example.com")
    await _habit(db_session, mine, "Mine", tiers=("clear",))
    await _habit(db_session, other, "Theirs", tiers=("clear",))

    candidates = await gather_candidates(db_session, mine)

    assert [c.name for c in candidates] == ["Mine"]
