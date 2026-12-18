"""Reading the access token Habit Goblin forwards to the habit API (ADR 0015 D4).

A person who connects Habit Goblin's Adepthood address signs in here, and this
server signs a ten-minute access token whose audience is that address
(:mod:`services.oauth_tokens`). Habit Goblin forwards it, unopened, on every
call it makes to the habit API. This module decides whether such a token still
speaks for an account, and for which one.

**Adepthood checks its own tokens.** Habit Goblin is not trusted to have
verified anything: the signature, issuer, audience and lifetime are checked
here against this server's own keys, every call.

**Then the standing checks, every call.** A valid signature says the token was
issued; it does not say the person still agrees. So the grant must still stand
for a token stamped when this one was (Settings' Revoke lands on the very next
call, not ten minutes later), the account must still be active, and it must
still be on the pilot list.

**The subject is opaque.** ``sub`` is an HMAC of the account id
(:func:`services.oauth_tokens.derived_subject`) and cannot be inverted, so the
account is found among those that approved this agent at this address, each
compared in constant time.

**Refusals are told apart only in the log.** Every refusal is the same 401 to
the caller. :class:`AgentTokenRefusal` is the closed vocabulary the log names
them by; neither the token nor its subject is ever logged.
"""

from __future__ import annotations

import enum
import hmac
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final

import jwt
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.agent_grant import AgentGrant
from services.habit_goblin_agents import account_in_pilot
from services.oauth_authorization import HABIT_SCOPES, account_may_authorize
from services.oauth_signing_keys import SIGNING_ALGORITHM, SigningKey, signing_keys
from services.oauth_tokens import ACCESS_JWT_TYPE, derived_subject, grant_covers_token

_REQUIRED_CLAIMS: Final = ("iss", "sub", "aud", "exp", "iat")
_HABIT_SCOPE_SET: Final = frozenset(HABIT_SCOPES)


class AgentTokenRefusal(enum.StrEnum):
    """Why a forwarded token was refused: what the log says, never the caller."""

    MISSING = "missing"
    MALFORMED = "malformed"
    UNVERIFIED = "unverified"
    UNKNOWN_SUBJECT = "unknown_subject"
    GRANT_WITHDRAWN = "grant_withdrawn"
    ACCOUNT_INACTIVE = "account_inactive"
    NOT_IN_PILOT = "not_in_pilot"


@dataclass(frozen=True)
class AgentCaller:
    """The account a verified token speaks for, and what it may do there."""

    user_id: int
    client_id: str
    scopes: frozenset[str]


@dataclass(frozen=True)
class TokenExpectations:
    """What a token must say to be this deployment's: who signed it, and for where."""

    issuer: str
    resource: str
    subject_secret: str


def _access_token_key_id(token: str) -> object | None:
    """The ``kid`` an access token's header names, or ``None`` for any other kind of string."""
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError:
        return None
    if header.get("typ") != ACCESS_JWT_TYPE or header.get("alg") != SIGNING_ALGORITHM:
        return None
    return header.get("kid")


def _signing_key_for(token: str) -> SigningKey | AgentTokenRefusal:
    """The configured key the token's header names, if the header is an access token's."""
    key_id = _access_token_key_id(token)
    if key_id is None:
        return AgentTokenRefusal.MALFORMED
    key = next((key for key in signing_keys() if key.kid == key_id), None)
    return key if key is not None else AgentTokenRefusal.UNVERIFIED


def verified_claims(
    token: str, *, issuer: str, resource: str
) -> Mapping[str, object] | AgentTokenRefusal:
    """Return the claims of a token this server signed for ``resource``, or why not.

    Local only: a signature and four comparisons, no database. ``aud`` must be
    the one string this server writes, so a token minted for a vault is refused
    here however valid its signature.
    """
    key = _signing_key_for(token)
    if isinstance(key, AgentTokenRefusal):
        return key
    try:
        claims: Mapping[str, object] = jwt.decode(
            token,
            key.private_key.public_key(),
            algorithms=[SIGNING_ALGORITHM],
            audience=resource,
            issuer=issuer,
            options={"require": list(_REQUIRED_CLAIMS)},
        )
    except jwt.PyJWTError:
        return AgentTokenRefusal.UNVERIFIED
    return claims if claims.get("aud") == resource else AgentTokenRefusal.UNVERIFIED


async def _grant_for_subject(
    session: AsyncSession, subject: str, client_id: str, expected: TokenExpectations
) -> AgentGrant | None:
    """The Habit Goblin grant whose account derives ``subject``, among this agent's."""
    result = await session.execute(
        select(AgentGrant)
        .where(
            col(AgentGrant.client_id) == client_id,
            col(AgentGrant.resource) == expected.resource,
        )
        .execution_options(populate_existing=True)
    )
    for grant in result.scalars().all():
        candidate = derived_subject(grant.user_id, expected.subject_secret)
        if hmac.compare_digest(candidate, subject):
            return grant
    return None


async def _standing_refusal(
    session: AsyncSession, grant: AgentGrant, issued_at: datetime
) -> AgentTokenRefusal | None:
    """The first standing check ``grant`` fails for a token stamped ``issued_at``, if any."""
    if not grant_covers_token(grant, issued_at):
        return AgentTokenRefusal.GRANT_WITHDRAWN
    if not await account_may_authorize(session, grant.user_id):
        return AgentTokenRefusal.ACCOUNT_INACTIVE
    if not account_in_pilot(grant.user_id):
        return AgentTokenRefusal.NOT_IN_PILOT
    return None


async def _standing_caller(
    session: AsyncSession, grant: AgentGrant, issued_at: datetime, scope: str
) -> AgentCaller | AgentTokenRefusal:
    """The caller ``grant`` admits for a token stamped ``issued_at``, or why it admits none."""
    refusal = await _standing_refusal(session, grant, issued_at)
    if refusal is not None:
        return refusal
    held = _HABIT_SCOPE_SET.intersection(scope.split(), grant.grants)
    return AgentCaller(user_id=grant.user_id, client_id=grant.client_id, scopes=frozenset(held))


def _string_claim(claims: Mapping[str, object], name: str) -> str:
    """A claim as text, or empty when it is absent or not text."""
    value = claims.get(name)
    return value if isinstance(value, str) else ""


def _issued_at(claims: Mapping[str, object]) -> datetime | None:
    """The token's ``iat`` as an instant, or ``None`` when it is not a number."""
    value = claims.get("iat")
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return datetime.fromtimestamp(value, UTC)


async def read_agent_token(
    session: AsyncSession, token: str, expected: TokenExpectations
) -> AgentCaller | AgentTokenRefusal:
    """Decide whose habits ``token`` may reach, or name why it reaches nobody's.

    The scopes returned are the token's habit scopes that the grant still
    holds, so an approval restated with fewer permissions narrows a token
    already issued.
    """
    claims = verified_claims(token, issuer=expected.issuer, resource=expected.resource)
    if isinstance(claims, AgentTokenRefusal):
        return claims
    client_id = _string_claim(claims, "client_id")
    issued_at = _issued_at(claims)
    if not client_id or issued_at is None:
        return AgentTokenRefusal.MALFORMED
    grant = await _grant_for_subject(session, _string_claim(claims, "sub"), client_id, expected)
    if grant is None:
        return AgentTokenRefusal.UNKNOWN_SUBJECT
    return await _standing_caller(session, grant, issued_at, _string_claim(claims, "scope"))
