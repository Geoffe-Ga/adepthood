"""The habit API Habit Goblin calls for a linked person (ADR 0017).

* ``GET /agents/habits/access``: whether this person's habits may be used, and how;
* ``GET /agents/habits/today``: their list on one of their days;
* ``GET /agents/habits/days``: what they logged between two days;
* ``POST /agents/habits/{habit_id}/completions``: record a completion.

**Not the app's API.** These routes accept only the account service's one-minute
note (:mod:`dependencies.habit_goblin`); the app's session is refused here, and a
note is refused everywhere else. They answer ``404`` until a deployment is
configured for them, and nobody's habits are served until they turn it on.

**Logged by outcome.** Log lines carry the account id and counts. Never a habit's
name, an amount, a chosen day, or any part of a note.
"""

from __future__ import annotations

import logging
from datetime import date
from typing import Annotated, Final

from fastapi import Depends, Header, Query, Request
from sqlalchemy.ext.asyncio import AsyncSession

from bounds import RowIdPath, RowIdQuery
from database import get_session
from dependencies.habit_goblin import (
    HabitCaller,
    habit_caller,
    habit_caller_throttle_key,
    require_habit_scope,
)
from error_responses import build_router
from models.goal_completion_idempotency import GOAL_COMPLETION_IDEMPOTENCY_KEY_MAX_LENGTH
from rate_limit import limiter
from schemas.agent_habits import (
    AgentAccess,
    AgentCompletion,
    AgentCompletionRequest,
    AgentDays,
    AgentToday,
)
from services import agent_habits
from services.users import get_user_timezone
from services.workshop_assertions import HABIT_READ, HABIT_WRITE

logger = logging.getLogger(__name__)

router = build_router(prefix="/agents/habits", tags=["agents"])

#: Every tool call asks what it may do, and a card makes a few at once.
READ_RATE_LIMIT: Final = "120/minute"

#: A whole day's habits in one breath fits; a loop that has run away does not.
WRITE_RATE_LIMIT: Final = "30/minute"

_Reader = Annotated[HabitCaller, Depends(require_habit_scope(HABIT_READ))]
_Writer = Annotated[HabitCaller, Depends(require_habit_scope(HABIT_WRITE))]
_Session = Annotated[AsyncSession, Depends(get_session)]


@router.get("/access", response_model=AgentAccess)
@limiter.limit(READ_RATE_LIMIT, key_func=habit_caller_throttle_key)
async def read_access(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    caller: Annotated[HabitCaller, Depends(habit_caller)],
    session: _Session,
) -> AgentAccess:
    """Say what the note may do. Reaching this at all means the person allowed it."""
    return AgentAccess(
        timezone=await get_user_timezone(session, caller.user_id), scopes=sorted(caller.scopes)
    )


@router.get("/today", response_model=AgentToday)
@limiter.limit(READ_RATE_LIMIT, key_func=habit_caller_throttle_key)
async def read_today(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    caller: _Reader,
    session: _Session,
    on: date | None = None,
) -> AgentToday:
    """Return the person's list on their own today, or on a past day."""
    today = await agent_habits.habits_on(session, caller.user_id, on)
    logger.info(
        "agent_habits_read", extra={"user_id": caller.user_id, "habit_count": len(today.habits)}
    )
    return today


def _stretch(
    first: Annotated[date, Query(alias="from")],
    last: Annotated[date, Query(alias="to")],
    habit_id: RowIdQuery | None = None,
) -> agent_habits.Stretch:
    """Gather the days, and the one habit if only one was asked for."""
    return agent_habits.Stretch(first=first, last=last, habit_id=habit_id)


@router.get("/days", response_model=AgentDays)
@limiter.limit(READ_RATE_LIMIT, key_func=habit_caller_throttle_key)
async def read_days(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    stretch: Annotated[agent_habits.Stretch, Depends(_stretch)],
    caller: _Reader,
    session: _Session,
) -> AgentDays:
    """Return what was logged between two days, both included."""
    return await agent_habits.logged_days(session, caller.user_id, stretch)


def _recording(
    habit_id: RowIdPath,
    payload: AgentCompletionRequest,
    idempotency_key: Annotated[
        str,
        Header(
            alias="Idempotency-Key",
            min_length=1,
            max_length=GOAL_COMPLETION_IDEMPOTENCY_KEY_MAX_LENGTH,
        ),
    ],
) -> agent_habits.Recording:
    """Gather the path, body and required key of one recording."""
    return agent_habits.Recording(habit_id, payload, idempotency_key)


@router.post("/{habit_id}/completions", response_model=AgentCompletion)
@limiter.limit(WRITE_RATE_LIMIT, key_func=habit_caller_throttle_key)
async def record_completion(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    recording: Annotated[agent_habits.Recording, Depends(_recording)],
    caller: _Writer,
    session: _Session,
) -> AgentCompletion:
    """Record a completion on the day ``occurred_at`` falls on for this person."""
    recorded = await agent_habits.record_completion(session, caller.user_id, recording)
    logger.info(
        "agent_habit_recorded",
        extra={"user_id": caller.user_id, "reason_code": recorded.reason_code},
    )
    return recorded
