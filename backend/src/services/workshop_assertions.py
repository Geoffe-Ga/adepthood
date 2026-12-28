"""Verify the one-minute note the Workshop account service signs for Habit Goblin (ADR 0017).

Habit Goblin acts for people Adepthood issued it no token for, so its own word
is not enough. Each time it is used, the account service checks the person's
Workshop token and hands Habit Goblin a note: a JWT naming that person, signed
with the account service's key and good for sixty seconds. This module answers
one question about a note somebody presents: did the account service vouch, just
now, for this Workshop user and Habit Goblin, and for what?

It reads no database. Which Adepthood account the user is, and whether its owner
allowed this, belong to the caller.

The key set is cached and refetched under the same rules as Clerk's
(:mod:`services.clerk_sessions`). Off unless both issuers are configured.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any, Final

import jwt

from services.clerk_sessions import (
    CLOCK_LEEWAY_SECONDS,
    ClerkRefusal,
    ClerkSessionError,
    IssuerProblem,
    configured_issuer,
    names_a_clerk_user,
    problem_with_issuer,
    published_key_at,
    trusted_issuer,
)

__all__ = [
    "ASSERTION_ALGORITHM",
    "ASSERTION_AUDIENCE",
    "ASSERTION_KEYS_PATH",
    "ASSERTION_LIFETIME_SECONDS",
    "ASSERTION_PARTY",
    "ASSERTION_TYPE",
    "HABIT_READ",
    "HABIT_WRITE",
    "WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR",
    "HabitNote",
    "NoteKeysUnavailableError",
    "NoteRefusedError",
    "account_service_problem",
    "habit_goblin_enabled",
    "verify_habit_note",
]

logger = logging.getLogger(__name__)

# The Workshop account service, exactly as its notes spell ``iss``. Unset means
# Habit Goblin reaches nothing here and Settings offers no switch.
WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR = "WORKSHOP_ASSERTION_ISSUER_URL"

ASSERTION_KEYS_PATH: Final = "/.well-known/workshop-assertion-keys.json"
ASSERTION_ALGORITHM: Final = "ES256"
ASSERTION_TYPE: Final = "workshop-assertion+jwt"
ASSERTION_AUDIENCE: Final = "adepthood:habits"
ASSERTION_PARTY: Final = "habit-goblin"
ASSERTION_LIFETIME_SECONDS: Final = 60

HABIT_READ: Final = "habit:read"
HABIT_WRITE: Final = "habit:write"
_KNOWN_SCOPES: Final = frozenset({HABIT_READ, HABIT_WRITE})

_REQUIRED_CLAIMS: Final = ("aud", "azp", "exp", "iat", "idp", "iss", "scope", "sub")
_MAX_NOTE_LENGTH: Final = 4096
_REFUSED_EVENT: Final = "habit_note_refused"


class NoteRefusedError(Exception):
    """The note does not prove that the account service vouched for anybody."""

    def __init__(self, reason: str) -> None:
        """Keep the reason for the log; the message is the same for all of them."""
        super().__init__("habit note refused")
        self.reason = reason


class NoteKeysUnavailableError(Exception):
    """The account service's keys could not be read, so no note can be judged."""


@dataclass(frozen=True)
class HabitNote:
    """What a good note says: which Workshop user, and what they approved."""

    clerk_user_id: str
    scopes: frozenset[str]


def _raw_account_service() -> str:
    return os.getenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, "").strip()


def account_service_problem() -> IssuerProblem | None:
    """Say what is wrong with the configured account service; ``None`` when good or unset."""
    return problem_with_issuer(_raw_account_service())


def _account_service() -> str | None:
    """Return the account service to trust, or ``None`` when it is off."""
    return trusted_issuer(_raw_account_service())


def habit_goblin_enabled() -> bool:
    """Whether this deployment serves habits to Habit Goblin at all."""
    return _account_service() is not None and configured_issuer() is not None


def _header(note: str) -> dict[str, Any]:
    """Return the note's header once it is worth a key lookup."""
    if len(note) > _MAX_NOTE_LENGTH:
        raise NoteRefusedError("malformed")
    try:
        header: dict[str, Any] = jwt.get_unverified_header(note)
    except jwt.PyJWTError:
        raise NoteRefusedError("malformed") from None
    if header.get("alg") != ASSERTION_ALGORITHM or header.get("typ") != ASSERTION_TYPE:
        raise NoteRefusedError("not_a_note")
    return header


async def _key(account_service: str, header: dict[str, Any]) -> jwt.PyJWK:
    """Return the published key the note names."""
    try:
        return await published_key_at(f"{account_service}{ASSERTION_KEYS_PATH}", header)
    except ClerkSessionError as refused:
        if refused.kind is ClerkRefusal.KEYS_UNAVAILABLE:
            raise NoteKeysUnavailableError from None
        raise NoteRefusedError(refused.kind.value) from None


def _claims(note: str, key: jwt.PyJWK, account_service: str) -> dict[str, Any]:
    """Check signature, times, issuer and audience. The algorithm is ours."""
    try:
        claims: dict[str, Any] = jwt.decode(
            note,
            key.key,
            algorithms=[ASSERTION_ALGORITHM],
            audience=ASSERTION_AUDIENCE,
            issuer=account_service,
            leeway=CLOCK_LEEWAY_SECONDS,
            options={"require": list(_REQUIRED_CLAIMS), "strict_aud": True},
        )
    except jwt.PyJWTError as error:
        raise NoteRefusedError(type(error).__name__) from None
    return claims


def _scopes(claims: dict[str, Any]) -> frozenset[str]:
    """The habit permissions the note carries; any other word in it counts for nothing."""
    return _KNOWN_SCOPES.intersection(str(claims["scope"]).split())


def _wrong_with(claims: dict[str, Any], clerk_issuer: str | None) -> str | None:
    """Judge verified claims: the first thing wrong with them, or ``None``."""
    checks = (
        (claims["exp"] - claims["iat"] <= ASSERTION_LIFETIME_SECONDS, "lives_too_long"),
        (claims["azp"] == ASSERTION_PARTY, "other_party"),
        (claims["idp"] == clerk_issuer, "other_sign_in"),
        (names_a_clerk_user(claims), "names_nobody"),
        (bool(_scopes(claims)), "no_permission"),
    )
    return next((reason for passed, reason in checks if not passed), None)


async def _verify(note: str) -> HabitNote:
    account_service = _account_service()
    if account_service is None:
        raise NoteRefusedError("not_configured")
    claims = _claims(note, await _key(account_service, _header(note)), account_service)
    reason = _wrong_with(claims, configured_issuer())
    if reason is not None:
        raise NoteRefusedError(reason)
    return HabitNote(clerk_user_id=claims["sub"], scopes=_scopes(claims))


async def verify_habit_note(note: str) -> HabitNote:
    """Verify ``note`` as the account service's current word for Habit Goblin.

    May wait on the account service for its keys, so call it before the
    request's first query: no database connection should be held across that.

    Raises:
        NoteRefusedError: For every bad note. The reason goes to the log alone.
        NoteKeysUnavailableError: When no key could be read to judge it with.
    """
    try:
        return await _verify(note)
    except NoteRefusedError as refused:
        logger.info(_REFUSED_EVENT, extra={"reason": refused.reason})
        raise
