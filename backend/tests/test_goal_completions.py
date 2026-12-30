"""Tests for the goal completions API — DB-backed with authentication."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, date, datetime, time, timedelta
from http import HTTPStatus
from zoneinfo import ZoneInfo

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.dates import MAX_BACKFILL_DAYS, today_in_tz
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.goal_completion_idempotency import GoalCompletionSpend
from models.habit import Habit
from services.streaks import completions_by_habit, compute_habit_streak

# The shipped backfill window, spelled as a literal on purpose: see
# ``test_backfill_window_is_exactly_thirty_days_wide``.
_SHIPPED_BACKFILL_WINDOW_DAYS = 30

# Slack for "the stored timestamp is now": the request round-trip, not a day.
_NOW_TOLERANCE = timedelta(minutes=5)
# Where ``_completion_timestamp`` anchors a backfilled day in UTC.
_LOCAL_MIDDAY = time(12, 0)


async def _signup(client: AsyncClient, username: str = "goaluser") -> tuple[dict[str, str], int]:
    """Create a user and return (auth headers, user_id)."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, data["user_id"]


async def _seed_goal(
    db_session: AsyncSession,
    user_id: int,
    *,
    habit_name: str = "Meditation",
) -> Goal:
    """Create a habit + goal in the DB and return the goal."""
    habit = Habit(
        name=habit_name,
        icon="🧘",
        start_date=date(2025, 1, 1),
        energy_cost=10,
        energy_return=20,
        user_id=user_id,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)

    goal = Goal(
        habit_id=habit.id,
        title="Daily sit",
        tier="clear",
        target=10.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    db_session.add(goal)
    await db_session.commit()
    await db_session.refresh(goal)
    return goal


# ── Unauthenticated access ──────────────────────────────────────────────


@pytest.mark.asyncio
async def test_create_completion_requires_auth(async_client: AsyncClient) -> None:
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": 1, "did_complete": True},
    )
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


# ── Completion increments streak ─────────────────────────────────────────


@pytest.mark.asyncio
async def test_completion_increments_streak_and_returns_milestone(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, user_id = await _signup(async_client)
    goal = await _seed_goal(db_session, user_id)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    assert data["streak"] == 1
    assert data["reason_code"] == "streak_incremented"
    assert data["day_units"] == goal.target
    # ``Milestone`` schema expanded (BUG-SCHEMA-002): assert on the
    # threshold + the default ``kind`` rather than dict-equality so a
    # future field addition (e.g. ``label``) does not break this test.
    assert len(data["milestones"]) == 1
    milestone = data["milestones"][0]
    assert milestone["threshold"] == 1
    assert milestone["kind"] == "streak_milestone"


@pytest.mark.asyncio
async def test_same_day_completion_is_idempotent(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Second completion on the same day returns already_logged_today (BUG-HABITS-015)."""
    headers, user_id = await _signup(async_client)
    goal = await _seed_goal(db_session, user_id)

    # First completion
    resp1 = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp1.json()["streak"] == 1

    # Same-day retry
    resp2 = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp2.status_code == HTTPStatus.OK
    data = resp2.json()
    assert data["streak"] == 1
    assert data["reason_code"] == "already_logged_today"
    assert data["milestones"] == []
    assert data["day_units"] == goal.target


@pytest.mark.asyncio
async def test_explicit_units_store_typed_amount_instead_of_goal_target(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: a unit log persists the amount the person typed."""
    headers, user_id = await _signup(async_client, "typed_units")
    goal = await _seed_goal(db_session, user_id)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True, "completed_units": 3.5},
        headers=headers,
    )

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["day_units"] == 3.5
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    row = result.scalar_one()
    assert row.completed_units == 3.5


@pytest.mark.asyncio
async def test_explicit_same_day_units_accumulate_without_rewriting_timestamp(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: a later amount adjusts the one canonical goal/day row."""
    headers, user_id = await _signup(async_client, "accumulated_units")
    goal = await _seed_goal(db_session, user_id)
    goal_id = goal.id
    first = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal_id, "completed_units": 10},
        headers=headers,
    )
    assert first.status_code == HTTPStatus.OK

    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    original_timestamp = result.scalar_one().timestamp

    second = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal_id, "completed_units": 5},
        headers=headers,
    )

    assert second.status_code == HTTPStatus.OK
    assert second.json()["reason_code"] == "units_adjusted"
    assert second.json()["day_units"] == 15
    db_session.expire_all()
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    rows = list(result.scalars().all())
    assert len(rows) == 1
    assert rows[0].completed_units == 15
    assert rows[0].timestamp == original_timestamp


@pytest.mark.asyncio
async def test_replaying_same_explicit_operation_does_not_apply_delta_twice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: a committed request whose response was lost replays exactly once."""
    headers, user_id = await _signup(async_client, "lost_explicit_response")
    goal = await _seed_goal(db_session, user_id)
    goal_id = goal.id
    operation_headers = {**headers, "Idempotency-Key": "log-unit:lost-response-1"}

    first = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": 10},
        headers=operation_headers,
    )
    replay = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": 10},
        headers=operation_headers,
    )

    assert first.status_code == HTTPStatus.OK
    assert replay.status_code == HTTPStatus.OK
    assert first.json()["day_units"] == 10
    assert replay.json()["day_units"] == 10
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    assert result.scalar_one().completed_units == 10


@pytest.mark.asyncio
async def test_reused_explicit_operation_key_cannot_name_different_arithmetic(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: key reuse is a conflict, not an unrelated cached success."""
    headers, user_id = await _signup(async_client, "reused_explicit_key")
    goal = await _seed_goal(db_session, user_id)
    operation_headers = {**headers, "Idempotency-Key": "log-unit:reused-operation"}
    first = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": 10},
        headers=operation_headers,
    )

    conflicting = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": 5},
        headers=operation_headers,
    )

    assert first.status_code == HTTPStatus.OK
    assert conflicting.status_code == HTTPStatus.CONFLICT
    assert conflicting.json()["detail"] == "idempotency_key_reused"
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    assert result.scalar_one().completed_units == 10


@pytest.mark.asyncio
async def test_explicit_negative_units_subtract_and_floor_at_zero(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: corrections never leave a negative stored day total."""
    headers, user_id = await _signup(async_client, "negative_units")
    goal = await _seed_goal(db_session, user_id)
    goal_id = goal.id
    for amount, expected in ((12, 12), (-5, 7), (-99, 0)):
        resp = await async_client.post(
            "/goal_completions/",
            json={"goal_id": goal_id, "completed_units": amount},
            headers=headers,
        )
        assert resp.status_code == HTTPStatus.OK
        assert resp.json()["day_units"] == expected

    db_session.expire_all()
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    row = result.scalar_one()
    assert row.completed_units == 0


@pytest.mark.asyncio
async def test_day_units_sum_across_tier_goal_rows(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: ``goal_id`` is provenance; the response total belongs to the habit/day."""
    headers, user_id = await _signup(async_client, "tier_day_total")
    low = await _seed_goal(db_session, user_id)
    result = await db_session.execute(select(Habit).where(Habit.id == low.habit_id))
    habit = result.scalar_one()
    clear = Goal(
        habit_id=habit.id,
        title="Clear tier",
        tier="stretch",
        target=20.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    db_session.add(clear)
    await db_session.commit()
    await db_session.refresh(clear)

    first = await async_client.post(
        "/goal_completions/",
        json={"goal_id": low.id, "completed_units": 10},
        headers=headers,
    )
    second = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "completed_units": 5},
        headers=headers,
    )

    assert first.json()["day_units"] == 10
    assert second.json()["reason_code"] == "units_adjusted"
    assert second.json()["day_units"] == 15

    correction = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "completed_units": -5},
        headers=headers,
    )
    oversized = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "completed_units": -99},
        headers=headers,
    )

    assert correction.json()["day_units"] == 10
    assert correction.json()["streak"] == 1
    assert oversized.json()["day_units"] == 0
    assert oversized.json()["streak"] == 0


@pytest.mark.asyncio
async def test_subtracting_today_recomputes_and_can_reduce_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: adjustment responses derive streaks from the adjusted stored units."""
    headers, user_id = await _signup(async_client, "adjusted_streak")
    goal = await _seed_goal(db_session, user_id)
    yesterday = today_in_tz("UTC") - timedelta(days=1)
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user_id,
            local_day=yesterday,
            completed_units=10,
            timestamp=datetime.now(UTC) - timedelta(days=1),
        )
    )
    await db_session.commit()

    logged = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": 10},
        headers=headers,
    )
    corrected = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_units": -4},
        headers=headers,
    )

    assert logged.json()["streak"] == 2
    assert corrected.status_code == HTTPStatus.OK
    assert corrected.json()["streak"] == 1
    assert corrected.json()["reason_code"] == "units_adjusted"
    assert corrected.json()["day_units"] == 6


@pytest.mark.asyncio
async def test_a_day_joins_the_streak_when_its_logs_reach_low_grit(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A daily habit's streak, and its milestone, wait for the Low Grit amount.

    37 of 100 leaves the run where it was. The log that completes the day
    extends it and still names the milestone it crossed. Habit list and check-in
    agree at each step, though the day's logs sit on two different tiers.
    """
    headers, user_id = await _signup(async_client, "low_grit_day")
    clear = await _seed_goal(db_session, user_id, habit_name="Protein")
    clear.target = 135
    low = Goal(
        habit_id=clear.habit_id,
        title="Low",
        tier="low",
        target=100,
        target_unit="g",
        frequency=1,
        frequency_unit="per_day",
        is_additive=True,
    )
    db_session.add_all([clear, low])
    await db_session.commit()
    today = today_in_tz("UTC")
    db_session.add_all(
        GoalCompletion(
            goal_id=clear.id,
            user_id=user_id,
            local_day=today - timedelta(days=ago),
            completed_units=100,
            timestamp=datetime.now(UTC) - timedelta(days=ago),
        )
        for ago in (1, 2)
    )
    await db_session.commit()

    async def log(goal_id: int | None, units: float) -> tuple[int, str, list[int]]:
        body = (
            await async_client.post(
                "/goal_completions/",
                json={"goal_id": goal_id, "completed_units": units},
                headers=headers,
            )
        ).json()
        [habit] = (await async_client.get("/habits/", headers=headers)).json()
        assert habit["streak"] == body["streak"]
        return body["streak"], body["reason_code"], [m["threshold"] for m in body["milestones"]]

    clear_id, low_id = clear.id, low.id
    assert await log(clear_id, 37) == (2, "streak_held", [])
    assert await log(low_id, 63) == (3, "units_adjusted", [3])
    assert await log(low_id, -1) == (2, "units_adjusted", [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("did_complete", "completed_units"),
    [(True, 0), (False, 1), (False, -1), (True, "NaN"), (True, "Infinity")],
)
async def test_explicit_units_reject_invalid_completion_combinations(
    async_client: AsyncClient,
    db_session: AsyncSession,
    did_complete: bool,
    completed_units: float | str,
) -> None:
    """#2852: explicit amounts are finite and agree with completion polarity."""
    headers, user_id = await _signup(
        async_client, f"invalid-units-{did_complete}-{str(completed_units).lower()}"
    )
    goal = await _seed_goal(db_session, user_id)
    resp = await async_client.post(
        "/goal_completions/",
        json={
            "goal_id": goal.id,
            "did_complete": did_complete,
            "completed_units": completed_units,
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_zero_explicit_units_is_valid_for_a_miss(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: zero remains the explicit representation of ``did_complete=False``."""
    headers, user_id = await _signup(async_client, "zero-unit-miss")
    goal = await _seed_goal(db_session, user_id)
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": False, "completed_units": 0},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["day_units"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("tz", ["America/Los_Angeles", "Pacific/Auckland"])
async def test_same_day_completion_is_idempotent_for_non_utc_user(
    async_client: AsyncClient, db_session: AsyncSession, tz: str
) -> None:
    """Issue #412: duplicate detection must hold for non-UTC users on SQLite.

    ``day_bounds_in_tz`` used to return bounds pinned to the user's zone;
    SQLite compares DateTime(timezone=True) values lexically and ignores
    the offset suffix, so the in-day window query silently missed the
    first completion and the streak double-counted.
    """
    resp = await async_client.post(
        "/auth/signup",
        json={
            "email": f"tzdup-{tz.rsplit('/', maxsplit=1)[-1].lower()}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
            "timezone": tz,
        },
    )
    assert resp.status_code == HTTPStatus.OK
    headers = {"Authorization": f"Bearer {resp.json()['token']}"}
    goal = await _seed_goal(db_session, resp.json()["user_id"])

    resp1 = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp1.json()["reason_code"] == "streak_incremented"

    resp2 = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp2.status_code == HTTPStatus.OK
    data = resp2.json()
    assert data["reason_code"] == "already_logged_today"
    assert data["streak"] == 1


@pytest.mark.asyncio
async def test_local_day_row_is_adjusted_even_when_timestamp_falls_on_prior_day(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: canonical ``local_day`` wins after an account-timezone change."""
    headers, user_id = await _signup(async_client, "canonical_day_prior_timestamp")
    goal = await _seed_goal(db_session, user_id)
    goal_id = goal.id
    target_day = today_in_tz("UTC")
    # Keep the deliberately divergent audit instant inside the 90-day
    # completion transport window so the reload assertion exercises the wire.
    prior_timestamp = datetime.now(UTC) - timedelta(days=30)
    db_session.add(
        GoalCompletion(
            goal_id=goal_id,
            user_id=user_id,
            local_day=target_day,
            completed_units=4,
            timestamp=prior_timestamp,
        )
    )
    await db_session.commit()

    response = await asyncio.wait_for(
        async_client.post(
            "/goal_completions/",
            json={"goal_id": goal_id, "completed_units": 6},
            headers={**headers, "Idempotency-Key": "log-unit:canonical-today"},
        ),
        timeout=2,
    )

    assert response.status_code == HTTPStatus.OK
    assert response.json()["day_units"] == 10
    assert response.json()["streak"] == 1
    db_session.expire_all()
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    rows = list(result.scalars().all())
    assert len(rows) == 1
    assert rows[0].completed_units == 10
    # SQLite strips timezone metadata on round-trip; the wall-clock value is
    # the mutation-preservation invariant under test.
    assert rows[0].timestamp.replace(tzinfo=UTC) == prior_timestamp

    listed = await async_client.get("/habits/", headers=headers)
    assert listed.status_code == HTTPStatus.OK
    listed_habit = next(habit for habit in listed.json() if habit["id"] == goal.habit_id)
    assert listed_habit["streak"] == 1
    listed_completion = next(
        completion
        for listed_goal in listed_habit["goals"]
        for completion in listed_goal["completions"]
    )
    assert listed_completion["local_day"] == target_day.isoformat()


@pytest.mark.asyncio
async def test_timestamp_row_is_not_adjusted_when_canonical_local_day_differs(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2852: timestamp overlap cannot steal a write from its canonical day."""
    headers, user_id = await _signup(async_client, "canonical_day_future_timestamp")
    goal = await _seed_goal(db_session, user_id)
    goal_id = goal.id
    target_day = today_in_tz("UTC")
    prior_day = target_day - timedelta(days=1)
    db_session.add(
        GoalCompletion(
            goal_id=goal_id,
            user_id=user_id,
            local_day=prior_day,
            completed_units=4,
            timestamp=datetime.now(UTC),
        )
    )
    await db_session.commit()

    response = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal_id, "completed_units": 3},
        headers={**headers, "Idempotency-Key": "log-unit:canonical-next-day"},
    )

    assert response.status_code == HTTPStatus.OK
    assert response.json()["day_units"] == 3
    db_session.expire_all()
    result = await db_session.execute(
        select(GoalCompletion)
        .where(GoalCompletion.goal_id == goal_id)
        .order_by(col(GoalCompletion.local_day))
    )
    rows = list(result.scalars().all())
    assert [(row.local_day, row.completed_units) for row in rows] == [
        (prior_day, 4),
        (target_day, 3),
    ]


@pytest.mark.asyncio
async def test_consecutive_day_completions_build_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Completions on consecutive days build the streak."""
    headers, user_id = await _signup(async_client)
    goal = await _seed_goal(db_session, user_id)

    # Seed a completion for yesterday directly in the DB
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user_id,
            local_day=today_in_tz("UTC") - timedelta(days=1),
            completed_units=goal.target,
            timestamp=datetime.now(UTC) - timedelta(days=1),
        )
    )
    await db_session.commit()

    # Today's completion via API
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    expected_streak = 2
    assert data["streak"] == expected_streak


# ── Miss holds streak (recency grace) ─────────────────────────────────────


@pytest.mark.asyncio
async def test_miss_on_unscheduled_day_holds_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A miss on a non-scheduled day holds the streak rather than zeroing it."""
    headers, user_id = await _signup(async_client, "cadence_user")

    # Pick a weekday that is NOT today (in the user's timezone -- defaults
    # to UTC in tests so this matches the route handler's
    # ``today_in_tz(user_tz)`` resolution exactly).
    today_name = today_in_tz("UTC").strftime("%a")
    other_days = [
        day for day in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun") if day != today_name
    ]

    habit = Habit(
        name="Cadence",
        icon="📅",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=1,
        user_id=user_id,
        notification_days=other_days,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)

    goal = Goal(
        habit_id=habit.id,
        title="Daily sit",
        tier="clear",
        target=10.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    db_session.add(goal)
    await db_session.commit()
    await db_session.refresh(goal)

    # Seed yesterday's completion so the streak is 1 going in.
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user_id,
            local_day=today_in_tz("UTC") - timedelta(days=1),
            completed_units=goal.target,
            timestamp=datetime.now(UTC) - timedelta(days=1),
        )
    )
    await db_session.commit()

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": False},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    assert data["reason_code"] == "streak_held"
    assert data["streak"] == 1


@pytest.mark.asyncio
async def test_miss_within_grace_holds_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A miss logged today does not zero a chain that is still within grace."""
    headers, user_id = await _signup(async_client)
    goal = await _seed_goal(db_session, user_id)

    # Seed a completion yesterday
    db_session.add(
        GoalCompletion(
            goal_id=goal.id,
            user_id=user_id,
            local_day=today_in_tz("UTC") - timedelta(days=1),
            completed_units=goal.target,
            timestamp=datetime.now(UTC) - timedelta(days=1),
        )
    )
    await db_session.commit()

    # Log a miss today
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": False},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    assert data["streak"] == 1
    assert data["reason_code"] == "streak_held"
    assert data["milestones"] == []


@pytest.mark.asyncio
async def test_subtractive_transgression_resets_not_increments(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#782: a subtractive transgression returns streak 0 AND a reason that agrees.

    Previously reason_code came from the additive update_streak heuristic, so a
    transgression that zeroed the streak still reported "streak_incremented" —
    the flag contradicting the number.
    """
    headers, user_id = await _signup(async_client, "subuser")
    # Long abstention history so the pre-check-in streak is large.
    habit = Habit(
        name="No Sugar",
        icon="🍬",
        start_date=date(2025, 1, 1),
        energy_cost=10,
        energy_return=20,
        user_id=user_id,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    # Subtractive: clear threshold = 1 serving; logging the stretch goal's 5
    # servings today exceeds it -> a transgression that resets the streak.
    clear = Goal(
        habit_id=habit.id,
        title="Stay clean",
        tier="clear",
        target=1.0,
        target_unit="servings",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=False,
    )
    binge = Goal(
        habit_id=habit.id,
        title="Hard limit",
        tier="stretch",
        target=5.0,
        target_unit="servings",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=False,
    )
    db_session.add_all([clear, binge])
    await db_session.commit()
    await db_session.refresh(binge)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": binge.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    assert data["streak"] == 0
    assert data["reason_code"] == "streak_reset"
    assert data["reason_code"] != "streak_incremented"


# ── Unknown goal returns 404 ────────────────────────────────────────────


@pytest.mark.asyncio
async def test_unknown_goal_returns_404(async_client: AsyncClient) -> None:
    headers, _user_id = await _signup(async_client)
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": 999, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.NOT_FOUND


# ── User isolation ──────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_other_users_goal_returns_404(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    _alice_headers, alice_id = await _signup(async_client, "alice")
    bob_headers, _bob_id = await _signup(async_client, "bob")

    goal = await _seed_goal(db_session, alice_id)

    # Bob tries to complete Alice's goal — collapsed to 404 (not 403) so the
    # endpoint can't be used to enumerate other users' goals.
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=bob_headers,
    )
    assert resp.status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_cross_tenant_goal_completion_emits_audit_log(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A cross-tenant goal-completion probe emits a ``resource_access_denied`` row."""
    _alice_headers, alice_id = await _signup(async_client, "alice_audit")
    bob_headers, _bob_id = await _signup(async_client, "bob_audit")
    goal = await _seed_goal(db_session, alice_id)

    with caplog.at_level(logging.WARNING, logger="dependencies.ownership"):
        resp = await async_client.post(
            "/goal_completions/",
            json={"goal_id": goal.id, "did_complete": True},
            headers=bob_headers,
        )
    assert resp.status_code == HTTPStatus.NOT_FOUND
    deny_logs = [r for r in caplog.records if r.message == "resource_access_denied"]
    assert deny_logs, "expected a resource_access_denied audit log entry"
    assert getattr(deny_logs[0], "resource", None) == "goal"
    assert getattr(deny_logs[0], "resource_id", None) == goal.id


# ── Completion is persisted ──────────────────────────────────────────────


@pytest.mark.asyncio
async def test_completion_is_persisted_in_db(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, user_id = await _signup(async_client)
    goal = await _seed_goal(db_session, user_id)

    await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )

    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    completions = list(result.scalars().all())
    assert len(completions) == 1
    assert completions[0].user_id == user_id


# ── Concurrency: BUG-GOAL-001 / BUG-DB-008 ─────────────────────────────


_CONCURRENT_COMPLETION_FANOUT = 5


@pytest.mark.asyncio
@pytest.mark.usefixtures("disable_rate_limit")
async def test_concurrent_completions_yield_one_db_row(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Five simultaneous check-ins for the same goal/day persist exactly one row.

    Closes BUG-GOAL-001: the application-level pre-check
    (``_already_logged_today``) was the only guard against duplicate
    daily completions, and two concurrent requests could both pass it
    before either committed.  The unique-per-day index on
    ``goalcompletion`` plus the ``IntegrityError → already_logged_today``
    fallback keeps the row count at one.  Every loser gets the
    idempotent response shape so retries don't have to special-case
    409s.
    """
    signup_resp = await concurrent_async_client.post(
        "/auth/signup",
        json={
            "email": "racegoal@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    headers = {"Authorization": f"Bearer {signup_resp.json()['token']}"}
    user_id = signup_resp.json()["user_id"]

    async with concurrent_session_factory() as session:
        habit = Habit(
            name="Concurrency drill",
            icon="🏁",
            start_date=date(2025, 1, 1),
            energy_cost=1,
            energy_return=1,
            user_id=user_id,
        )
        session.add(habit)
        await session.commit()
        await session.refresh(habit)
        goal = Goal(
            habit_id=habit.id,
            title="Race",
            tier="clear",
            target=1.0,
            target_unit="reps",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=True,
        )
        session.add(goal)
        await session.commit()
        await session.refresh(goal)
        goal_id = goal.id

    responses = await asyncio.gather(
        *[
            concurrent_async_client.post(
                "/goal_completions/",
                json={"goal_id": goal_id, "did_complete": True},
                headers=headers,
            )
            for _ in range(_CONCURRENT_COMPLETION_FANOUT)
        ]
    )

    # Every response is OK with the idempotent shape; the unique index
    # collapses the race so the body is uniform regardless of who won.
    assert all(r.status_code == HTTPStatus.OK for r in responses)
    streaks = {r.json()["streak"] for r in responses}
    assert streaks == {1}, streaks
    reason_codes = {r.json()["reason_code"] for r in responses}
    assert reason_codes <= {"streak_incremented", "already_logged_today"}
    # At least one loser hit the IntegrityError / pre-check duplicate path,
    # otherwise the test is not actually exercising the race.
    assert "already_logged_today" in reason_codes

    async with concurrent_session_factory() as session:
        result = await session.execute(
            select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
        )
        rows = list(result.scalars().all())
    assert len(rows) == 1, [(r.id, r.timestamp) for r in rows]


@pytest.mark.asyncio
@pytest.mark.usefixtures("disable_rate_limit")
async def test_concurrent_explicit_units_accumulate_without_lost_updates(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """#2852: simultaneous signed logs serialize into the canonical row."""
    signup_resp = await concurrent_async_client.post(
        "/auth/signup",
        json={
            "email": "raceunits@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    headers = {"Authorization": f"Bearer {signup_resp.json()['token']}"}
    user_id = signup_resp.json()["user_id"]
    async with concurrent_session_factory() as session:
        goal = await _seed_goal(session, user_id, habit_name="Unit race")
        goal_id = goal.id

    responses = await asyncio.gather(
        *(
            concurrent_async_client.post(
                "/goal_completions/",
                json={"goal_id": goal_id, "completed_units": 2},
                headers=headers,
            )
            for _ in range(_CONCURRENT_COMPLETION_FANOUT)
        )
    )

    assert all(resp.status_code == HTTPStatus.OK for resp in responses)
    assert {resp.json()["reason_code"] for resp in responses} <= {
        "streak_held",
        "units_adjusted",
    }
    async with concurrent_session_factory() as session:
        result = await session.execute(
            select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
        )
        rows = list(result.scalars().all())
    assert len(rows) == 1
    assert rows[0].completed_units == 10


@pytest.mark.asyncio
@pytest.mark.usefixtures("disable_rate_limit")
async def test_concurrent_replay_of_one_explicit_operation_applies_once(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """#2852: one operation key deduplicates across simultaneous workers."""
    signup_resp = await concurrent_async_client.post(
        "/auth/signup",
        json={
            "email": "same-operation-race@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    headers = {
        "Authorization": f"Bearer {signup_resp.json()['token']}",
        "Idempotency-Key": "log-unit:same-race-operation",
    }
    user_id = signup_resp.json()["user_id"]
    async with concurrent_session_factory() as session:
        goal = await _seed_goal(session, user_id, habit_name="Replay race")
        goal_id = goal.id

    responses = await asyncio.gather(
        *[
            concurrent_async_client.post(
                "/goal_completions/",
                json={"goal_id": goal_id, "completed_units": 2},
                headers=headers,
            )
            for _ in range(_CONCURRENT_COMPLETION_FANOUT)
        ]
    )

    assert all(response.status_code == HTTPStatus.OK for response in responses)
    assert {response.json()["day_units"] for response in responses} == {2}
    async with concurrent_session_factory() as session:
        rows = list(
            (await session.execute(select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)))
            .scalars()
            .all()
        )
        spends = list(
            (
                await session.execute(
                    select(GoalCompletionSpend).where(GoalCompletionSpend.user_id == user_id)
                )
            )
            .scalars()
            .all()
        )
    assert len(rows) == 1
    assert rows[0].completed_units == 2
    assert len(spends) == 1


@pytest.mark.asyncio
async def test_completion_request_rejects_unknown_fields(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``extra="forbid"`` rejects unrecognised payload fields."""
    headers, user_id = await _signup(async_client, "extra_forbid")
    goal = await _seed_goal(db_session, user_id)

    resp = await async_client.post(
        "/goal_completions/",
        json={
            "goal_id": goal.id,
            "did_complete": True,
            "completed_at": "2024-01-01T00:00:00Z",  # client-supplied, not in schema
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


# ── Backfilling a missed past day ───────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize("days_back", [1, 3])
async def test_backfill_past_date_records_completion(
    async_client: AsyncClient, db_session: AsyncSession, days_back: int
) -> None:
    """``completed_on`` logs a check-in against that past calendar day.

    The 3-days-back case pins issue #269's offline-replay contract: a
    check-in queued offline on day T and replayed on T+3 must land on T's
    calendar day in the user's recorded timezone, not on the wall-clock
    day the device reconnected.
    """
    headers, user_id = await _signup(async_client, "backfiller")
    goal = await _seed_goal(db_session, user_id)
    target_day = today_in_tz("UTC") - timedelta(days=days_back)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": target_day.isoformat()},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    # reason_code now follows the actual streak transition (#782): backfilling
    # yesterday extends the current streak to 1 (incremented), but backfilling an
    # isolated day 3 back leaves the current streak at 0 — "held", not the old
    # "incremented" lie that contradicted the zero streak.
    expected_reason = "streak_incremented" if days_back == 1 else "streak_held"
    assert resp.json()["reason_code"] == expected_reason

    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    completions = list(result.scalars().all())
    assert len(completions) == 1
    assert completions[0].timestamp.date() == target_day


async def _stored_timestamp(db_session: AsyncSession, goal_id: int | None) -> datetime:
    """The single completion row's timestamp for ``goal_id``, as an aware UTC instant."""
    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
    )
    stamped = result.scalars().one().timestamp
    return stamped if stamped.tzinfo else stamped.replace(tzinfo=UTC)


@pytest.mark.asyncio
async def test_an_explicit_today_is_stamped_now_not_at_local_midday(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """#2905: naming today explicitly is a same-day log, stamped now.

    The journal accept now always names its day. Anchoring today at local
    midday would put a morning log in the future for the ``timestamp >= since``
    readers (invitations, contraction, load options).
    """
    headers, user_id = await _signup(async_client, "explicit_today")
    goal = await _seed_goal(db_session, user_id)

    before = datetime.now(UTC)
    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": today_in_tz("UTC").isoformat()},
        headers=headers,
    )

    assert resp.status_code == HTTPStatus.OK
    stamped = await _stored_timestamp(db_session, goal.id)
    assert abs(stamped - before) < _NOW_TOLERANCE
    # Near noon UTC the midday anchor also falls inside the tolerance, so pin
    # that it was not used: only a real clock read lands off the exact anchor.
    assert stamped != datetime.combine(today_in_tz("UTC"), _LOCAL_MIDDAY, tzinfo=UTC)


@pytest.mark.asyncio
async def test_an_explicit_past_day_is_still_anchored_at_local_midday(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The same-day carve-out leaves a backfilled day's midday anchor alone."""
    headers, user_id = await _signup(async_client, "explicit_yesterday")
    goal = await _seed_goal(db_session, user_id)
    yesterday = today_in_tz("UTC") - timedelta(days=1)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": yesterday.isoformat()},
        headers=headers,
    )

    assert resp.status_code == HTTPStatus.OK
    assert await _stored_timestamp(db_session, goal.id) == datetime.combine(
        yesterday, _LOCAL_MIDDAY, tzinfo=UTC
    )


@pytest.mark.asyncio
async def test_backfill_future_date_is_rejected(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A ``completed_on`` after today is a 400 -- you cannot log the future."""
    headers, user_id = await _signup(async_client, "future_backfiller")
    goal = await _seed_goal(db_session, user_id)
    tomorrow = today_in_tz("UTC") + timedelta(days=1)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": tomorrow.isoformat()},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "completion_date_in_future"


@pytest.mark.asyncio
async def test_backfill_beyond_lookback_window_is_rejected(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A ``completed_on`` older than the 30-day window is a 400.

    Caps how far a streak can be manufactured by backfilling past days.
    """
    headers, user_id = await _signup(async_client, "ancient_backfiller")
    goal = await _seed_goal(db_session, user_id)
    too_old = today_in_tz("UTC") - timedelta(days=31)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": too_old.isoformat()},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "completion_date_too_old"


@pytest.mark.asyncio
async def test_backfill_window_is_exactly_thirty_days_wide(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The oldest accepted day is exactly 30 days back, not one fewer.

    The sibling rejection test above uses a 31-day offset, so it stays green
    for any window narrower than 31 and pins nothing at the boundary. This
    one pins both halves: the shipped width is a product contract, and the
    service honours it exactly. The literal is deliberate -- deriving the
    offsets from ``MAX_BACKFILL_DAYS`` would move with any narrowing and
    assert nothing about what users were promised.
    """
    assert MAX_BACKFILL_DAYS == _SHIPPED_BACKFILL_WINDOW_DAYS
    headers, user_id = await _signup(async_client, "boundary_backfiller")
    goal = await _seed_goal(db_session, user_id)
    oldest_ok = today_in_tz("UTC") - timedelta(days=_SHIPPED_BACKFILL_WINDOW_DAYS)

    accepted = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": oldest_ok.isoformat()},
        headers=headers,
    )
    assert accepted.status_code == HTTPStatus.OK

    refused = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": (oldest_ok - timedelta(days=1)).isoformat()},
        headers=headers,
    )
    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert refused.json()["detail"] == "completion_date_too_old"


@pytest.mark.asyncio
async def test_backfill_same_past_day_is_idempotent(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Backfilling the same past day twice does not insert a second row."""
    headers, user_id = await _signup(async_client, "idempotent_backfiller")
    goal = await _seed_goal(db_session, user_id)
    yesterday = today_in_tz("UTC") - timedelta(days=1)
    payload = {"goal_id": goal.id, "completed_on": yesterday.isoformat()}

    first = await async_client.post("/goal_completions/", json=payload, headers=headers)
    assert first.status_code == HTTPStatus.OK

    second = await async_client.post("/goal_completions/", json=payload, headers=headers)
    assert second.status_code == HTTPStatus.OK
    assert second.json()["reason_code"] == "already_logged_today"

    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    assert len(list(result.scalars().all())) == 1


@pytest.mark.asyncio
async def test_backfill_past_day_coexists_with_today(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A backfilled past day and a same-session today log are distinct rows."""
    headers, user_id = await _signup(async_client, "coexist_backfiller")
    goal = await _seed_goal(db_session, user_id)
    yesterday = today_in_tz("UTC") - timedelta(days=1)

    backfill = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": yesterday.isoformat()},
        headers=headers,
    )
    assert backfill.status_code == HTTPStatus.OK

    today_log = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert today_log.status_code == HTTPStatus.OK
    # Yesterday + today is a two-day streak.
    expected_streak = 2
    assert today_log.json()["streak"] == expected_streak

    result = await db_session.execute(
        select(GoalCompletion).where(GoalCompletion.goal_id == goal.id)
    )
    assert len(list(result.scalars().all())) == 2


@pytest.mark.asyncio
async def test_response_streak_matches_db_after_commit(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The response ``streak`` is the post-commit DB value, not arithmetic."""
    headers, user_id = await _signup(async_client, "streak_truth")
    goal = await _seed_goal(db_session, user_id)

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    api_streak = resp.json()["streak"]

    # The API and the DB-level helper share a source of truth.
    assert goal.id is not None
    history = await completions_by_habit(db_session, [goal.habit_id], user_id)
    db_streak = compute_habit_streak(history[goal.habit_id], "UTC")
    assert api_streak == db_streak


# ── Subtractive habits: no-log days count as abstention success ──────────


# Three tiers matching the onboarding shape: low/clear/stretch with
# decreasing target values (subtractive = "stay under the target").
_SUBTRACTIVE_TIERS: tuple[tuple[str, float], ...] = (
    ("low", 10.0),
    ("clear", 5.0),
    ("stretch", 2.0),
)


async def _seed_subtractive_habit(
    db_session: AsyncSession,
    user_id: int,
    start_date: date,
) -> tuple[Goal, Goal, Goal]:
    """Create an abstain-style habit with the three-tier subtractive goal set.

    Returns ``(low, clear, stretch)``.  Mirrors the shape onboarding builds
    so the router's clear-tier lookup is exercised end-to-end — without
    this fixture the new ``_streak_contexts_for_habit`` DB query was
    never executed in any test, exactly the gap the PR review flagged.
    """
    habit = Habit(
        name="No sugar",
        icon="🍬",
        start_date=start_date,
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    goals: list[Goal] = []
    for tier, target in _SUBTRACTIVE_TIERS:
        goal = Goal(
            habit_id=habit.id,
            title=f"{tier} sugar",
            tier=tier,
            target=target,
            target_unit="g",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=False,
        )
        db_session.add(goal)
        goals.append(goal)
    await db_session.commit()
    for goal in goals:
        await db_session.refresh(goal)
    return goals[0], goals[1], goals[2]


@pytest.mark.asyncio
async def test_subtractive_check_in_uses_clear_tier_threshold(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """End-to-end: ``POST /goal_completions`` resolves the clear-tier sibling.

    The router's ``_streak_contexts_for_habit`` issues a live
    ``session.scalar(select(Goal.target).where(habit_id == ..., tier ==
    'clear'))`` query.  Unit tests on the streak helpers pass a hand-built
    context, so the wiring layer — the SELECT, the tier-string match,
    the SubtractiveContext build — is only covered through this test.

    Posts the check-in against the *stretch* tier (target=2, under
    clear=5) so today's stored row stays in the abstention range and the
    test cleanly demonstrates the subtractive walk: zero prior logs +
    habit started 3 days ago = 4 days of abstention (today + 3 prior).

    If the router silently fell back to additive logic the streak would
    be 1 (today only), so the assertion specifically pins the polarity.
    """
    headers, user_id = await _signup(async_client, "abstain_user")
    today = today_in_tz("UTC")
    _low, _clear, stretch = await _seed_subtractive_habit(
        db_session, user_id, today - timedelta(days=3)
    )
    assert stretch.id is not None

    resp = await async_client.post(
        "/goal_completions/",
        # Logging at the stretch tier stores `target=2` units, below
        # clear=5 -> today counts as a successful abstention day.
        json={"goal_id": stretch.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    # 4 days = today + the three prior abstention days since start_date.
    expected_streak = 4
    assert resp.json()["streak"] == expected_streak


@pytest.mark.asyncio
async def test_subtractive_check_in_falls_back_to_additive_for_additive_habit(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Additive habits do not pick up the subtractive walk by accident.

    Inverse of :func:`test_subtractive_check_in_uses_clear_tier_threshold`:
    same scenario (habit started 3 days ago, zero prior logs, one log
    today) on a vanilla additive habit must yield streak=1, proving the
    polarity branch in ``_streak_contexts_for_habit`` actually
    distinguishes additive from subtractive.
    """
    headers, user_id = await _signup(async_client, "additive_baseline")
    goal = await _seed_goal(db_session, user_id)
    assert goal.id is not None

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["streak"] == 1


@pytest.mark.asyncio
async def test_mixed_polarity_check_in_matches_habit_list_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Any non-additive tier makes both check-in and list use the subtractive walk."""
    headers, user_id = await _signup(async_client, "mixed_polarity")
    today = today_in_tz("UTC")
    habit = Habit(
        name="No doomscrolling",
        icon="📵",
        start_date=today - timedelta(days=2),
        energy_cost=2,
        energy_return=5,
        user_id=user_id,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    goals = [
        Goal(
            habit_id=habit.id,
            title="Low",
            tier="low",
            target=2.0,
            target_unit="minutes",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=True,
        ),
        Goal(
            habit_id=habit.id,
            title="Clear",
            tier="clear",
            target=10.0,
            target_unit="minutes",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=False,
        ),
        Goal(
            habit_id=habit.id,
            title="Stretch",
            tier="stretch",
            target=0.0,
            target_unit="minutes",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=False,
        ),
    ]
    db_session.add_all(goals)
    await db_session.commit()
    await db_session.refresh(goals[0])
    assert goals[0].id is not None

    check_in = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goals[0].id, "did_complete": True},
        headers=headers,
    )
    assert check_in.status_code == HTTPStatus.OK

    listed = await async_client.get("/habits/", headers=headers)
    assert listed.status_code == HTTPStatus.OK
    [listed_habit] = listed.json()
    expected_streak = 3
    assert check_in.json()["streak"] == expected_streak
    assert listed_habit["streak"] == expected_streak


@pytest.mark.asyncio
async def test_subtractive_check_in_breaks_streak_on_transgression(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A pre-existing transgression day caps the abstention chain end-to-end."""
    headers, user_id = await _signup(async_client, "abstain_user_transgress")
    today = today_in_tz("UTC")
    _low, clear, _stretch = await _seed_subtractive_habit(
        db_session, user_id, today - timedelta(days=10)
    )
    assert clear.id is not None

    # Two days ago the user blew past the clear=5 limit; the chain should
    # only count today + yesterday.
    db_session.add(
        GoalCompletion(
            goal_id=clear.id,
            user_id=user_id,
            completed_units=20.0,
            timestamp=datetime.now(UTC) - timedelta(days=2),
            local_day=today - timedelta(days=2),
        )
    )
    await db_session.commit()

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    expected_streak = 2
    assert resp.json()["streak"] == expected_streak


@pytest.mark.asyncio
async def test_subtractive_check_in_idempotent_path_preserves_subtractive_streak(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Replays of the same-day log keep the subtractive abstention count.

    Covers the ``_idempotent_already_logged_response`` branch — without
    threading ``SubtractiveContext`` through both the happy-path and
    idempotent-replay paths, a retry would fall back to additive logic
    and return a smaller streak than the first call.
    """
    headers, user_id = await _signup(async_client, "abstain_idempotent")
    today = today_in_tz("UTC")
    _low, clear, _stretch = await _seed_subtractive_habit(
        db_session, user_id, today - timedelta(days=4)
    )
    assert clear.id is not None

    first = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "did_complete": True},
        headers=headers,
    )
    assert first.status_code == HTTPStatus.OK
    expected_streak = 5  # today + 4 days back since start_date.
    assert first.json()["streak"] == expected_streak

    # Same-day retry hits the already-logged-today branch; the streak
    # must agree with the original response, not the additive fallback.
    second = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "did_complete": True},
        headers=headers,
    )
    assert second.status_code == HTTPStatus.OK
    assert second.json()["reason_code"] == "already_logged_today"
    assert second.json()["streak"] == expected_streak


@pytest.mark.asyncio
async def test_subtractive_check_in_fails_loudly_on_duplicate_clear_tier(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A habit with two ``clear``-tier goals returns a stable 500.

    There is no DB-level ``UniqueConstraint`` on ``(habit_id, tier)``
    (PR #379 review).  If a migration artifact or a future multi-group
    schema change ever puts two ``clear`` goals under one habit,
    ``_streak_contexts_for_habit`` MUST refuse to silently pick one
    -- which is exactly what the original ``scalar()`` did.  The router
    catches ``MultipleResultsFound`` and re-raises a 500 with detail
    ``duplicate_clear_tier_goals`` so clients see a predictable code
    instead of an opaque server error.
    """
    headers, user_id = await _signup(async_client, "abstain_dup_clear")
    today = today_in_tz("UTC")
    _low, clear, _stretch = await _seed_subtractive_habit(
        db_session, user_id, today - timedelta(days=3)
    )
    assert clear.id is not None

    # Inject a second ``clear``-tier goal on the same habit.  Schema
    # allows this today; the new guard is what catches it.
    db_session.add(
        Goal(
            habit_id=clear.habit_id,
            title="Duplicate clear sugar",
            tier="clear",
            target=999.0,  # absurd target so a silent pick would skew streak hugely
            target_unit="g",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=False,
        )
    )
    await db_session.commit()

    resp = await async_client.post(
        "/goal_completions/",
        json={"goal_id": clear.id, "did_complete": True},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.INTERNAL_SERVER_ERROR
    assert resp.json()["detail"] == "duplicate_clear_tier_goals"


# ── Local-day bucketing: distinct local days sharing a UTC calendar date ──


async def _seed_karachi_swallowed_completion(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    email: str,
) -> tuple[dict[str, str], int, date]:
    """Signup a Karachi user and seed a completion for today; return (headers, goal_id, today).

    Row A sits at 00:30 local time, so its UTC instant falls on the prior UTC
    calendar day -- reproducing the collision the old UTC-day unique index hits
    when a backfill for the prior local day is submitted next.
    """
    signup_resp = await concurrent_async_client.post(
        "/auth/signup",
        json={
            "email": email,
            "password": "securepassword123",  # pragma: allowlist secret
            "timezone": "Asia/Karachi",
        },
    )
    headers = {"Authorization": f"Bearer {signup_resp.json()['token']}"}
    user_id = signup_resp.json()["user_id"]
    today = today_in_tz("Asia/Karachi")

    async with concurrent_session_factory() as session:
        habit = Habit(
            name="Karachi habit",
            icon="🕌",
            start_date=date(2025, 1, 1),
            energy_cost=1,
            energy_return=1,
            user_id=user_id,
        )
        session.add(habit)
        await session.commit()
        await session.refresh(habit)
        goal = Goal(
            habit_id=habit.id,
            title="Daily sit",
            tier="clear",
            target=10.0,
            target_unit="minutes",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=True,
        )
        session.add(goal)
        await session.commit()
        await session.refresh(goal)
        goal_id = goal.id

        row_a_timestamp = datetime(
            today.year, today.month, today.day, 0, 30, tzinfo=ZoneInfo("Asia/Karachi")
        ).astimezone(UTC)
        session.add(
            GoalCompletion(
                goal_id=goal_id,
                user_id=user_id,
                completed_units=goal.target,
                timestamp=row_a_timestamp,
                local_day=today,
            )
        )
        await session.commit()

    assert goal_id is not None
    return headers, goal_id, today


@pytest.mark.asyncio
@pytest.mark.usefixtures("disable_rate_limit")
async def test_karachi_backfill_on_distinct_local_day_is_not_swallowed(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Two Karachi completions on distinct local days sharing a UTC date both persist."""
    headers, goal_id, today = await _seed_karachi_swallowed_completion(
        concurrent_async_client, concurrent_session_factory, "karachigoal@example.com"
    )
    backfill_day = today - timedelta(days=1)

    resp = await concurrent_async_client.post(
        "/goal_completions/",
        json={"goal_id": goal_id, "completed_on": backfill_day.isoformat()},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["reason_code"] == "streak_incremented"

    async with concurrent_session_factory() as session:
        result = await session.execute(
            select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
        )
        rows = list(result.scalars().all())
    assert len(rows) == 2


@pytest.mark.asyncio
@pytest.mark.usefixtures("disable_rate_limit")
async def test_karachi_repeat_backfill_on_same_local_day_stays_idempotent(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Re-submitting the same Karachi backfill day still short-circuits as already_logged_today."""
    headers, goal_id, today = await _seed_karachi_swallowed_completion(
        concurrent_async_client, concurrent_session_factory, "karachirepeat@example.com"
    )
    backfill_day = today - timedelta(days=1)
    payload = {"goal_id": goal_id, "completed_on": backfill_day.isoformat()}

    first = await concurrent_async_client.post("/goal_completions/", json=payload, headers=headers)
    assert first.status_code == HTTPStatus.OK

    second = await concurrent_async_client.post("/goal_completions/", json=payload, headers=headers)
    assert second.status_code == HTTPStatus.OK
    assert second.json()["reason_code"] == "already_logged_today"

    async with concurrent_session_factory() as session:
        result = await session.execute(
            select(GoalCompletion).where(GoalCompletion.goal_id == goal_id)
        )
        rows = list(result.scalars().all())
    assert len(rows) == 2


@pytest.mark.asyncio
async def test_local_day_column_matches_target_day_for_backfill_and_same_day(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The persisted local_day column equals the intended user-local day, not the UTC day."""
    headers, user_id = await _signup(async_client, "localday_user")
    goal = await _seed_goal(db_session, user_id)
    yesterday = today_in_tz("UTC") - timedelta(days=1)

    backfill = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "completed_on": yesterday.isoformat()},
        headers=headers,
    )
    assert backfill.status_code == HTTPStatus.OK

    today_log = await async_client.post(
        "/goal_completions/",
        json={"goal_id": goal.id, "did_complete": True},
        headers=headers,
    )
    assert today_log.status_code == HTTPStatus.OK

    result = await db_session.execute(
        select(GoalCompletion)
        .where(GoalCompletion.goal_id == goal.id)
        .order_by(col(GoalCompletion.timestamp))
    )
    rows = list(result.scalars().all())
    assert len(rows) == 2
    assert rows[0].local_day == yesterday
    assert rows[1].local_day == today_in_tz("UTC")
