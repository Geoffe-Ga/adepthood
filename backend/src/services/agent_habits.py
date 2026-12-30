"""A linked person's habits as Habit Goblin reads and writes them (ADR 0017).

The policy half of the habit API: which habits are shown, where each stands on a
day, and how a completion is recorded. The router holds only HTTP, and the
account was established by :mod:`dependencies.habit_goblin` before anything here
runs.

**The records are Adepthood's, and so are the rules.** A completion goes through
:func:`services.checkin.record_goal_completion`, the one path the app's check-in
and the journal's suggestions use, so streaks, retries and the day window are
decided in one place.

**Habit Goblin sees the list the person sees.** Let-go (archived) and locked
habits are left out, and a recording against either is refused as not found.
Reading through this API never unlocks a habit: the program's invitations are
offered in the app, where a person can decline them.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.ownership import log_ownership_denied
from domain.dates import to_user_date, today_in_tz
from domain.streaks import (
    PeriodCadence,
    is_scheduled_on,
    period_start,
    sum_units_by_user_day,
)
from errors import bad_request, not_found
from load_options import HABIT_WITH_GOALS
from models.goal import Goal
from models.habit import Habit
from schemas.agent_habits import (
    AgentCompletion,
    AgentCompletionRequest,
    AgentDay,
    AgentDays,
    AgentGoal,
    AgentHabit,
    AgentHabitDays,
    AgentToday,
    HabitDayStatus,
)
from schemas.checkin import CheckInResult
from services.checkin import (
    CheckInCommand,
    CheckInContext,
    current_check_in,
    lock_habit_for_completion_mutation,
    record_goal_completion,
)
from services.completion_candidates import representative_goal
from services.streaks import (
    completions_by_habit,
    compute_habit_streak,
    day_floor,
    period_cadence_for_goals,
    subtractive_context_for_goals,
)
from services.users import get_user_timezone

#: The longest stretch one read may cover: a year, leap day included.
MAX_DAYS_SPAN = 366

_HABIT = "habit"


@dataclass(frozen=True)
class Stretch:
    """The days to read, both included, for one habit or the whole list."""

    first: date
    last: date
    habit_id: int | None = None


@dataclass(frozen=True)
class Recording:
    """One completion as Habit Goblin states it, with the key that names the operation."""

    habit_id: int
    payload: AgentCompletionRequest
    idempotency_key: str


@dataclass(frozen=True)
class _Ledger:
    """One habit with everything ever logged for it, by local day."""

    habit: Habit
    goals: list[Goal]
    day_totals: dict[date, float]
    streak: int

    @property
    def is_limit(self) -> bool:
        """Whether success is staying under an amount, as the streak rules read it."""
        return any(not goal.is_additive for goal in self.goals)

    @property
    def cadence(self) -> PeriodCadence | None:
        """The week or month the habit is counted in, or ``None`` for a daily one."""
        return period_cadence_for_goals(self.goals, self.habit.start_date)

    def units_on(self, day: date) -> float:
        """What was logged that day, over every tier."""
        return self.day_totals.get(day, 0.0)

    def period_units(self, day: date) -> float:
        """What was logged in the week or month holding ``day``; the day itself if daily."""
        cadence = self.cadence
        if cadence is None:
            return self.units_on(day)
        unit = cadence.unit
        start = period_start(day, unit)
        return sum(u for on, u in self.day_totals.items() if period_start(on, unit) == start)

    def _period_met(self, day: date) -> bool:
        cadence = self.cadence
        return cadence is not None and self.period_units(day) >= cadence.period_target

    def _is_scheduled(self, day: date) -> bool:
        """Whether the person set this weekday for the habit, on either place they can."""
        weekday = day.strftime("%a")
        goal = representative_goal(self.habit)
        goal_days = goal.days_of_week if goal is not None else None
        return is_scheduled_on(self.habit.notification_days, weekday) and is_scheduled_on(
            goal_days, weekday
        )

    def _status_when_empty(self, day: date) -> HabitDayStatus:
        begun = self.habit.start_date <= day
        due = begun and self._is_scheduled(day) and not self._period_met(day)
        return "open" if due else "not_due"

    def status(self, day: date) -> HabitDayStatus:
        """Where the habit stands on ``day``. A met week makes each day logged in it count."""
        if self.is_limit:
            return "limit"
        units = self.units_on(day)
        if units <= 0:
            return self._status_when_empty(day)
        met = units >= day_floor(self.goals) or self._period_met(day)
        return "done" if met else "partly"


async def _listed_habits(session: AsyncSession, user_id: int) -> list[Habit]:
    """The account's unlocked, kept habits, in the app's order."""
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
    return list(result.scalars().all())


async def _ledgers(
    session: AsyncSession, user_id: int, user_timezone: str, habits: list[Habit]
) -> list[_Ledger]:
    """Pair each habit with its whole history, from one query."""
    history = await completions_by_habit(
        session, [cast("int", habit.id) for habit in habits], user_id
    )
    ledgers = []
    for habit in habits:
        rows = history[cast("int", habit.id)]
        goals = sorted(habit.goals, key=lambda goal: goal.id or 0)
        streak = compute_habit_streak(
            rows,
            user_timezone,
            subtractive_context_for_goals(goals, habit.start_date),
            period_cadence_for_goals(goals, habit.start_date),
            day_floor(goals),
        )
        ledgers.append(_Ledger(habit, goals, sum_units_by_user_day(rows), streak))
    return ledgers


def _agent_habit(ledger: _Ledger, day: date) -> AgentHabit:
    habit = ledger.habit
    return AgentHabit(
        habit_id=cast("int", habit.id),
        name=habit.name,
        stage=habit.stage,
        is_carryover=habit.is_carryover,
        start_date=habit.start_date,
        streak=ledger.streak,
        day_units=ledger.units_on(day),
        period_units=ledger.period_units(day),
        status=ledger.status(day),
        goals=[AgentGoal.model_validate(goal) for goal in ledger.goals],
    )


def _check_stretch(stretch: Stretch, today: date) -> None:
    """Refuse a stretch that is backwards, in the future, or longer than a year."""
    if max(stretch.first, stretch.last) > today:
        raise bad_request("date_in_future")
    if stretch.first > stretch.last:
        raise bad_request("dates_out_of_order")
    if (stretch.last - stretch.first).days >= MAX_DAYS_SPAN:
        raise bad_request("dates_too_far_apart")


async def habits_on(session: AsyncSession, user_id: int, on: date | None) -> AgentToday:
    """The account's list on ``on``, or on its own today."""
    user_timezone = await get_user_timezone(session, user_id)
    today = today_in_tz(user_timezone)
    day = on or today
    _check_stretch(Stretch(first=day, last=max(day, today)), today)
    habits = await _listed_habits(session, user_id)
    ledgers = await _ledgers(session, user_id, user_timezone, habits)
    return AgentToday(
        timezone=user_timezone,
        local_date=day,
        habits=[_agent_habit(ledger, day) for ledger in ledgers],
    )


def _logged_days(ledger: _Ledger, stretch: Stretch) -> AgentHabitDays:
    return AgentHabitDays(
        habit_id=cast("int", ledger.habit.id),
        name=ledger.habit.name,
        is_limit=ledger.is_limit,
        days=[
            AgentDay(local_day=day, units=units, done=ledger.status(day) == "done")
            for day, units in sorted(ledger.day_totals.items())
            if stretch.first <= day <= stretch.last and units > 0
        ],
    )


async def logged_days(session: AsyncSession, user_id: int, stretch: Stretch) -> AgentDays:
    """What was logged between two days, for the whole list or one habit on it."""
    user_timezone = await get_user_timezone(session, user_id)
    _check_stretch(stretch, today_in_tz(user_timezone))
    if stretch.habit_id is None:
        habits = await _listed_habits(session, user_id)
    else:
        habits = [await _listed_habit(session, user_id, stretch.habit_id)]
    ledgers = await _ledgers(session, user_id, user_timezone, habits)
    return AgentDays(
        timezone=user_timezone,
        first=stretch.first,
        last=stretch.last,
        habits=[_logged_days(ledger, stretch) for ledger in ledgers],
    )


def _is_listed(habit: Habit) -> bool:
    """Whether the app shows it: unlocked, and not let go."""
    return habit.revealed and habit.archived_at is None


async def _listed_habit(session: AsyncSession, user_id: int, habit_id: int) -> Habit:
    """One habit on the caller's list, or 404.

    Somebody else's habit is a 404 too, and is audited. The caller is another
    service, and which ids exist is not something it needs to learn.
    """
    result = await session.execute(
        select(Habit).where(Habit.id == habit_id).options(HABIT_WITH_GOALS)
    )
    habit = result.scalar_one_or_none()
    if habit is not None and habit.user_id != user_id:
        log_ownership_denied(_HABIT, habit_id, user_id)
        raise not_found(_HABIT)
    if habit is None or not _is_listed(habit):
        raise not_found(_HABIT)
    return habit


async def _standing(
    session: AsyncSession, user_id: int, habit_id: int, user_timezone: str
) -> _Ledger:
    """One listed habit and where it stands, read afresh."""
    session.expire_all()
    habit = await _listed_habit(session, user_id, habit_id)
    (ledger,) = await _ledgers(session, user_id, user_timezone, [habit])
    return ledger


async def _write(
    session: AsyncSession, context: CheckInContext, recording: Recording, *, before: _Ledger
) -> CheckInResult:
    """Record through the app's own path, unless the day already says so.

    An amount adds to the day, once for its key. No amount means "this day is
    done": what is missing from the goal is added, so a day with some logged, or one
    checked off and then undone, ends at the goal too, and a day that is done
    already is left as it is. That needs no key: said twice, it finds nothing
    missing. The caller holds the habit's lock, so nobody logs between the reading
    and the writing.
    """
    units = recording.payload.completed_units
    key: str | None = recording.idempotency_key
    day = to_user_date(context.user_timezone, recording.payload.occurred_at)
    if units is None:
        if before.is_limit:
            raise bad_request("amount_required")
        if before.status(day) == "done":
            return await current_check_in(session, context, on_day=day)
        units = max(context.goal.target, day_floor(before.goals)) - before.units_on(day)
        key = None
    command = CheckInCommand(completed_on=day, completed_units=units, idempotency_key=key)
    return await record_goal_completion(session, context, command)


async def record_completion(
    session: AsyncSession, user_id: int, recording: Recording
) -> AgentCompletion:
    """Record a completion for one habit on the caller's list, and say how it stands now."""
    user_timezone = await get_user_timezone(session, user_id)
    await _listed_habit(session, user_id, recording.habit_id)
    await lock_habit_for_completion_mutation(session, recording.habit_id)
    before = await _standing(session, user_id, recording.habit_id, user_timezone)
    goal = representative_goal(before.habit)
    if goal is None:
        raise not_found(_HABIT)
    context = CheckInContext(
        goal=goal, habit=before.habit, user_id=user_id, user_timezone=user_timezone
    )
    result = await _write(session, context, recording, before=before)
    after = await _standing(session, user_id, recording.habit_id, user_timezone)
    day = to_user_date(user_timezone, recording.payload.occurred_at)
    return AgentCompletion(
        habit_id=recording.habit_id,
        local_day=day,
        status=after.status(day),
        streak=after.streak,
        day_units=after.units_on(day),
        reason_code=result.reason_code,
    )
