"""Two cards for one thing done, accepted at the same moment, log the habit once (#4167).

An entry can offer a practice's card and the card of the habit that practice is
linked to. Each accept asks whether the other already logged the habit. The
question and the log used to be apart, so two overlapping accepts could both
hear "no". Now the habit's lock is held from the one to the other.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest

from routers import journal as journal_router
from services import practice_habit_log
from tests.helpers.practice_cards import (
    accept,
    logged_units,
    saved_sessions,
    seed_habit_card,
    seed_linked,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from tests.integration.session_per_request import SessionPerRequest

    type Question = Callable[..., Awaitable[bool]]

pytestmark = pytest.mark.integration

#: How long each accept dwells after asking about the other card: long enough
#: for the other to ask as well, if nothing makes it wait.
_DWELL_SECONDS = 0.3


def _dwelling(question: Question) -> Question:
    """``question``, answered as usual and then held on to for a moment."""

    async def _ask(*args: object) -> bool:
        answer = await question(*args)
        await asyncio.sleep(_DWELL_SECONDS)
        return answer

    return _ask


@pytest.mark.asyncio
@pytest.mark.parametrize("unit", ["sessions", "minutes"])
async def test_both_cards_accepted_at_once_log_the_habit_once(
    pair: SessionPerRequest, monkeypatch: pytest.MonkeyPatch, unit: str
) -> None:
    for module, name in (
        (journal_router, "practice_card_marked_habit"),
        (practice_habit_log, "_entry_already_marked"),
    ):
        monkeypatch.setattr(module, name, _dwelling(getattr(module, name)))
    async with pair.factory() as session:
        linked = await seed_linked(pair.client, session, unit)
        habit_card = await seed_habit_card(session, linked)

    await asyncio.gather(
        accept(pair.client, linked, linked.card_id),
        accept(pair.client, linked, habit_card),
    )

    async with pair.factory() as session:
        once = await logged_units(session)
        assert await saved_sessions(session) == 1
    # Whichever card came first said how much; either way it counts one time.
    assert once in ({1.0} if unit == "sessions" else {1.0, 10.0})

    await accept(pair.client, linked, linked.card_id)
    await accept(pair.client, linked, habit_card)
    async with pair.factory() as session:
        assert await logged_units(session) == once
