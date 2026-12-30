"""Gather a user's tracked habits as detection candidates.

Turns the caller's current habits into the ``DetectionCandidate`` list that
:func:`domain.detection.detect_completions` consumes, so the check-off endpoint
(#817) stays thin. Covers habits and, with ``include_practices``, the user's
active practices too (#821) — sharing one candidate budget.
"""

from __future__ import annotations

import logging

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.detection import DetectionCandidate
from domain.practice_resolution import effective_name
from load_options import HABIT_WITH_GOALS
from models.goal import Goal, GoalTier
from models.habit import Habit
from models.practice import Practice
from models.user_practice import UserPractice

logger = logging.getLogger(__name__)

# Upper bound on the candidate list handed to the LLM, to keep the prompt (and
# its cost) bounded for users with many habits + practices (shared budget). One
# short line each, so it is set well past a full set of tracked habits: a habit
# beyond it is never offered however plainly the writer names it (#4162).
MAX_CANDIDATES = 60

_HABIT_TARGET = "habit"
_PRACTICE_TARGET = "practice"


def representative_goal(habit: Habit) -> Goal | None:
    """Return the goal that stands for ``habit``: clear-tier, else first, else None.

    The single source of truth for "which goal represents this habit", used by
    :func:`gather_candidates` over each habit's eager-loaded goals so the accept
    path checks off exactly the goal detection matched, and by the log a linked
    practice's card makes (#4161).
    """
    # Clear-tier goals sort first, then the lowest id.
    return min(habit.goals, key=lambda g: (g.tier != GoalTier.CLEAR, g.id or 0), default=None)


def _habit_candidates(habits: list[Habit], *, start_index: int) -> list[DetectionCandidate]:
    """Dense, ordered habit candidates keyed by the representative goal.

    Goal-less habits are skipped; surviving habits get dense indices from
    ``start_index`` in the order given (the caller sorts by habit id).
    """
    candidates: list[DetectionCandidate] = []
    for habit in habits:
        goal = representative_goal(habit)
        if goal is None or goal.id is None:
            continue  # goal-less habits have nothing to check off
        candidates.append(
            DetectionCandidate(
                index=start_index + len(candidates),
                target_type=_HABIT_TARGET,
                target_id=goal.id,
                name=habit.name,
                # The representative goal's unit, shown to the model so a
                # stated amount can be checked against what this habit counts.
                target_unit=goal.target_unit,
            ),
        )
    return candidates


async def _practice_candidates(
    session: AsyncSession, user_id: int, *, start_index: int
) -> list[DetectionCandidate]:
    """The user's active practices as candidates, dense-indexed after the habits.

    A practice is active while ``end_date IS NULL``; its display name is the
    user's custom name or the catalog name (:func:`effective_name`). The target
    is the ``UserPractice`` row, so accept logs a journal-attested
    ``PracticeSession`` against it (#821).
    """
    result = await session.execute(
        select(UserPractice, Practice)
        .join(Practice, col(Practice.id) == UserPractice.practice_id)
        .where(UserPractice.user_id == user_id, col(UserPractice.end_date).is_(None))
        .order_by(col(UserPractice.id)),
    )
    candidates: list[DetectionCandidate] = []
    for user_practice, practice in result.all():
        if user_practice.id is None:
            continue
        candidates.append(
            DetectionCandidate(
                index=start_index + len(candidates),
                target_type=_PRACTICE_TARGET,
                target_id=user_practice.id,
                name=effective_name(practice, user_practice),
            ),
        )
    return candidates


async def _tracked_habits(session: AsyncSession, user_id: int) -> list[Habit]:
    """The user's unarchived habits with their goals: open ones first, then by id."""
    result = await session.execute(
        select(Habit)
        .where(Habit.user_id == user_id, col(Habit.archived_at).is_(None))
        .options(HABIT_WITH_GOALS)
        .order_by(col(Habit.id)),
    )
    # A stable sort keeps each half in habit-id order.
    return sorted(result.scalars().all(), key=lambda habit: not habit.revealed)


def _capped(candidates: list[DetectionCandidate], user_id: int) -> list[DetectionCandidate]:
    """Truncate to :data:`MAX_CANDIDATES`, warning when any are dropped."""
    if len(candidates) <= MAX_CANDIDATES:
        return candidates
    logger.warning(
        "completion_candidates_truncated",
        extra={"user_id": user_id, "found": len(candidates), "cap": MAX_CANDIDATES},
    )
    return candidates[:MAX_CANDIDATES]


async def gather_candidates(
    session: AsyncSession,
    user_id: int,
    *,
    include_habits: bool = True,
    include_practices: bool = False,
) -> list[DetectionCandidate]:
    """Build the user's active habits into dense, capped detection candidates.

    Loads habits with their goals eager (no N+1), picks the representative goal
    per habit (clear-tier, else first), skips goal-less habits, stamps dense
    0-based indices, and truncates to :data:`MAX_CANDIDATES`. Open habits lead,
    in habit-id order; habits the program still holds locked come last, so they
    are the first to go when the budget is spent.

    With ``include_practices`` (default off), the user's active practices follow
    the open habits, sharing the same :data:`MAX_CANDIDATES` budget and
    the dense index, so accept can log a journal-attested
    PracticeSession against the resolved UserPractice (#821).

    Without ``include_habits`` no habit is read: a writer who turned Habits off
    is not asked about them, and their names go to no model (#3073).
    """
    habits = await _tracked_habits(session, user_id) if include_habits else []
    split = sum(habit.revealed for habit in habits)
    candidates = _habit_candidates(habits[:split], start_index=0)
    if include_practices:
        candidates += await _practice_candidates(session, user_id, start_index=len(candidates))
    candidates += _habit_candidates(habits[split:], start_index=len(candidates))
    return _capped(candidates, user_id)
