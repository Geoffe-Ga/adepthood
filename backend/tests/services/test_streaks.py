"""Unit tests for :mod:`services.streaks` — DB-aware streak + milestone helpers."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import to_user_date
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.user import User
from schemas.milestone import Milestone
from services.streaks import (
    SubtractiveContext,
    check_milestones,
    compute_habit_streak,
    day_floor,
)
from tests.support.frozen_clock import freeze_domain_clock

# ── Frozen clock for date-coupled tests (§5.4 un-flake) ────────────────────
#
# ``compute_habit_streak`` walks backwards from ``today_in_tz(...)``,
# whose single wall-clock seam is ``now_in_tz`` inside ``domain.dates``
# (``today_in_tz`` resolves ``now_in_tz`` through the module namespace, so
# patching the latter freezes both for every caller).  Tests that pin
# completions to absolute calendar dates otherwise go red once the real
# "today" drifts past the one-day recency grace window; freezing that seam
# keeps those completions perpetually "current" regardless of system date.

# 18:00 UTC on 2026-06-15 = 11:00 PDT the same day, and 23:00 PDT the day
# before for the 06:00-UTC point — the exact instant the timezone-divergence
# tests below reason about, so both completions stay inside the grace window.
_FROZEN_NOW = datetime(2026, 6, 15, 18, 0, tzinfo=UTC)


@pytest.fixture
def frozen_clock(monkeypatch: pytest.MonkeyPatch) -> datetime:
    """Pin ``domain.dates``' wall clock to :data:`_FROZEN_NOW`.

    ``now_in_tz`` is the single clock seam the streak service reads:
    ``today_in_tz`` calls it through the module namespace, so patching it
    here freezes the recency gate for every caller without touching
    scattered call sites.  Returns the frozen instant for assertions.
    """
    return freeze_domain_clock(monkeypatch, _FROZEN_NOW)


async def _stored_streak(
    session: AsyncSession,
    goal_id: int,
    user_id: int,
    user_timezone: str = "UTC",
    subtractive: SubtractiveContext | None = None,
) -> int:
    """The streak of one goal's completions as the database returns them."""
    rows = await session.execute(
        select(GoalCompletion).where(
            col(GoalCompletion.goal_id) == goal_id, col(GoalCompletion.user_id) == user_id
        )
    )
    return compute_habit_streak(list(rows.scalars().all()), user_timezone, subtractive)


async def _make_goal(session: AsyncSession, user_id: int) -> Goal:
    """Create a habit + goal owned by ``user_id`` and return the persisted goal."""
    habit = Habit(
        name="Meditate",
        icon="meditate",
        start_date=datetime.now(tz=UTC).date(),
        stage="1",
        streak=0,
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    assert habit.id is not None

    goal = Goal(
        habit_id=habit.id,
        title="Sit ten minutes",
        tier="clear",
        target=1.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
    )
    session.add(goal)
    await session.commit()
    await session.refresh(goal)
    return goal


async def _make_user(session: AsyncSession) -> User:
    # ``password_hash`` is required at the model level (BUG-AUTH-018);
    # streak tests don't authenticate so any non-empty sentinel is fine.
    user = User(email="streaks@example.com", password_hash="x")
    session.add(user)
    await session.commit()
    await session.refresh(user)
    return user


def test_check_milestones_returns_only_newly_crossed() -> None:
    """Only thresholds where old < t <= new are returned (BUG-HABITS-008)."""
    assert check_milestones(7, [1, 3, 7, 14], old_streak=6) == [
        Milestone(threshold=7),
    ]


def test_check_milestones_all_new_when_old_is_zero() -> None:
    """With old_streak=0, all reached thresholds are returned."""
    assert check_milestones(7, [1, 3, 7, 14]) == [
        Milestone(threshold=1),
        Milestone(threshold=3),
        Milestone(threshold=7),
    ]


def test_check_milestones_returns_empty_when_none_reached() -> None:
    assert check_milestones(0, [1, 3, 7]) == []


@pytest.mark.asyncio
async def test_compute_consecutive_streak_counts_unique_days(
    db_session: AsyncSession,
) -> None:
    """Completions on consecutive days contribute to the streak (BUG-HABITS-011)."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    now = datetime.now(UTC)
    for days_ago in range(3):
        db_session.add(
            GoalCompletion(
                goal_id=goal.id,
                user_id=user.id,
                completed_units=goal.target,
                timestamp=now - timedelta(days=days_ago),
                local_day=(now - timedelta(days=days_ago)).date(),
            )
        )
    await db_session.commit()

    assert await _stored_streak(db_session, goal.id, user.id) == 3


@pytest.mark.asyncio
async def test_compute_consecutive_streak_collapses_same_day_rows(
    db_session: AsyncSession,
) -> None:
    """Multiple completions on the same day count as one streak day."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    for _ in range(3):
        db_session.add(
            GoalCompletion(goal_id=goal.id, user_id=user.id, completed_units=goal.target)
        )
    await db_session.commit()

    assert await _stored_streak(db_session, goal.id, user.id) == 1


@pytest.mark.asyncio
async def test_compute_consecutive_streak_ignores_most_recent_zero_unit_row(
    db_session: AsyncSession,
) -> None:
    """A most-recent did-not-complete row is ignored, like an absent day."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    now = datetime.now(UTC)
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user.id,
            completed_units=goal.target,
            timestamp=now - timedelta(days=1),
            local_day=(now - timedelta(days=1)).date(),
        )
    )
    await db_session.commit()
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user.id,
            completed_units=0,
            timestamp=now,
            local_day=now.date(),
        )
    )
    await db_session.commit()

    assert await _stored_streak(db_session, goal.id, user.id) == 1


@pytest.mark.asyncio
async def test_compute_consecutive_streak_matches_compute_habit_streak_on_zero_unit_row(
    db_session: AsyncSession,
) -> None:
    """The DB path and the in-memory path agree on a trailing zero-unit row."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    now = datetime.now(UTC)
    yesterday_completion = GoalCompletion(
        goal_id=goal.id,
        user_id=user.id,
        completed_units=goal.target,
        timestamp=now - timedelta(days=1),
        local_day=(now - timedelta(days=1)).date(),
    )
    today_zero_row = GoalCompletion(
        goal_id=goal.id,
        user_id=user.id,
        completed_units=0,
        timestamp=now,
        local_day=now.date(),
    )
    db_session.add(yesterday_completion)
    await db_session.commit()
    db_session.add(today_zero_row)
    await db_session.commit()

    db_streak = await _stored_streak(db_session, goal.id, user.id, "UTC")
    memory_streak = compute_habit_streak([yesterday_completion, today_zero_row], "UTC")

    assert db_streak == memory_streak
    assert db_streak == 1


@pytest.mark.asyncio
@pytest.mark.usefixtures("frozen_clock")
async def test_compute_consecutive_streak_zero_unit_row_does_not_extend_grace(
    db_session: AsyncSession,
) -> None:
    """A trailing zero-unit row cannot rescue a chain that is already stale."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    stale_completion = datetime(2026, 6, 12, 12, 0, tzinfo=UTC)
    today_zero_row = datetime(2026, 6, 15, 18, 0, tzinfo=UTC)
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user.id,
            completed_units=goal.target,
            timestamp=stale_completion,
            local_day=stale_completion.date(),
        )
    )
    await db_session.commit()
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user.id,
            completed_units=0,
            timestamp=today_zero_row,
            local_day=today_zero_row.date(),
        )
    )
    await db_session.commit()

    assert await _stored_streak(db_session, goal.id, user.id, "UTC") == 0


@pytest.mark.asyncio
async def test_compute_consecutive_streak_returns_zero_for_new_goal(
    db_session: AsyncSession,
) -> None:
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    assert await _stored_streak(db_session, goal.id, user.id) == 0


# ── BUG-STREAK-002: streak counted in user TZ, not server UTC ──────────────


@pytest.mark.asyncio
@pytest.mark.usefixtures("frozen_clock")
async def test_streak_uses_persisted_local_day_across_utc_midnight(
    db_session: AsyncSession,
) -> None:
    """Persisted Pacific days remain distinct despite one shared UTC date.

    Recreates the BUG-STREAK-002 boundary, now with the write-time calendar
    identity made explicit. Both timestamps fall on UTC date 2026-06-15,
    while their canonical Pacific ``local_day`` values are June 14 and 15.
    Streak reads must not reinterpret the immutable audit timestamp.
    """
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    # 23:00 PDT on 2026-06-14 = 06:00 UTC on 2026-06-15
    late_pacific_yesterday = datetime(2026, 6, 15, 6, 0, tzinfo=UTC)
    # 11:00 PDT on 2026-06-15 = 18:00 UTC on 2026-06-15
    morning_pacific_today = datetime(2026, 6, 15, 18, 0, tzinfo=UTC)

    db_session.add_all(
        [
            GoalCompletion(
                goal_id=goal.id,
                user_id=user.id,
                completed_units=goal.target,
                timestamp=late_pacific_yesterday,
                local_day=date(2026, 6, 14),
            ),
            GoalCompletion(
                goal_id=goal.id,
                user_id=user.id,
                completed_units=goal.target,
                timestamp=morning_pacific_today,
                local_day=date(2026, 6, 15),
            ),
        ]
    )
    await db_session.commit()

    # Calendar membership is durable; the supplied timezone only determines
    # which date is "today" for the recency gate.
    assert await _stored_streak(db_session, goal.id, user.id, "UTC") == 2
    assert (
        await _stored_streak(
            db_session,
            goal.id,
            user.id,
            "America/Los_Angeles",
        )
        == 2
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("frozen_clock")
async def test_streak_buckets_to_different_dates_pago_pago_vs_kiritimati(
    db_session: AsyncSession,
) -> None:
    """The same UTC instant credits different calendar dates per zone.

    Asserts on :func:`domain.dates.to_user_date` directly so the
    behaviour the BUG-STREAK-002 fix relies on (different bucketing per
    user TZ) is pinned by the test, not just the trivial
    ``streak == 1`` count which would pass for any single completion.
    """
    moment = datetime(2026, 6, 15, 0, 30, tzinfo=UTC)
    pago_date = to_user_date("Pacific/Pago_Pago", moment)
    kiritimati_date = to_user_date("Pacific/Kiritimati", moment)
    # Pacific/Pago_Pago is UTC-11; 00:30 UTC = 13:30 prior day local.
    assert pago_date == date(2026, 6, 14)
    # Pacific/Kiritimati is UTC+14; 00:30 UTC = 14:30 same UTC day local.
    assert kiritimati_date == date(2026, 6, 15)
    assert pago_date != kiritimati_date

    # Each write persists the date selected in its account zone; later reads
    # consume that date instead of re-bucketing the shared UTC instant.
    user = await _make_user(db_session)
    assert user.id is not None
    pago_goal = await _make_goal(db_session, user.id)
    assert pago_goal.id is not None
    kiritimati_goal = Goal(
        habit_id=pago_goal.habit_id,
        title="Sit ten minutes in Kiritimati",
        tier="stretch",
        target=1.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
    )
    db_session.add(kiritimati_goal)
    await db_session.commit()
    await db_session.refresh(kiritimati_goal)
    assert kiritimati_goal.id is not None
    db_session.add_all(
        [
            GoalCompletion(
                goal_id=pago_goal.id,
                user_id=user.id,
                completed_units=pago_goal.target,
                timestamp=moment,
                local_day=pago_date,
            ),
            GoalCompletion(
                goal_id=kiritimati_goal.id,
                user_id=user.id,
                completed_units=kiritimati_goal.target,
                timestamp=moment,
                local_day=kiritimati_date,
            ),
        ]
    )
    await db_session.commit()

    assert await _stored_streak(db_session, pago_goal.id, user.id, "Pacific/Pago_Pago") == 1
    assert await _stored_streak(db_session, kiritimati_goal.id, user.id, "Pacific/Kiritimati") == 1


# ── BUG-FE-HABIT-207 backend parity: recency gate on stale chains ──────────


def _utc_dt_n_days_ago(days: int) -> datetime:
    """Return a tz-aware UTC datetime ``days`` ago at noon for fixture clarity."""
    return (datetime.now(UTC) - timedelta(days=days)).replace(
        hour=12,
        minute=0,
        second=0,
        microsecond=0,
    )


def test_compute_habit_streak_returns_zero_when_chain_is_stale() -> None:
    """A 5-day chain that ended 5 days ago must report 0, not 5.

    Mirrors the frontend ``streakFromCompletions`` recency gate.  Without
    this the Habits list would advertise "10-day streak 🔥" while the
    stats overlay (which uses the frontend helper) shows 0 -- a visible
    discrepancy that the gate prevents.
    """
    user_id = 999
    goal_id = 1
    completions = [
        GoalCompletion(
            goal_id=goal_id,
            user_id=user_id,
            completed_units=1.0,
            timestamp=_utc_dt_n_days_ago(days_ago),
            local_day=_utc_dt_n_days_ago(days_ago).date(),
        )
        for days_ago in (5, 6, 7, 8, 9)
    ]

    assert compute_habit_streak(completions, "UTC") == 0


def test_compute_habit_streak_counts_chain_ending_yesterday() -> None:
    """A chain that ended yesterday is still active (one-day grace window)."""
    user_id = 999
    goal_id = 1
    completions = [
        GoalCompletion(
            goal_id=goal_id,
            user_id=user_id,
            completed_units=1.0,
            timestamp=_utc_dt_n_days_ago(days_ago),
            local_day=_utc_dt_n_days_ago(days_ago).date(),
        )
        for days_ago in (1, 2, 3)
    ]

    assert compute_habit_streak(completions, "UTC") == 3


def test_compute_habit_streak_counts_chain_including_today() -> None:
    """A chain that includes today reports the full length."""
    user_id = 999
    goal_id = 1
    completions = [
        GoalCompletion(
            goal_id=goal_id,
            user_id=user_id,
            completed_units=1.0,
            timestamp=_utc_dt_n_days_ago(days_ago),
            local_day=_utc_dt_n_days_ago(days_ago).date(),
        )
        for days_ago in (0, 1, 2)
    ]

    assert compute_habit_streak(completions, "UTC") == 3


@pytest.mark.asyncio
async def test_compute_consecutive_streak_returns_zero_when_chain_is_stale(
    db_session: AsyncSession,
) -> None:
    """DB path matches the in-memory path: a stale chain reports 0."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    for days_ago in (5, 6, 7):
        db_session.add(
            GoalCompletion(
                goal_id=goal.id,
                user_id=user.id,
                completed_units=goal.target,
                timestamp=_utc_dt_n_days_ago(days_ago),
                local_day=_utc_dt_n_days_ago(days_ago).date(),
            ),
        )
    await db_session.commit()

    assert await _stored_streak(db_session, goal.id, user.id, "UTC") == 0


# ── Subtractive habits: no-log days count as abstention success ────────────


def test_compute_habit_streak_subtractive_with_no_logs_counts_from_start_date() -> None:
    """A subtractive habit with zero logs accrues a streak day per calendar day.

    User opened the app every day but never had any sugar to log; the
    habit started 5 days ago, so the streak should be 6 (today + the
    five days since start).  This is the exact case the bug report
    pointed at: "It should still mark achieved if it hasn't been logged
    at all, meaning I have abstained."
    """
    today = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today - timedelta(days=5))

    assert compute_habit_streak([], "UTC", ctx) == 6


def test_compute_habit_streak_subtractive_breaks_on_transgression() -> None:
    """Logging above the clear threshold yesterday breaks the streak there.

    Today is still success (no log = 0 sugar), but yesterday's
    transgression (7 > clear=5) ends the chain — streak = 1.
    """
    yesterday = _utc_dt_n_days_ago(1)
    completions = [
        GoalCompletion(
            goal_id=1,
            user_id=1,
            completed_units=7.0,
            timestamp=yesterday,
            local_day=yesterday.date(),
        )
    ]
    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date - timedelta(days=10))

    assert compute_habit_streak(completions, "UTC", ctx) == 1


def test_compute_habit_streak_subtractive_below_threshold_keeps_streak() -> None:
    """A small log under the clear threshold still counts as a success day."""
    completions = [
        GoalCompletion(
            goal_id=1,
            user_id=1,
            completed_units=2.0,
            timestamp=_utc_dt_n_days_ago(days_ago),
            local_day=_utc_dt_n_days_ago(days_ago).date(),
        )
        for days_ago in (0, 1, 2)
    ]
    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date - timedelta(days=5))

    # Five days of habit existence, every day below the clear threshold ->
    # full streak from today back to start_date (6 days inclusive).
    assert compute_habit_streak(completions, "UTC", ctx) == 6


def test_compute_habit_streak_subtractive_at_threshold_is_success() -> None:
    """A log *equal* to the clear threshold is "just under" — the day still counts.

    The frontend's tier resolver treats ``total <= target`` as success
    for subtractive goals; the backend streak must agree or the tile's
    "Achieved Today!" badge and the streak counter diverge on the edge
    case.
    """
    today_dt = _utc_dt_n_days_ago(0)
    completions = [
        GoalCompletion(
            goal_id=1,
            user_id=1,
            completed_units=5.0,
            timestamp=today_dt,
            local_day=today_dt.date(),
        )
    ]
    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date)

    assert compute_habit_streak(completions, "UTC", ctx) == 1


def test_compute_habit_streak_subtractive_returns_zero_before_start_date() -> None:
    """A habit that hasn't started yet has no streak to accrue."""
    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date + timedelta(days=3))
    assert compute_habit_streak([], "UTC", ctx) == 0


@pytest.mark.asyncio
async def test_compute_consecutive_streak_subtractive_no_logs(
    db_session: AsyncSession,
) -> None:
    """DB path: a subtractive goal with no logs streaks from start_date.

    Mirrors :func:`test_compute_habit_streak_subtractive_with_no_logs_counts_from_start_date`
    so the in-memory path used by ``GET /habits`` and the per-goal DB
    path used during check-in report the same number.
    """
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date - timedelta(days=3))
    assert await _stored_streak(db_session, goal.id, user.id, "UTC", ctx) == 4


@pytest.mark.asyncio
async def test_compute_consecutive_streak_subtractive_breaks_on_transgression(
    db_session: AsyncSession,
) -> None:
    """DB path: a single above-threshold log day breaks the abstention chain."""
    user = await _make_user(db_session)
    assert user.id is not None
    goal = await _make_goal(db_session, user.id)
    assert goal.id is not None

    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user.id,
            completed_units=10.0,  # well above clear=5
            timestamp=_utc_dt_n_days_ago(2),
            local_day=_utc_dt_n_days_ago(2).date(),
        ),
    )
    await db_session.commit()

    today_date = datetime.now(UTC).date()
    ctx = SubtractiveContext(threshold=5.0, start_date=today_date - timedelta(days=10))
    # Today + yesterday are abstention days (streak=2), then day -2 is a
    # transgression that breaks the chain.
    assert await _stored_streak(db_session, goal.id, user.id, "UTC", ctx) == 2


# ── Low Grit is the bar for an additive day (#4191) ─────────────────────


def _logged(*amounts: tuple[int, float]) -> list[GoalCompletion]:
    """Completions ``days_ago`` before the frozen today, in the given amounts."""
    today = _FROZEN_NOW.date()
    return [
        GoalCompletion(
            goal_id=1, user_id=1, local_day=today - timedelta(days=ago), completed_units=units
        )
        for ago, units in amounts
    ]


@pytest.mark.usefixtures("frozen_clock")
@pytest.mark.parametrize(
    ("amounts", "expected"),
    [
        ([(1, 100), (0, 37)], 1),  # today short of the floor is grace
        ([(2, 100), (1, 37), (0, 100)], 1),  # yesterday short breaks the run
        ([(1, 100), (0, 100)], 2),  # exactly the floor counts
        ([(1, 99.5), (0, 99.5)], 0),
        ([(1, 100), (0, 60), (0, 40)], 2),  # tiers of one day add up
        ([(1, 100), (0, 120), (0, -30)], 1),  # a correction below the floor
    ],
)
def test_additive_day_counts_only_at_the_floor(
    amounts: list[tuple[int, float]], expected: int
) -> None:
    """Less than Low Grit never extends a run, however often it was logged."""
    assert compute_habit_streak(_logged(*amounts), "UTC", floor=100) == expected


@pytest.mark.usefixtures("frozen_clock")
def test_a_zero_floor_still_needs_something_logged() -> None:
    """A habit with no goals, or a zero target, counts any amount but not a miss."""
    assert day_floor([]) == 0
    assert compute_habit_streak(_logged((1, 0.5), (0, 1)), "UTC", floor=day_floor([])) == 2
    assert compute_habit_streak(_logged((1, 1), (0, 0)), "UTC", floor=0) == 1


@pytest.mark.usefixtures("frozen_clock")
def test_the_floor_never_reaches_a_limit_habit() -> None:
    """A subtractive habit is judged by its limit alone."""
    limit = SubtractiveContext(threshold=3, start_date=_FROZEN_NOW.date() - timedelta(days=2))
    assert compute_habit_streak(_logged((1, 2)), "UTC", limit, floor=3) == 3
