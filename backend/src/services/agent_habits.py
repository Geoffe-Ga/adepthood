"""A person's habits as Habit Goblin reads and writes them (ADR 0015 D6).

The policy half of the habit API: which habits an agent is shown, what each one
says, and how a completion is recorded. The router holds only HTTP, and the
caller's account was established by :mod:`dependencies.agent_token` before
anything here runs.

**The records are Adepthood's, and so are the rules.** A completion is recorded
through :func:`services.checkin.record_goal_completion`, the one path the app's
own check-in and the journal's suggestions use, so streaks, idempotency and the
day window are decided in one place. Streaks are computed from the same history
read ``GET /habits`` uses.

**An agent sees the list the person sees.** Let-go (archived) habits and locked
ones are left out, and a recording against either is refused as not found.
Reading through this API never unlocks a habit: the program's invitations are
offered in the app, where a person can decline them, and are not consumed by an
agent looking at a list.

**The server chooses the goal.** A habit has three tiers; which one a plain
"I did it" lands on is Adepthood's rule
(:func:`services.completion_candidates.representative_goal`), not the agent's.
"""

from __future__ import annotations

from datetime import date
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.ownership import resolve_owned_habit
from domain.dates import today_in_tz
from errors import not_found
from load_options import HABIT_WITH_GOALS
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.goal_log_event import GoalLogSource
from models.habit import Habit
from schemas.agent_habits import (
    AgentCompletionRequest,
    AgentCompletionResponse,
    AgentGoal,
    AgentHabit,
    AgentTodayResponse,
)
from services.checkin import CheckInCommand, CheckInContext, record_goal_completion
from services.completion_candidates import representative_goal
from services.streaks import (
    completions_by_habit,
    compute_habit_streak,
    period_cadence_for_goals,
    subtractive_context_for_goals,
)
from services.users import get_user_timezone

_HABIT = "habit"


def _ordered_goals(habit: Habit) -> list[Goal]:
    """A habit's goals in the order they were made: low, clear, stretch."""
    return sorted(habit.goals, key=lambda goal: goal.id or 0)


def _is_listed(habit: Habit) -> bool:
    """Whether the habit is on the person's list: unlocked and not let go."""
    return habit.revealed and habit.archived_at is None


def _agent_goal(goal: Goal) -> AgentGoal:
    return AgentGoal(
        goal_id=cast("int", goal.id),
        tier=goal.tier,
        target=goal.target,
        target_unit=goal.target_unit,
        frequency=goal.frequency,
        frequency_unit=goal.frequency_unit,
        is_additive=goal.is_additive,
    )


def _agent_habit(
    habit: Habit, history: list[GoalCompletion], user_timezone: str, today: date
) -> AgentHabit:
    """Project one habit, with the streak ``GET /habits`` would report for it."""
    goals = _ordered_goals(habit)
    streak = compute_habit_streak(
        history,
        user_timezone,
        subtractive_context_for_goals(goals, habit.start_date),
        period_cadence_for_goals(goals, habit.start_date),
    )
    return AgentHabit(
        habit_id=cast("int", habit.id),
        name=habit.name,
        stage=habit.stage,
        is_carryover=habit.is_carryover,
        streak=streak,
        day_units=sum(row.completed_units for row in history if row.local_day == today),
        goals=[_agent_goal(goal) for goal in goals],
    )


async def habits_today(session: AsyncSession, user_id: int) -> AgentTodayResponse:
    """The account's listed habits for its own today, in the app's order."""
    user_timezone = await get_user_timezone(session, user_id)
    today = today_in_tz(user_timezone)
    result = await session.execute(
        select(Habit)
        .where(
            Habit.user_id == user_id,
            col(Habit.archived_at).is_(None),
            col(Habit.revealed).is_(True),
        )
        .options(HABIT_WITH_GOALS)
        .order_by(col(Habit.sort_order).asc().nulls_first(), col(Habit.id).asc())
    )
    habits = list(result.scalars().all())
    history = await completions_by_habit(
        session, [habit.id for habit in habits if habit.id is not None], user_id
    )
    return AgentTodayResponse(
        timezone=user_timezone,
        local_date=today,
        habits=[
            _agent_habit(habit, history.get(habit.id or -1, []), user_timezone, today)
            for habit in habits
        ],
    )


async def _listed_habit_goals(session: AsyncSession, habit: Habit) -> list[Goal]:
    """The goals of a habit an agent may record against, oldest first."""
    result = await session.execute(
        select(Goal).where(col(Goal.habit_id) == habit.id).order_by(col(Goal.id).asc())
    )
    return list(result.scalars().all())


async def record_completion(
    session: AsyncSession,
    user_id: int,
    habit_id: int,
    payload: AgentCompletionRequest,
    idempotency_key: str,
) -> AgentCompletionResponse:
    """Record one completion for the caller's own listed habit.

    Ownership first (404 missing, 403 and an audit row for another account's),
    then the list rule, then the goal. The day is resolved once here and passed
    on, so the day reported is the day written even across midnight.
    """
    habit = await resolve_owned_habit(session, habit_id, user_id)
    if not _is_listed(habit):
        raise not_found(_HABIT)
    goal = representative_goal(await _listed_habit_goals(session, habit))
    if goal is None:
        raise not_found(_HABIT)
    # Read before recording: the write commits, and a committed row is expired.
    goal_id = cast("int", goal.id)
    user_timezone = await get_user_timezone(session, user_id)
    local_day = payload.completed_on or today_in_tz(user_timezone)
    result = await record_goal_completion(
        session,
        CheckInContext(goal=goal, habit=habit, user_id=user_id, user_timezone=user_timezone),
        CheckInCommand(
            source=GoalLogSource.MANUAL,
            did_complete=True,
            completed_on=local_day,
            completed_units=payload.completed_units,
            idempotency_key=idempotency_key,
        ),
    )
    return AgentCompletionResponse(
        habit_id=habit_id,
        goal_id=goal_id,
        local_day=local_day,
        streak=result.streak,
        day_units=result.day_units,
        reason_code=result.reason_code,
        milestones=result.milestones,
    )
