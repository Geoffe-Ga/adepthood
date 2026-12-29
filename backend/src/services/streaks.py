"""Streak and milestone services — DB-aware wrappers over pure domain logic.

Routers call these helpers instead of computing streaks inline so the same
logic can be reused from background jobs, admin tools, and tests without
needing HTTP fixtures.  Pure functions stay in :mod:`domain.streaks` so they
remain trivially unit-testable; this module only adds the DB-query layer that
composes them into a request-ready result.

Streak dates use each completion's persisted ``local_day`` (BUG-STREAK-002).
The write path derives that calendar identity in the user's timezone; reads
must not reinterpret the immutable UTC audit timestamp, especially after an
account-timezone change. The current timezone is still used to determine
which calendar date is today for recency and subtractive streak walks.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import date
from typing import cast

from sqlalchemy.exc import MultipleResultsFound
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import today_in_tz
from domain.streaks import (
    PERIOD_UNITS,
    PeriodCadence,
    PeriodUnit,
    SubtractiveContext,
    current_consecutive_streak,
    met_days,
    period_current_streak,
    subtractive_current_streak,
    sum_units_by_user_day,
)
from models.goal import Goal
from models.goal_completion import GoalCompletion
from schemas.milestone import Milestone

__all__ = [
    "PeriodCadence",
    "SubtractiveContext",
    "check_milestones",
    "completions_by_habit",
    "compute_habit_streak",
    "day_floor",
    "period_cadence_for_goals",
    "subtractive_context_for_goals",
]


def subtractive_context_for_goals(
    goals: Sequence[Goal], start_date: date
) -> SubtractiveContext | None:
    """Apply the one habit-level polarity rule used by reads and check-ins.

    A habit is subtractive when any tier is non-additive. Low Grit keeps the
    run alive, always: its target is the ceiling a day must stay within, so a
    low-energy day that kept to Low Grit never breaks the abstention streak.
    Without a low tier the clear tier, then the first non-additive goal, sets
    it. More than one clear tier is an invalid ladder and remains a loud error;
    duplicate low tiers resolve to the most forgiving one (see
    :func:`_low_grit_goal`), so neither choice depends on row order.
    """
    non_additive = _non_additive_goals(goals)
    if not non_additive:
        return None
    threshold_goal = _subtractive_threshold_goal(goals, non_additive)
    return SubtractiveContext(threshold=_day_amount(threshold_goal), start_date=start_date)


def _subtractive_threshold_goal(goals: Sequence[Goal], non_additive: Sequence[Goal]) -> Goal:
    """Low Grit, then the sole clear tier, then the first non-additive goal.

    The clear tier is resolved first even when a low tier wins, so an
    ambiguous ladder with two clear rows still raises.
    """
    clear = _single_clear_goal(goals)
    low = _low_grit_goal(_tier_goals(goals, "low"), _day_amount, subtractive=True)
    return low or clear or non_additive[0]


def day_floor(goals: Sequence[Goal]) -> float:
    """The amount at which an additive habit's day counts: Low Grit, always.

    Without a low tier the clear tier, then the first goal, sets it: the order
    :func:`_cadence_goal` uses.
    """
    low = _low_grit_goal(_tier_goals(goals, "low"), _day_amount, subtractive=False)
    goal = low or _cadence_goal(goals)
    return _day_amount(goal) if goal is not None else 0.0


def period_cadence_for_goals(goals: Sequence[Goal], start_date: date) -> PeriodCadence | None:
    """Return the period cadence a habit's streak is counted in, else ``None``.

    The cadence unit (``frequency_unit``) is shared by every tier, so the clear
    tier speaks for it; without one, the polarity rule's threshold goal
    (subtractive) or the first goal (additive) does. Daily and per-session
    cadences return ``None`` so their callers keep the day-based streak bit
    for bit.

    The period target is a goal's own ``target * frequency`` -- the same
    period target the frontend scores against -- and it is the Low Grit
    tier's, for either polarity: Low Grit keeps the run alive, always, so a
    week that reached the Low Grit floor (or stayed within its limit) is kept.
    A low tier only sets it when counted in the cadence's own period unit;
    otherwise the cadence goal's target applies.
    """
    goal = _cadence_goal(goals)
    if goal is None or goal.frequency_unit not in PERIOD_UNITS:
        return None
    subtractive = bool(_non_additive_goals(goals))
    target_goal = _period_target_goal(goals, goal, subtractive=subtractive)
    return PeriodCadence(
        unit=cast("PeriodUnit", goal.frequency_unit),
        period_target=_period_amount(target_goal),
        start_date=start_date,
        subtractive=subtractive,
    )


def _period_target_goal(goals: Sequence[Goal], cadence_goal: Goal, *, subtractive: bool) -> Goal:
    """The Low Grit goal counted in the cadence's own period unit, else ``cadence_goal``."""
    lows = [g for g in _tier_goals(goals, "low") if g.frequency_unit == cadence_goal.frequency_unit]
    return _low_grit_goal(lows, _period_amount, subtractive=subtractive) or cadence_goal


def _tier_goals(goals: Sequence[Goal], tier: str) -> list[Goal]:
    """Return the goals on ``tier``, in their given order."""
    return [goal for goal in goals if goal.tier == tier]


def _day_amount(goal: Goal) -> float:
    """The amount a day is held to: the goal's own target."""
    return goal.target


def _period_amount(goal: Goal) -> float:
    """The amount a week or month is held to: ``target * frequency``."""
    return goal.target * goal.frequency


def _low_grit_goal(
    lows: Sequence[Goal], amount: Callable[[Goal], float], *, subtractive: bool
) -> Goal | None:
    """Return the most forgiving of the habit's Low Grit goals, else ``None``.

    Low Grit is the bar that keeps a run alive, so when a ladder carries more
    than one low row the easiest one wins rather than whichever loaded first:
    the lowest floor for an additive habit, the highest limit for a subtractive
    one. ``amount`` is the very figure the caller's streak compares against
    (:func:`_day_amount` or :func:`_period_amount`), so the row that wins is
    the most forgiving by the number actually used (#3690). Mirrors the
    frontend ``lowGritGoal`` in ``HabitUtils.ts``; change both together.
    """
    if not lows:
        return None
    return max(lows, key=amount) if subtractive else min(lows, key=amount)


def _cadence_goal(goals: Sequence[Goal]) -> Goal | None:
    """Return the goal whose cadence speaks for the habit, else ``None``.

    Ladder ambiguity is the polarity helper's to refuse (it raises for a
    subtractive habit); an additive ladder tolerates extra clear rows. The
    clear -> first non-additive -> first goal order mirrors the frontend
    ``streakCadenceGoal`` in ``HabitUtils.ts``; change both together.
    """
    if not goals:
        return None
    non_additive = _non_additive_goals(goals)
    fallback = non_additive[0] if non_additive else goals[0]
    return next((g for g in goals if g.tier == "clear"), fallback)


def _non_additive_goals(goals: Sequence[Goal]) -> list[Goal]:
    """Return the goals that make a habit subtractive."""
    return [goal for goal in goals if not goal.is_additive]


def _single_clear_goal(goals: Sequence[Goal]) -> Goal | None:
    """Return the sole clear tier, rejecting an ambiguous goal ladder."""
    clear_goals = _tier_goals(goals, "clear")
    if len(clear_goals) > 1:
        raise MultipleResultsFound
    return clear_goals[0] if clear_goals else None


def compute_habit_streak(
    completions: Sequence[GoalCompletion],
    user_timezone: str = "UTC",
    subtractive: SubtractiveContext | None = None,
    cadence: PeriodCadence | None = None,
    floor: float = 0.0,
) -> int:
    """Compute a habit's current streak from its every-tier completions.

    The one owner behind ``GET /habits``, check-in responses and Habit Goblin.
    Each completion's persisted ``local_day`` supplies calendar membership;
    ``user_timezone`` defines only which calendar date is today.  This keeps
    database uniqueness, adjustment responses, and later habit reads aligned
    even when an audit timestamp reflects the user's former timezone.

    For **additive** habits (the default — ``subtractive=None``), a day
    counts when its total reaches ``floor``, the habit's :func:`day_floor`:
    Low Grit keeps the run alive, and less than Low Grit does not. Without a
    floor any logged amount counts, which is only right for a habit with no
    goals. The walk enforces the recency gate the frontend ``streakFromCompletions``
    helper uses (BUG-FE-HABIT-207): if the most recent completion is
    older than yesterday in the user's calendar, the streak is broken
    and the helper returns 0.

    For **subtractive** habits (e.g. "abstain from sugar") a day with
    *no* log is the best possible outcome, so the recency gate would
    invert the correct behavior.  Pass a :class:`SubtractiveContext`
    bundling the habit's Low Grit limit and its
    ``start_date`` to walk backwards counting abstention days instead.

    For a **weekly or monthly** cadence pass ``cadence`` (see
    :func:`period_cadence_for_goals`): the streak then counts consecutive met
    periods for either polarity, and ``subtractive`` is not consulted.
    """
    if cadence is not None:
        return period_current_streak(
            sum_units_by_user_day(completions), today_in_tz(user_timezone), cadence
        )
    day_totals = sum_units_by_user_day(completions)
    if subtractive is not None:
        return subtractive_current_streak(day_totals, user_timezone, subtractive)
    return current_consecutive_streak(met_days(day_totals, floor)[::-1], today_in_tz(user_timezone))


def check_milestones(
    new_streak: int,
    thresholds: list[int],
    old_streak: int = 0,
) -> list[Milestone]:
    """Return milestones *newly crossed* between ``old_streak`` and ``new_streak``.

    Only thresholds where ``old_streak < t <= new_streak`` are returned,
    preventing duplicate milestone toasts on retries (BUG-HABITS-008).
    """
    reached = [t for t in thresholds if old_streak < t <= new_streak]
    return [Milestone(threshold=t) for t in reached]


async def completions_by_habit(
    session: AsyncSession, habit_ids: list[int], user_id: int
) -> dict[int, list[GoalCompletion]]:
    """Full-history completions grouped by habit, for streak and day math only.

    One query for a whole list of habits (issue #294). Shared by ``GET /habits``
    and the habit API Habit Goblin uses, so both read one history.
    """
    if not habit_ids:
        return {}
    result = await session.execute(
        select(Goal.habit_id, GoalCompletion)
        .join(Goal, col(GoalCompletion.goal_id) == col(Goal.id))
        .where(col(Goal.habit_id).in_(habit_ids), GoalCompletion.user_id == user_id)
    )
    by_habit: dict[int, list[GoalCompletion]] = {habit_id: [] for habit_id in habit_ids}
    for habit_id, completion in result.all():
        by_habit[habit_id].append(completion)
    return by_habit
