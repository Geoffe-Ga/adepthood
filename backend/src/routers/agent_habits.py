"""The habit API Habit Goblin calls on a person's behalf (ADR 0015 D6, #4027).

A person who connects Habit Goblin's Adepthood address signs in to Adepthood,
and Habit Goblin then forwards their access token to these routes:

* ``GET /agents/habits/session`` -- what the token may do, so Habit Goblin can
  offer only the tools the person approved;
* ``GET /agents/habits/today`` -- the person's habit list for their own today;
* ``POST /agents/habits/{habit_id}/completions`` -- record a completion.

**Not the app's API.** These routes accept only a token this server signed for
the Habit Goblin address (:mod:`dependencies.agent_token`); the app's session
token is refused here, and a token from here is refused everywhere else. They
answer ``404`` until a deployment configures that address, and only for the
accounts on its pilot list, so nobody's behaviour changes until they are added.

**Every write names its operation.** ``Idempotency-Key`` is required on a
recording, so a tool call retried after a lost answer can never count twice.

**Logged by outcome.** Log lines carry the account id, the habit id and counts.
Never a habit's name, an amount, or any part of a token.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Annotated, Final

from fastapi import Depends, Header
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from bounds import RowIdPath
from database import get_session
from dependencies.agent_token import (
    agent_rate_limit_key,
    habit_goblin_caller,
    require_agent_scope,
)
from error_responses import build_router
from models.goal_completion_idempotency import GOAL_COMPLETION_IDEMPOTENCY_KEY_MAX_LENGTH
from rate_limit import limiter
from schemas.agent_habits import (
    AgentCompletionRequest,
    AgentCompletionResponse,
    AgentSessionResponse,
    AgentTodayResponse,
)
from services import agent_habits
from services.habit_goblin_tokens import AgentCaller
from services.oauth_authorization import HABIT_SCOPES

logger = logging.getLogger(__name__)

router = build_router(prefix="/agents/habits", tags=["agents"])

_READ_SCOPE, _WRITE_SCOPE = HABIT_SCOPES

#: Reads one account may make through an agent. A person asking about their day
#: makes a handful; this bounds a tool stuck in a loop.
READ_RATE_LIMIT: Final = "30/minute"

#: Recordings one account may make through an agent: a whole day's habits in one
#: breath fits, a runaway loop does not.
WRITE_RATE_LIMIT: Final = "20/minute"

_TODAY_EVENT: Final = "agent_habits_today_read"
_RECORDED_EVENT: Final = "agent_habit_completion_recorded"


@router.get("/session", response_model=AgentSessionResponse)
@limiter.limit(READ_RATE_LIMIT, key_func=agent_rate_limit_key)
async def read_session(
    request: Request,
    caller: Annotated[AgentCaller, Depends(habit_goblin_caller)],
) -> AgentSessionResponse:
    """Say what the presented token may do, in the server's own order."""
    del request
    return AgentSessionResponse(scopes=[s for s in HABIT_SCOPES if s in caller.scopes])


@router.get("/today", response_model=AgentTodayResponse)
@limiter.limit(READ_RATE_LIMIT, key_func=agent_rate_limit_key)
async def read_today(
    request: Request,
    caller: Annotated[AgentCaller, Depends(require_agent_scope(_READ_SCOPE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AgentTodayResponse:
    """Return the account's listed habits for its own today, with streaks."""
    del request
    today = await agent_habits.habits_today(session, caller.user_id)
    logger.info(_TODAY_EVENT, extra={"user_id": caller.user_id, "habit_count": len(today.habits)})
    return today


@dataclass(frozen=True)
class _Recording:
    """One recording as the request states it: which habit, what, and its operation key."""

    habit_id: int
    payload: AgentCompletionRequest
    idempotency_key: str


async def _recording(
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
) -> _Recording:
    """Gather the path, body and required ``Idempotency-Key`` of a recording."""
    return _Recording(habit_id, payload, idempotency_key)


@router.post("/{habit_id}/completions", response_model=AgentCompletionResponse)
@limiter.limit(WRITE_RATE_LIMIT, key_func=agent_rate_limit_key)
async def record_completion(
    request: Request,
    recording: Annotated[_Recording, Depends(_recording)],
    caller: Annotated[AgentCaller, Depends(require_agent_scope(_WRITE_SCOPE))],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AgentCompletionResponse:
    """Record a completion for one of the account's own listed habits."""
    del request
    recorded = await agent_habits.record_completion(
        session,
        caller.user_id,
        recording.habit_id,
        recording.payload,
        recording.idempotency_key,
    )
    logger.info(
        _RECORDED_EVENT,
        extra={
            "user_id": caller.user_id,
            "habit_id": recording.habit_id,
            "reason_code": recorded.reason_code,
        },
    )
    return recorded
