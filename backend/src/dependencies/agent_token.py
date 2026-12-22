"""Admit a call from Habit Goblin carrying a person's access token (ADR 0015 D4).

The habit API under ``/agents/habits`` is not reached with the app's own
session token. Its caller is Habit Goblin, forwarding the access token a person
was issued when they connected it. These dependencies turn that header into the
account it speaks for, or refuse.

Three answers, and no more detail than that:

* ``404`` while the deployment has not configured the Habit Goblin address: the
  API does not exist here yet.
* ``401 unauthorized`` for a missing, malformed, foreign, expired, revoked or
  de-listed token. Which of those it was is said to the log alone.
* ``403 insufficient_scope`` for a token that is good but was not given the
  permission the route needs, which the person can fix on the consent page.

The rate-limit key is the token's verified subject, so the budget follows the
account. Every Habit Goblin user arrives from Habit Goblin's one address, and a
per-address budget would have them throttle each other.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Annotated, Final

from fastapi import Depends, Header, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.exceptions import HTTPException
from starlette.requests import Request

from client_ip import client_throttle_key
from database import get_session
from errors import forbidden, not_found, service_unavailable
from routers.auth import session_signing_secret
from services.habit_goblin_tokens import (
    AgentCaller,
    AgentTokenRefusal,
    TokenExpectations,
    read_agent_token,
    verified_claims,
)
from services.oauth_authorization import configured_issuer, habit_goblin_resource
from services.oauth_signing_keys import OAuthSigningKeyError

logger = logging.getLogger(__name__)

_BEARER_PREFIX: Final = "bearer "
_REFUSED_EVENT: Final = "agent_habits_token_refused"
_SIGNING_KEYS_INVALID_EVENT: Final = "oauth_signing_keys_invalid"
_AGENT_KEY_PREFIX: Final = "agent:"


def _bearer_token(authorization: str | None) -> str | None:
    """The token of a ``Bearer`` header, or ``None`` for any other header or none."""
    if authorization is None or not authorization.lower().startswith(_BEARER_PREFIX):
        return None
    return authorization[len(_BEARER_PREFIX) :].strip() or None


def _unauthorized(outcome: AgentTokenRefusal) -> HTTPException:
    """The one 401 every refused token gets; the outcome goes to the log only."""
    logger.info(_REFUSED_EVENT, extra={"outcome": outcome.value})
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="unauthorized",
        headers={"WWW-Authenticate": "Bearer"},
    )


def _expectations() -> TokenExpectations:
    """What a token must say here: 404 while the address is off, 503 with no issuer."""
    resource = habit_goblin_resource()
    if resource is None:
        raise not_found("agent_habits")
    issuer = configured_issuer()
    if issuer is None:
        raise service_unavailable("oauth_issuer_unconfigured")
    return TokenExpectations(
        issuer=issuer, resource=resource, subject_secret=session_signing_secret()
    )


async def _read_with_readable_keys(
    session: AsyncSession, token: str, expected: TokenExpectations
) -> AgentCaller | AgentTokenRefusal | None:
    """Read ``token``; ``None`` when this deployment's signing keys cannot be read.

    The key refusal is reduced to ``None`` here, not carried out: its
    traceback's frames hold the key material the parser was reading, and
    nothing that might log or report an exception should be handed one.
    """
    try:
        return await read_agent_token(session, token, expected)
    except OAuthSigningKeyError:
        return None


async def habit_goblin_caller(
    session: Annotated[AsyncSession, Depends(get_session)],
    authorization: Annotated[str | None, Header()] = None,
) -> AgentCaller:
    """Resolve the account a forwarded Habit Goblin token speaks for, or refuse."""
    expected = _expectations()
    token = _bearer_token(authorization)
    if token is None:
        raise _unauthorized(AgentTokenRefusal.MISSING)
    caller = await _read_with_readable_keys(session, token, expected)
    if caller is None:
        logger.error(_SIGNING_KEYS_INVALID_EVENT)
        raise service_unavailable("oauth_signing_unavailable")
    if isinstance(caller, AgentTokenRefusal):
        raise _unauthorized(caller)
    return caller


def require_agent_scope(scope: str) -> Callable[[AgentCaller], Awaitable[AgentCaller]]:
    """Build the dependency that admits only a caller whose token carries ``scope``."""

    async def _scoped_caller(
        caller: Annotated[AgentCaller, Depends(habit_goblin_caller)],
    ) -> AgentCaller:
        if scope not in caller.scopes:
            raise forbidden("insufficient_scope")
        return caller

    return _scoped_caller


def _subject_claim(token: str, *, issuer: str, resource: str) -> str | None:
    """The ``sub`` of a token this server signed for ``resource``, or ``None``."""
    try:
        claims = verified_claims(token, issuer=issuer, resource=resource)
    except OAuthSigningKeyError:
        return None
    if isinstance(claims, AgentTokenRefusal):
        return None
    subject = claims.get("sub")
    return subject if isinstance(subject, str) else None


def _verified_subject(request: Request) -> str | None:
    """The subject of a request's token, if this server signed it for the goblin address."""
    resource, issuer = habit_goblin_resource(), configured_issuer()
    token = _bearer_token(request.headers.get("authorization"))
    if resource is None or issuer is None or token is None:
        return None
    return _subject_claim(token, issuer=issuer, resource=resource)


def agent_rate_limit_key(request: Request) -> str:
    """Rate-limit key for the habit API: the token's verified subject, else the address.

    Verified, so a caller cannot mint itself fresh budgets by inventing
    subjects; local, so the limiter needs no database. A request with no usable
    token is keyed like any anonymous request and is refused by the route's
    own dependency.
    """
    subject = _verified_subject(request)
    return f"{_AGENT_KEY_PREFIX}{subject}" if subject else client_throttle_key(request)
