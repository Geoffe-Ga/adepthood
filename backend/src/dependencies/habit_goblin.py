"""Admit a call Habit Goblin makes for a linked person (ADR 0017, #4184).

The caller presents a note the Workshop account service signed for one person,
a minute ago at most. These dependencies turn it into the Adepthood account that
person linked, once its owner has allowed Habit Goblin, or refuse:

* ``404`` where this deployment does not serve Habit Goblin;
* ``401 unauthorized`` for a missing or bad note. Which kind is for the log;
* ``403 not_linked`` or ``not_allowed``, which Habit Goblin answers by showing
  the person their own Habit Goblin list;
* ``403 insufficient_scope`` for a note that may only look;
* ``503`` when the account service's keys cannot be read.

Nothing the caller says chooses the account. Link and permission are read on
every call, so turning the switch off is felt by the next one.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated, Final

from fastapi import Depends, Header, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.exceptions import HTTPException
from starlette.requests import Request

from client_ip import client_throttle_key
from database import get_session
from errors import forbidden, not_found, service_unavailable
from rate_limit import user_throttle_key
from services.workshop_assertions import (
    HabitNote,
    NoteKeysUnavailableError,
    NoteRefusedError,
    habit_goblin_enabled,
    verify_habit_note,
)
from services.workshop_link import find_habit_access

__all__ = ["HabitCaller", "habit_caller", "habit_caller_throttle_key", "require_habit_scope"]

_BEARER_PREFIX: Final = "bearer "


@dataclass(frozen=True)
class HabitCaller:
    """The account a call is for, and what its note allows."""

    user_id: int
    scopes: frozenset[str]


def _unauthorized() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="unauthorized",
        headers={"WWW-Authenticate": "Bearer"},
    )


def _bearer(authorization: str | None) -> str:
    """Return the note of a ``Bearer`` header; anything else proves nothing."""
    if authorization is None or not authorization.lower().startswith(_BEARER_PREFIX):
        raise _unauthorized()
    return authorization[len(_BEARER_PREFIX) :].strip()


async def _note(authorization: Annotated[str | None, Header()] = None) -> HabitNote:
    """Verify the note before anything opens a database connection."""
    if not habit_goblin_enabled():
        raise not_found("agent_habits")
    try:
        return await verify_habit_note(_bearer(authorization))
    except NoteRefusedError:
        raise _unauthorized() from None
    except NoteKeysUnavailableError:
        raise service_unavailable("workshop_keys_unavailable") from None


async def habit_caller(
    request: Request,
    note: Annotated[HabitNote, Depends(_note)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> HabitCaller:
    """Resolve the linked account whose owner allowed Habit Goblin, or refuse."""
    access = await find_habit_access(session, note.clerk_user_id)
    if access is None:
        raise forbidden("not_linked")
    if not access.allowed:
        raise forbidden("not_allowed")
    caller = HabitCaller(user_id=access.user_id, scopes=note.scopes)
    request.state.habit_caller = caller
    return caller


def require_habit_scope(scope: str) -> Callable[[HabitCaller], Awaitable[HabitCaller]]:
    """Build the dependency that admits only a caller whose note carries ``scope``."""

    async def _scoped(caller: Annotated[HabitCaller, Depends(habit_caller)]) -> HabitCaller:
        if scope not in caller.scopes:
            raise forbidden("insufficient_scope")
        return caller

    return _scoped


def habit_caller_throttle_key(request: Request) -> str:
    """Budget by the account the call was admitted for.

    Everybody's calls arrive from Habit Goblin's one address, so a budget per
    address would have them throttle each other. A route's limit is counted
    after its dependencies ran, so an admitted caller is always there.
    """
    caller: HabitCaller | None = getattr(request.state, "habit_caller", None)
    return client_throttle_key(request) if caller is None else user_throttle_key(caller.user_id)
