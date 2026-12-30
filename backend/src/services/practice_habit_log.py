"""Log a journal-attested sitting to the habit its practice is linked to (#4161).

A practice the Practice tab times logs its linked habit from the client, which
measured the sitting. A practice accepted from a journal card has no client-side
sitting, so the accept logs the habit here, under a key derived from the
suggestion: one card is one log, however often the accept is replayed.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.habit_links import LINKED_HABIT_UNITS
from load_options import HABIT_WITH_GOALS
from models.completion_suggestion import CompletionSuggestion, SuggestionStatus
from models.goal import Goal
from models.goal_log_event import GoalLogSource
from models.habit import Habit
from models.user_practice import UserPractice
from services.checkin import (
    CheckInCommand,
    CheckInContext,
    lock_habit_for_completion_mutation,
    record_goal_completion,
)
from services.completion_candidates import representative_goal
from services.goal_completion_idempotency import operation_spent

_MINUTES = "minutes"
_ONE_SESSION = 1.0


@dataclass(frozen=True, slots=True)
class AttestedSitting:
    """One accepted practice card: whose practice, how long, and in which zone."""

    suggestion: CompletionSuggestion
    user_practice: UserPractice
    minutes: float
    user_tz: str


def _operation_key(suggestion_id: int | None) -> str:
    """The key one practice card's habit log is claimed under."""
    return f"accept-suggestion:practice-habit:{suggestion_id}"


async def _loggable(
    session: AsyncSession, habit_id: int, user_id: int
) -> tuple[Habit, Goal] | None:
    """The linked habit and the goal a sitting counts toward, or ``None``.

    ``None`` when the habit is gone or archived, or when its goals no longer
    count something a sitting measures.
    """
    result = await session.execute(
        select(Habit)
        .where(Habit.id == habit_id, Habit.user_id == user_id, col(Habit.archived_at).is_(None))
        .options(HABIT_WITH_GOALS)
    )
    habit = result.scalars().first()
    goal = None if habit is None else representative_goal(habit)
    if habit is None or goal is None or goal.target_unit not in LINKED_HABIT_UNITS:
        return None
    return habit, goal


async def _entry_already_marked(
    session: AsyncSession, suggestion: CompletionSuggestion, habit_id: int
) -> bool:
    """True when this entry's own card for ``habit_id`` was already accepted.

    Asked under the habit's lock: that card's status commits with its log, so
    once the lock is ours the answer can no longer change.
    """
    result = await session.execute(
        select(CompletionSuggestion.id)
        .join(Goal, col(Goal.id) == col(CompletionSuggestion.goal_id))
        .where(
            CompletionSuggestion.journal_entry_id == suggestion.journal_entry_id,
            CompletionSuggestion.status == SuggestionStatus.ACCEPTED,
            Goal.habit_id == habit_id,
        )
        .limit(1)
    )
    return result.scalars().first() is not None


async def log_attested_sitting(session: AsyncSession, sitting: AttestedSitting) -> None:
    """Log ``sitting`` once to its practice's linked habit, when it has one.

    A habit counted in sessions gains one; a habit counted in minutes gains the
    attested length. The same entry can offer both the practice and its habit,
    for one thing done: whichever card is accepted first logs the habit.
    Two accepted at the same moment take turns on the habit's lock, held from
    this question until the log commits (#4167).
    Commits its own write, so nothing of the caller's may be staged yet.
    """
    habit_id = sitting.user_practice.habit_id
    if habit_id is None:
        return
    await lock_habit_for_completion_mutation(session, habit_id)
    if await _entry_already_marked(session, sitting.suggestion, habit_id):
        return
    found = await _loggable(session, habit_id, sitting.user_practice.user_id)
    if found is None:
        return
    habit, goal = found
    await record_goal_completion(
        session,
        CheckInContext(
            goal=goal,
            habit=habit,
            user_id=sitting.user_practice.user_id,
            user_timezone=sitting.user_tz,
        ),
        CheckInCommand(
            source=GoalLogSource.PRACTICE_LINK,
            completed_units=sitting.minutes if goal.target_unit == _MINUTES else _ONE_SESSION,
            idempotency_key=_operation_key(sitting.suggestion.id),
        ),
    )


async def practice_card_marked_habit(
    session: AsyncSession, suggestion: CompletionSuggestion, habit_id: int
) -> bool:
    """True when a practice card on the same entry already logged ``habit_id``.

    Asked of the log's own receipt, not of the link: a practice linked only
    after its card was accepted never logged the habit. Nor of the card's status,
    which is written after its log. The caller holds the habit's lock, so a
    practice card being accepted right now has either left its receipt or not
    begun (#4167).
    """
    result = await session.execute(
        select(CompletionSuggestion.id)
        .join(UserPractice, col(UserPractice.id) == col(CompletionSuggestion.user_practice_id))
        .where(
            CompletionSuggestion.journal_entry_id == suggestion.journal_entry_id,
            UserPractice.habit_id == habit_id,
        )
    )
    for practice_card in result.scalars().all():
        if await operation_spent(session, suggestion.user_id, _operation_key(practice_card)):
            return True
    return False
