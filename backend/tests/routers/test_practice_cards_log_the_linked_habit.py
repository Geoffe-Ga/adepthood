"""A practice accepted from a journal card marks off its linked habit (#4161)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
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

_BODY = "I sat this morning."
_SIT_MINUTES = 10


@dataclass
class _Linked:
    """One entry with a pending practice card, and the habit that practice names."""

    headers: dict[str, str]
    user_id: int
    entry_id: int
    habit: Habit
    goal_id: int
    user_practice: UserPractice
    card_id: int


async def _card(
    session: AsyncSession, entry_id: int, user_id: int, **target: int | CompletionTargetType
) -> int:
    """Seed one pending card anchored on the whole entry."""
    card = CompletionSuggestion(
        journal_entry_id=entry_id,
        user_id=user_id,
        label="sat",
        anchor_start=0,
        anchor_end=len(_BODY),
        anchor_text=_BODY,
        status=SuggestionStatus.PENDING,
        **target,
    )
    session.add(card)
    await session.commit()
    assert card.id is not None
    return card.id


async def _linked(client: AsyncClient, session: AsyncSession, unit: str = "sessions") -> _Linked:
    """Sign up, write an entry, and seed a practice linked to a ``unit`` habit."""
    signup = await client.post(
        "/auth/signup",
        json={
            "email": "card@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    headers = {"Authorization": f"Bearer {signup.json()['token']}"}
    entry = await client.post("/journal/", json={"message": _BODY}, headers=headers)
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
        default_duration_minutes=float(_SIT_MINUTES),
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": _SIT_MINUTES},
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
    card_id = await _card(
        session,
        entry_id,
        user.id,
        target_type=CompletionTargetType.PRACTICE,
        user_practice_id=user_practice.id,
    )
    return _Linked(headers, user.id, entry_id, habit, goal.id, user_practice, card_id)


async def _habit_card(session: AsyncSession, linked: _Linked) -> int:
    """Seed the same entry's own card for the linked habit."""
    return await _card(
        session,
        linked.entry_id,
        linked.user_id,
        target_type=CompletionTargetType.HABIT,
        goal_id=linked.goal_id,
    )


async def _accept(client: AsyncClient, linked: _Linked, card_id: int) -> None:
    response = await client.post(f"/journal/suggestions/{card_id}/accept", headers=linked.headers)
    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json()["suggestion"]["status"] == "accepted"


async def _units(session: AsyncSession) -> float:
    """Everything logged to any habit, summed."""
    rows = await session.execute(select(col(GoalCompletion.completed_units)))
    return sum(units or 0.0 for units in rows.scalars().all())


async def _sessions(session: AsyncSession) -> int:
    return len((await session.execute(select(PracticeSession.id))).scalars().all())


@pytest.mark.asyncio
@pytest.mark.parametrize(("unit", "expected"), [("sessions", 1.0), ("minutes", _SIT_MINUTES)])
async def test_a_practice_card_logs_its_habit_once(
    async_client: AsyncClient, db_session: AsyncSession, unit: str, expected: float
) -> None:
    linked = await _linked(async_client, db_session, unit)

    await _accept(async_client, linked, linked.card_id)
    await _accept(async_client, linked, linked.card_id)

    assert await _units(db_session) == expected
    assert await _sessions(db_session) == 1


@pytest.mark.asyncio
async def test_an_accept_cut_short_after_the_habit_log_finishes_without_a_second_log(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The habit log commits first; a retry of the same card must not repeat it."""
    linked = await _linked(async_client, db_session)
    await _accept(async_client, linked, linked.card_id)
    card = await db_session.get(CompletionSuggestion, linked.card_id)
    assert card is not None
    await db_session.refresh(card)
    card.status = SuggestionStatus.PENDING
    card.accepted_at = None
    await db_session.commit()

    await _accept(async_client, linked, linked.card_id)

    assert await _units(db_session) == 1.0
    assert await _sessions(db_session) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("practice_first", [True, False])
async def test_one_entry_marks_the_habit_once_when_it_offers_both_cards(
    async_client: AsyncClient, db_session: AsyncSession, *, practice_first: bool
) -> None:
    linked = await _linked(async_client, db_session)
    habit_card = await _habit_card(db_session, linked)
    order = [linked.card_id, habit_card] if practice_first else [habit_card, linked.card_id]

    for card_id in order:
        await _accept(async_client, linked, card_id)

    assert await _units(db_session) == 1.0
    assert await _sessions(db_session) == 1


@pytest.mark.asyncio
async def test_a_link_made_after_the_practice_card_leaves_the_habit_card_its_log(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    linked = await _linked(async_client, db_session)
    linked.user_practice.habit_id = None
    await db_session.commit()
    await _accept(async_client, linked, linked.card_id)
    linked.user_practice.habit_id = linked.habit.id
    await db_session.commit()

    await _accept(async_client, linked, await _habit_card(db_session, linked))

    assert await _units(db_session) == 1.0


@pytest.mark.asyncio
@pytest.mark.parametrize("gone", ["archived", "unmeasured"])
async def test_a_habit_that_cannot_take_the_log_leaves_the_practice_counted(
    async_client: AsyncClient, db_session: AsyncSession, gone: str
) -> None:
    linked = await _linked(
        async_client, db_session, "ounces" if gone == "unmeasured" else "minutes"
    )
    if gone == "archived":
        linked.habit.archived_at = datetime.now(UTC)
        await db_session.commit()

    await _accept(async_client, linked, linked.card_id)

    assert await _units(db_session) == 0
    assert await _sessions(db_session) == 1
