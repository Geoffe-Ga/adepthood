"""Period-counted streaks for weekly / monthly habit cadences (#2819).

A habit whose goals are ``per_week`` or ``per_month`` counts its streak in
consecutive met periods (ISO Monday weeks / calendar months), not days. The
shared parity fixture under ``tests/fixtures/streak_parity`` is evaluated here
through ``GET /habits``'s ``compute_habit_streak``, by
``test_habit_story_parity.py`` through the Habit Story's continuity, and by the
frontend's ``periodStreaks.test.ts``, so client and server cannot drift.
"""

from __future__ import annotations

import json
from datetime import UTC, date, datetime, time
from pathlib import Path
from typing import Any, cast
from zoneinfo import ZoneInfo

import pytest

import domain.dates as dates_module
from domain.streaks import (
    PeriodCadence,
    PeriodUnit,
    current_consecutive_streak,
    period_current_streak,
    period_longest_streak,
    period_start,
)
from models.goal import Goal
from models.goal_completion import GoalCompletion
from services.streaks import (
    compute_habit_streak,
    day_floor,
    period_cadence_for_goals,
    subtractive_context_for_goals,
)

_FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/streak_parity/cadence_streaks.json"
_CASES: list[dict[str, Any]] = json.loads(_FIXTURE.read_text(encoding="utf-8"))["cases"]


def _case(prefix: str) -> dict[str, Any]:
    """The one fixture case whose name starts with ``prefix``."""
    [match] = [c for c in _CASES if c["name"].startswith(prefix)]
    return match


_NOON = time(12)
_TIERS = ("low", "clear", "stretch")


def _freeze_today(monkeypatch: pytest.MonkeyPatch, today: date, tz: str) -> None:
    """Pin ``domain.dates.now_in_tz`` to local noon on ``today`` in ``tz``."""
    frozen = datetime.combine(today, _NOON, tzinfo=ZoneInfo(tz))
    monkeypatch.setattr(dates_module, "now_in_tz", lambda _user_or_tz=None: frozen)


def _goals(case: dict[str, Any]) -> list[Goal]:
    """Build the case's three-tier ladder sharing one cadence."""
    return [
        Goal(
            id=index,
            habit_id=1,
            title=tier,
            tier=tier,
            target=case["targets"][tier],
            target_unit="sessions",
            frequency=case["frequency"],
            frequency_unit=case["frequency_unit"],
            is_additive=case["is_additive"],
        )
        for index, tier in enumerate(_TIERS, start=1)
    ]


def _completions(case: dict[str, Any]) -> list[GoalCompletion]:
    """Build the case's completions, all logged against the clear tier."""
    return [
        GoalCompletion(
            goal_id=2,
            user_id=1,
            local_day=date.fromisoformat(day),
            completed_units=units,
            timestamp=datetime.combine(date.fromisoformat(day), _NOON, tzinfo=UTC),
        )
        for day, units in case["completions"]
    ]


@pytest.mark.parametrize("case", _CASES, ids=[c["name"] for c in _CASES])
def test_parity_fixture_through_the_list_streak_owner(
    case: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """``GET /habits`` reports the fixture's current streak."""
    tz = case["timezone"]
    _freeze_today(monkeypatch, date.fromisoformat(case["today"]), tz)
    goals = _goals(case)
    start = date.fromisoformat(case["start_date"])
    subtractive = subtractive_context_for_goals(goals, start)
    cadence = period_cadence_for_goals(goals, start)
    completions = _completions(case)

    streak = compute_habit_streak(completions, tz, subtractive, cadence, day_floor(goals))

    assert streak == case["expected"]["current"]


@pytest.mark.parametrize("unit", ["per_day", "per_session"])
def test_day_cadences_have_no_period_cadence(unit: str) -> None:
    """Daily and per-session habits stay on the day-based owner, bit for bit."""
    case = {**_case("weekly additive: two met"), "frequency_unit": unit}
    assert period_cadence_for_goals(_goals(case), date(2026, 1, 1)) is None


def test_no_goals_have_no_period_cadence() -> None:
    """A goal-less habit has no cadence to count in."""
    assert period_cadence_for_goals([], date(2026, 1, 1)) is None


def test_additive_period_target_is_the_low_grit_tier_target_times_frequency() -> None:
    """An additive period is kept by reaching the Low Grit floor, not the clear tier."""
    case = {
        **_case("weekly additive: two met"),
        "targets": {"low": 1, "clear": 2, "stretch": 3},
        "frequency": 3,
    }
    cadence = period_cadence_for_goals(_goals(case), date(2026, 1, 1))
    assert cadence == PeriodCadence(
        unit="per_week", period_target=3, start_date=date(2026, 1, 1), subtractive=False
    )


def test_additive_period_target_uses_the_low_tiers_own_frequency() -> None:
    """A ladder of 1x / 3x / 5x a week is kept by one session, not three."""
    goals = _goals(_case("weekly additive: two met"))
    for goal, frequency in zip(goals, (1, 3, 5), strict=True):
        goal.target = 1
        goal.frequency = frequency
    cadence = period_cadence_for_goals(goals, date(2026, 1, 1))
    assert cadence is not None
    assert cadence.period_target == 1


def test_additive_low_tier_on_another_cadence_falls_back_to_the_clear_tier() -> None:
    """A low tier counted per day cannot set a weekly floor; the clear tier does."""
    goals = _goals({**_case("weekly additive: two met"), "frequency": 3})
    low = next(g for g in goals if g.tier == "low")
    low.frequency_unit = "per_day"
    clear = next(g for g in goals if g.tier == "clear")
    cadence = period_cadence_for_goals(goals, date(2026, 1, 1))
    assert cadence is not None
    assert cadence.unit == "per_week"
    assert cadence.period_target == clear.target * clear.frequency


def test_subtractive_period_target_is_the_low_grit_limit() -> None:
    """A subtractive period is kept by staying within the Low Grit limit, not clear."""
    case = _case("weekly subtractive: abstention weeks count")
    cadence = period_cadence_for_goals(_goals(case), date(2026, 1, 1))
    assert cadence is not None
    assert cadence.period_target == case["targets"]["low"] * case["frequency"]


def test_duplicate_low_tiers_pick_the_most_forgiving_floor() -> None:
    """Two low rows never make the run depend on row order: the easier one wins."""
    additive = _goals(_case("weekly additive: a week that meets only Low Grit"))
    additive.append(additive[0].model_copy(update={"id": 9, "target": 0.5}))
    cadence = period_cadence_for_goals(additive, date(2026, 1, 1))
    assert cadence is not None
    assert cadence.period_target == 0.5

    subtractive = _goals(_case("weekly subtractive: abstention weeks count"))
    subtractive.append(subtractive[0].model_copy(update={"id": 9, "target": 6}))
    ctx = subtractive_context_for_goals(subtractive, date(2026, 1, 1))
    assert ctx is not None
    assert ctx.threshold == 6


@pytest.mark.parametrize("order", [1, -1], ids=["loaded first", "loaded last"])
def test_duplicate_daily_low_tiers_rank_by_the_raw_target(order: int) -> None:
    """A day is held to ``target``, so frequency must not pick the row (#3690).

    ``4 x 2`` beats ``6 x 1`` as a period amount, yet a day compares the raw
    target, where 6 is the more forgiving limit.
    """
    goals = _goals(_case("daily subtractive keeps"))
    low, rest = goals[0], goals[1:]
    looser = low.model_copy(update={"id": 8, "target": 6, "frequency": 1})
    stricter = low.model_copy(update={"id": 9, "target": 4, "frequency": 2})
    ctx = subtractive_context_for_goals([*[looser, stricter][::order], *rest], date(2026, 1, 1))
    assert ctx is not None
    assert ctx.threshold == 6


@pytest.mark.parametrize("order", [1, -1], ids=["loaded first", "loaded last"])
def test_duplicate_weekly_low_tiers_rank_by_target_times_frequency(order: int) -> None:
    """A week is held to ``target * frequency``, so that product picks the row (#3690)."""
    goals = _goals(_case("weekly subtractive: abstention weeks count"))
    low, rest = goals[0], goals[1:]
    stricter = low.model_copy(update={"id": 8, "target": 6, "frequency": 1})
    looser = low.model_copy(update={"id": 9, "target": 4, "frequency": 2})
    cadence = period_cadence_for_goals([*[stricter, looser][::order], *rest], date(2026, 1, 1))
    assert cadence is not None
    assert cadence.period_target == 8


def test_daily_subtractive_threshold_is_the_low_grit_limit() -> None:
    """A daily abstention run survives any day kept within the Low Grit limit."""
    case = _case("daily subtractive keeps")
    ctx = subtractive_context_for_goals(_goals(case), date(2026, 1, 1))
    assert ctx is not None
    assert ctx.threshold == case["targets"]["low"]


@pytest.mark.parametrize(
    ("kept_tiers", "expected_tier"),
    [(("clear", "stretch"), "clear"), (("stretch",), "stretch")],
)
def test_subtractive_threshold_falls_back_without_a_low_tier(
    kept_tiers: tuple[str, ...], expected_tier: str
) -> None:
    """Without a low tier the clear limit, then the first non-additive goal, decides."""
    case = _case("daily subtractive keeps")
    goals = [g for g in _goals(case) if g.tier in kept_tiers]
    ctx = subtractive_context_for_goals(goals, date(2026, 1, 1))
    assert ctx is not None
    assert ctx.threshold == case["targets"][expected_tier]


def test_period_cadence_falls_back_to_the_first_goal_without_a_clear_tier() -> None:
    """With no clear tier the first goal's cadence and target speak for the habit."""
    goals = [g for g in _goals(_case("monthly additive")) if g.tier != "clear"]
    cadence = period_cadence_for_goals(goals, date(2026, 1, 1))
    assert cadence is not None
    assert cadence.unit == "per_month"
    assert (
        cadence.period_target
        == _case("monthly additive")["targets"]["low"] * _case("monthly additive")["frequency"]
    )


def test_daily_owner_is_unchanged_for_daily_habits(monkeypatch: pytest.MonkeyPatch) -> None:
    """A daily habit's streak is exactly the day-based owner's answer."""
    case = _case("daily additive keeps")
    today = date.fromisoformat(case["today"])
    _freeze_today(monkeypatch, today, case["timezone"])
    days = sorted({date.fromisoformat(day) for day, _ in case["completions"]}, reverse=True)
    expected = current_consecutive_streak(days, today)

    assert compute_habit_streak(_completions(case), case["timezone"]) == expected
    assert expected == case["expected"]["current"]


@pytest.mark.parametrize(
    ("day", "unit", "start"),
    [
        (date(2026, 3, 8), "per_week", date(2026, 3, 2)),  # Sunday of a DST week
        (date(2026, 3, 9), "per_week", date(2026, 3, 9)),  # Monday starts a week
        (date(2026, 1, 1), "per_week", date(2025, 12, 29)),  # week spans new year
        (date(2026, 2, 28), "per_month", date(2026, 2, 1)),
        (date(2025, 12, 31), "per_month", date(2025, 12, 1)),
    ],
)
def test_period_start(day: date, unit: str, start: date) -> None:
    """Weeks start on ISO Monday; months on the 1st."""
    assert period_start(day, cast("PeriodUnit", unit)) == start


def _weekly(*, subtractive: bool = False, start: date = date(2026, 3, 2)) -> PeriodCadence:
    """A three-units-per-week cadence for the pure walk tests."""
    return PeriodCadence(
        unit="per_week", period_target=3, start_date=start, subtractive=subtractive
    )


def test_habit_not_started_has_no_period_streak() -> None:
    """A subtractive habit that begins after today has nothing to count."""
    cadence = _weekly(subtractive=True, start=date(2026, 4, 6))
    assert period_current_streak({}, date(2026, 3, 11), cadence) == 0
    assert period_longest_streak({}, date(2026, 3, 11), cadence) == 0


def test_additive_period_walk_reaches_back_before_start_date() -> None:
    """Additive history logged before ``start_date`` still counts, like the day streak."""
    totals = {date(2026, 2, 23): 3.0, date(2026, 3, 2): 3.0}
    cadence = _weekly(start=date(2026, 3, 4))
    assert period_current_streak(totals, date(2026, 3, 11), cadence) == 2
    assert period_longest_streak(totals, date(2026, 3, 11), cadence) == 2


def test_longest_resets_on_an_unmet_closed_period() -> None:
    """A gap week splits two runs; the longer one wins."""
    totals = {
        date(2026, 2, 2): 3.0,
        date(2026, 2, 9): 3.0,
        date(2026, 2, 16): 3.0,
        date(2026, 3, 2): 3.0,
    }
    cadence = _weekly(start=date(2026, 2, 2))
    assert period_longest_streak(totals, date(2026, 3, 11), cadence) == 3
    assert period_current_streak(totals, date(2026, 3, 11), cadence) == 1


def test_streak_before_and_after_folds_the_pending_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The third session of the open week turns it met and extends the streak."""
    case = _case("weekly additive: two met")
    _freeze_today(monkeypatch, date.fromisoformat(case["today"]), case["timezone"])
    cadence = period_cadence_for_goals(_goals(case), date.fromisoformat(case["start_date"]))
    assert cadence is not None
    completions = [*_completions(case)]
    completions.append(
        GoalCompletion(goal_id=2, user_id=1, local_day=date(2026, 3, 10), completed_units=1)
    )

    before = compute_habit_streak(completions, case["timezone"], cadence=cadence)
    completions.append(
        GoalCompletion(goal_id=2, user_id=1, local_day=date(2026, 3, 11), completed_units=1)
    )
    after = compute_habit_streak(completions, case["timezone"], cadence=cadence)

    assert (before, after) == (2, 3)
