"""One entry holding a practice's card, and maybe its linked habit's card too (#4161)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from http import HTTPStatus
from typing import TYPE_CHECKING

from sqlmodel import col, select

from models.completion_suggestion import (
    CompletionSuggestion,
    CompletionTargetType,
    SuggestionStatus,
)
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.practice import Practice
from models.practice_session import PracticeSession
from models.user import User
from models.user_practice import UserPractice

if TYPE_CHECKING:
    from httpx import AsyncClient
    from sqlalchemy.ext.asyncio import AsyncSession

BODY = "I sat this morning."
SIT_MINUTES = 10


@dataclass
class LinkedCard:
    """One entry with a pending practice card, and the habit that practice names."""

    headers: dict[str, str]
    user_id: int
    entry_id: int
    habit: Habit
    goal_id: int
    user_practice: UserPractice
    card_id: int


async def seed_card(
    session: AsyncSession, entry_id: int, user_id: int, **target: int | CompletionTargetType
) -> int:
    """Seed one pending card anchored on the whole entry."""
    card = CompletionSuggestion(
        journal_entry_id=entry_id,
        user_id=user_id,
        label="sat",
        anchor_start=0,
        anchor_end=len(BODY),
        anchor_text=BODY,
        status=SuggestionStatus.PENDING,
        **target,
    )
    session.add(card)
    await session.commit()
    assert card.id is not None
    return card.id


async def seed_linked(
    client: AsyncClient, session: AsyncSession, unit: str = "sessions"
) -> LinkedCard:
    """Sign up, write an entry, and seed a practice linked to a ``unit`` habit."""
    signup = await client.post(
        "/auth/signup",
        json={
            "email": "card@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    headers = {"Authorization": f"Bearer {signup.json()['token']}"}
    entry = await client.post("/journal/", json={"message": BODY}, headers=headers)
    user = (await session.execute(select(User))).scalars().one()
    assert user.id is not None
    habit = Habit(
        name="Morning sit",
        icon="🧘",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user.id,
        revealed=True,
    )
    practice = Practice(
        stage_number=1,
        name="Sit",
        description="A sit.",
        instructions="Sit and breathe.",
        default_duration_minutes=float(SIT_MINUTES),
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": SIT_MINUTES},
    )
    session.add_all([habit, practice])
    await session.commit()
    goal = Goal(
        habit_id=habit.id,
        title="clear",
        tier="clear",
        target=1.0,
        target_unit=unit,
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    user_practice = UserPractice(
        user_id=user.id,
        practice_id=practice.id,
        stage_number=1,
        start_date=date(2025, 1, 1),
        habit_id=habit.id,
    )
    session.add_all([goal, user_practice])
    await session.commit()
    assert goal.id is not None
    assert user_practice.id is not None
    entry_id = int(entry.json()["id"])
    card_id = await seed_card(
        session,
        entry_id,
        user.id,
        target_type=CompletionTargetType.PRACTICE,
        user_practice_id=user_practice.id,
    )
    return LinkedCard(headers, user.id, entry_id, habit, goal.id, user_practice, card_id)


async def seed_habit_card(session: AsyncSession, linked: LinkedCard) -> int:
    """Seed the same entry's own card for the linked habit."""
    return await seed_card(
        session,
        linked.entry_id,
        linked.user_id,
        target_type=CompletionTargetType.HABIT,
        goal_id=linked.goal_id,
    )


async def accept(client: AsyncClient, linked: LinkedCard, card_id: int) -> None:
    response = await client.post(f"/journal/suggestions/{card_id}/accept", headers=linked.headers)
    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json()["suggestion"]["status"] == "accepted"


async def logged_units(session: AsyncSession) -> float:
    """Everything logged to any habit, summed."""
    rows = await session.execute(select(col(GoalCompletion.completed_units)))
    return sum(units or 0.0 for units in rows.scalars().all())


async def saved_sessions(session: AsyncSession) -> int:
    return len((await session.execute(select(PracticeSession.id))).scalars().all())
