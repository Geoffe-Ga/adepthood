"""A practice accepted from a journal card marks off its linked habit (#4161)."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from models.completion_suggestion import (
    CompletionSuggestion,
    SuggestionStatus,
)
from tests.helpers.practice_cards import (
    SIT_MINUTES,
    accept,
    logged_units,
    saved_sessions,
    seed_habit_card,
    seed_linked,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(("unit", "expected"), [("sessions", 1.0), ("minutes", SIT_MINUTES)])
async def test_a_practice_card_logs_its_habit_once(
    async_client: AsyncClient, db_session: AsyncSession, unit: str, expected: float
) -> None:
    linked = await seed_linked(async_client, db_session, unit)

    await accept(async_client, linked, linked.card_id)
    await accept(async_client, linked, linked.card_id)

    assert await logged_units(db_session) == expected
    assert await saved_sessions(db_session) == 1


@pytest.mark.asyncio
async def test_an_accept_cut_short_after_the_habit_log_finishes_without_a_second_log(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The habit log commits first; a retry of the same card must not repeat it."""
    linked = await seed_linked(async_client, db_session)
    await accept(async_client, linked, linked.card_id)
    card = await db_session.get(CompletionSuggestion, linked.card_id)
    assert card is not None
    await db_session.refresh(card)
    card.status = SuggestionStatus.PENDING
    card.accepted_at = None
    await db_session.commit()

    await accept(async_client, linked, linked.card_id)

    assert await logged_units(db_session) == 1.0
    assert await saved_sessions(db_session) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("practice_first", [True, False])
async def test_one_entry_marks_the_habit_once_when_it_offers_both_cards(
    async_client: AsyncClient, db_session: AsyncSession, *, practice_first: bool
) -> None:
    linked = await seed_linked(async_client, db_session)
    habit_card = await seed_habit_card(db_session, linked)
    order = [linked.card_id, habit_card] if practice_first else [habit_card, linked.card_id]

    for card_id in order:
        await accept(async_client, linked, card_id)

    assert await logged_units(db_session) == 1.0
    assert await saved_sessions(db_session) == 1


@pytest.mark.asyncio
async def test_a_link_made_after_the_practice_card_leaves_the_habit_card_its_log(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    linked = await seed_linked(async_client, db_session)
    linked.user_practice.habit_id = None
    await db_session.commit()
    await accept(async_client, linked, linked.card_id)
    linked.user_practice.habit_id = linked.habit.id
    await db_session.commit()

    await accept(async_client, linked, await seed_habit_card(db_session, linked))

    assert await logged_units(db_session) == 1.0


@pytest.mark.asyncio
@pytest.mark.parametrize("gone", ["archived", "unmeasured"])
async def test_a_habit_that_cannot_take_the_log_leaves_the_practice_counted(
    async_client: AsyncClient, db_session: AsyncSession, gone: str
) -> None:
    linked = await seed_linked(
        async_client, db_session, "ounces" if gone == "unmeasured" else "minutes"
    )
    if gone == "archived":
        linked.habit.archived_at = datetime.now(UTC)
        await db_session.commit()

    await accept(async_client, linked, linked.card_id)

    assert await logged_units(db_session) == 0
    assert await saved_sessions(db_session) == 1
