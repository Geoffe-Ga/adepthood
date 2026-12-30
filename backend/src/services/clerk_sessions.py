"""Verify a Workshop (Clerk) session token, off unless an issuer is configured (ADR 0016).

The Workshop account signs people in through Clerk. This module answers one
question about a token somebody presents: does it prove a current sign-in to
that account, made for this app? It trusts Clerk's signature and nothing the
caller says, and it reads no database and grants nothing by itself. Which
Adepthood account a Clerk user is belongs to the caller.

The checks follow ``creekmasons-auth/docs/onboarding-an-app.md``, with one
deliberate difference. That guide refuses a token with no ``azp`` (the origin it
was made for). Phase 0 found that a phone's session token never carries one, so
here ``azp`` must name a permitted origin when it is present, and its absence
refuses nobody.

That difference makes one more check necessary. Clerk signs OAuth ID tokens
and OAuth access tokens with the same keys, under the same issuer, and those are
handed to other programs a person has connected. Without ``azp`` to tell them
apart, a token given to somebody's connector would read as that person's own
session. So a session must look like one: a ``sid`` naming a Clerk session, a
header that is not ``at+jwt``, and none of ``aud``, ``client_id`` or ``scope``.

Every refusal is one :class:`ClerkSessionError`. Its ``kind`` is for the
operator's log; callers answer all of them alike, and the token itself never
enters a message, a log record or an exception chain.
"""

from __future__ import annotations

import asyncio
import enum
import logging
import os
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import lru_cache
from time import monotonic
from typing import Any, Final
from urllib.parse import urlsplit

import jwt

from services.oidc import build_bounded_jwk_client
from services.runtime_lane import in_explicit_test_lane

__all__ = [
    "CLERK_ALGORITHM",
    "CLERK_ISSUER_URL_ENV_VAR",
    "CLERK_PERMITTED_ORIGINS_ENV_VAR",
    "CLOCK_LEEWAY_SECONDS",
    "KEY_CACHE_SECONDS",
    "KEY_REFETCH_COOLDOWN_SECONDS",
    "ClerkRefusal",
    "ClerkSession",
    "ClerkSessionError",
    "IssuerProblem",
    "clerk_sessions_enabled",
    "configured_issuer",
    "forget_signing_keys",
    "issuer_problem",
    "names_a_clerk_user",
    "names_clerk_algorithm",
    "problem_with_issuer",
    "published_key",
    "published_key_at",
    "trusted_issuer",
    "verify_clerk_session",
]

logger = logging.getLogger(__name__)

# The Clerk instance whose sessions are accepted, exactly as its tokens spell
# ``iss``. Unset means no Clerk token is accepted anywhere.
CLERK_ISSUER_URL_ENV_VAR = "CLERK_ISSUER_URL"

# Comma-separated origins a browser's token may name in ``azp``. Unset means no
# browser token is accepted; a phone's token carries no ``azp`` and is unaffected.
CLERK_PERMITTED_ORIGINS_ENV_VAR = "CLERK_PERMITTED_ORIGINS"

_JWKS_PATH: Final = "/.well-known/jwks.json"
CLERK_ALGORITHM: Final = "RS256"
_LOOPBACK_HOSTS: Final = frozenset({"127.0.0.1", "localhost", "::1"})

# Clocks disagree by a little. A session token lives sixty seconds, so more than
# a few seconds of forgiveness would be a real extension of its life.
CLOCK_LEEWAY_SECONDS: Final = 5

# Clerk keeps a session token under the 4 KB a browser allows a cookie. Anything
# longer is refused before it is parsed.
_MAX_TOKEN_LENGTH: Final = 4096

# How long the published key set is reused. A key Clerk withdraws stops working
# here within this time, rather than at the next restart.
KEY_CACHE_SECONDS: Final = 3600.0

# The least time between two requests for the key set, whatever prompts them: a
# new key id, an expired cache, or a failure. Key ids come from the caller, so
# without this a stream of made-up ones would be a stream of outbound requests.
KEY_REFETCH_COOLDOWN_SECONDS: Final = 30.0

# Clerk's own keys, and the Workshop account service's
# (``services.workshop_assertions``). Both addresses are configuration.
_KEY_SETS_KEPT: Final = 2

# Every claim a Clerk session token always has.
_REQUIRED_CLAIMS: Final = ("exp", "iat", "iss", "nbf", "sid", "sub")

# Claims that belong to OAuth tokens and never to a session.
_OAUTH_CLAIMS: Final = frozenset({"aud", "client_id", "scope"})
_SESSION_HEADER_TYPES: Final = frozenset({None, "JWT"})

# The bound keeps a subject inside ``authidentity.subject``.
_USER_ID: Final = re.compile(r"user_[A-Za-z0-9]{1,128}")
_SESSION_ID: Final = re.compile(r"sess_[A-Za-z0-9]{1,128}")

_REFUSED_MESSAGE: Final = "workshop sign-in refused"


class ClerkRefusal(enum.StrEnum):
    """Why a token was refused. For the operator's log, never for the wire."""

    NOT_CONFIGURED = "not_configured"
    MALFORMED = "malformed"
    WRONG_ALGORITHM = "wrong_algorithm"
    WRONG_ISSUER = "wrong_issuer"
    KEYS_UNAVAILABLE = "keys_unavailable"
    UNKNOWN_KEY = "unknown_key"
    BAD_SIGNATURE = "bad_signature"
    EXPIRED = "expired"
    NOT_YET_VALID = "not_yet_valid"
    NOT_A_SESSION = "not_a_session"
    WRONG_ORIGIN = "wrong_origin"
    NOT_SIGNED_IN = "not_signed_in"
    IMPERSONATED = "impersonated"
    #: Clerk would not trade the one-time code, or could not be reached.
    CODE_REFUSED = "code_refused"
    #: Clerk traded the code for something that names nobody we can trust.
    BAD_IDENTITY = "bad_identity"


class ClerkSessionError(Exception):
    """The token does not prove a current Workshop sign-in for this app."""

    def __init__(self, kind: ClerkRefusal) -> None:
        """Carry the kind apart from the message, which is always the same."""
        super().__init__(_REFUSED_MESSAGE)
        self.kind = kind


@dataclass(frozen=True)
class ClerkSession:
    """A verified sign-in: which Clerk user it is, in which session, and since when.

    ``session_id`` outlives the sixty-second token, so it is what names one
    sign-in across requests; ``issued_at`` is when this token was made.
    """

    user_id: str
    session_id: str
    issued_at: datetime


# ── Configuration ─────────────────────────────────────────────────────────────


def _is_bare_origin(value: str) -> bool:
    """Whether ``value`` is only ``scheme://host[:port]``, spelled as a token would.

    Rebuilding the origin from its parts and comparing catches everything extra
    at once: a path, a trailing slash, a query, a fragment, or a user and
    password. An issuer is compared with ``iss`` character for character, so a
    value that is merely close would refuse every real token.
    """
    try:
        parts = urlsplit(value)
        host = parts.hostname
    except ValueError:
        return False
    if not host or "@" in parts.netloc:
        return False
    return value == f"{parts.scheme}://{parts.netloc}"


def _is_stand_in(value: str) -> bool:
    """Whether ``value`` can only be the test lanes' loopback issuer."""
    parts = urlsplit(value)
    return parts.scheme == "http" and parts.hostname in _LOOPBACK_HOSTS


class IssuerProblem(enum.StrEnum):
    """What is wrong with a configured issuer."""

    #: Not an ``https`` origin. The feature stays off.
    UNUSABLE = "unusable"
    #: The test lanes' stand-in, configured somewhere that is not a test lane.
    STAND_IN_OUTSIDE_TEST_LANE = "stand_in_outside_test_lane"


def _judge_issuer(value: str) -> IssuerProblem | None:
    """Judge a non-blank issuer, or return ``None`` when it may be trusted."""
    if not _is_bare_origin(value):
        return IssuerProblem.UNUSABLE
    if _is_stand_in(value):
        return None if in_explicit_test_lane() else IssuerProblem.STAND_IN_OUTSIDE_TEST_LANE
    return None if value.startswith("https://") else IssuerProblem.UNUSABLE


def _raw_issuer() -> str:
    return os.getenv(CLERK_ISSUER_URL_ENV_VAR, "").strip()


def problem_with_issuer(value: str) -> IssuerProblem | None:
    """Say what is wrong with ``value`` as an issuer; ``None`` when it is good or blank."""
    return _judge_issuer(value) if value else None


def issuer_problem() -> IssuerProblem | None:
    """Say what is wrong with the configured issuer; ``None`` when it is good or unset."""
    return problem_with_issuer(_raw_issuer())


def trusted_issuer(value: str) -> str | None:
    """Return ``value`` when it may be trusted as an issuer, else ``None``."""
    return value if value and _judge_issuer(value) is None else None


def configured_issuer() -> str | None:
    """Return the issuer to trust, or ``None`` when the feature is off.

    Read on every call, and judged on every call: the stand-in is refused here
    as well as at boot, so no order of events leaves a deployment trusting it.
    """
    return trusted_issuer(_raw_issuer())


def clerk_sessions_enabled() -> bool:
    """Whether this deployment accepts Workshop sessions at all."""
    return configured_issuer() is not None


def _permitted_origins() -> frozenset[str]:
    """The origins a browser's token may have been made for; empty means none."""
    raw = os.getenv(CLERK_PERMITTED_ORIGINS_ENV_VAR, "")
    return frozenset(origin.strip() for origin in raw.split(",") if origin.strip())


# ── Signing keys ──────────────────────────────────────────────────────────────


def _fetch_key_document(jwks_url: str) -> dict[str, Any]:
    """Fetch an issuer's published keys: this module's only outbound request.

    It sends nothing about anybody. Follows no redirect and gives up after the
    same few seconds as Google's and Apple's key fetches.
    """
    document: dict[str, Any] = build_bounded_jwk_client(jwks_url).fetch_data()
    return document


def _keys_by_id(document: dict[str, Any]) -> dict[str, jwt.PyJWK]:
    """Index a published key set by key id; a key with no id can sign for nobody."""
    return {key.key_id: key for key in jwt.PyJWKSet.from_dict(document).keys if key.key_id}


@dataclass
class _SigningKeys:
    """One issuer's published keys, refetched no faster than the cooldown allows.

    The lock is an ``asyncio`` one so that callers arriving during a fetch wait
    on the event loop. Waiting in worker threads would let a slow issuer use up
    the pool that password sign-in hashes in.
    """

    jwks_url: str
    _keys: dict[str, jwt.PyJWK] = field(default_factory=dict)
    _fetched_at: float | None = None
    _attempted_at: float | None = None
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def get(self, kid: str) -> jwt.PyJWK:
        """Return the key published under ``kid``, fetching once if it may help."""
        cached = self._current().get(kid)
        if cached is not None:
            return cached
        async with self._lock:
            await self._refresh_for(kid)
        return self._require(kid)

    def _current(self) -> dict[str, jwt.PyJWK]:
        """The cached keys, or none once they are too old to trust."""
        if self._fetched_at is None or monotonic() - self._fetched_at >= KEY_CACHE_SECONDS:
            return {}
        return self._keys

    def _cooling_down(self) -> bool:
        return (
            self._attempted_at is not None
            and monotonic() - self._attempted_at < KEY_REFETCH_COOLDOWN_SECONDS
        )

    async def _refresh_for(self, kid: str) -> None:
        """Fetch the key set unless another caller just did, or it is too soon."""
        if kid in self._current() or self._cooling_down():
            return
        self._attempted_at = monotonic()
        try:
            document = await asyncio.to_thread(_fetch_key_document, self.jwks_url)
            self._keys = _keys_by_id(document)
        except (jwt.PyJWTError, ValueError):
            # PyJWT lets the error through when the answer is not JSON at all.
            return
        self._fetched_at = monotonic()

    def _require(self, kid: str) -> jwt.PyJWK:
        current = self._current()
        if not current:
            raise ClerkSessionError(ClerkRefusal.KEYS_UNAVAILABLE)
        if kid not in current:
            raise ClerkSessionError(ClerkRefusal.UNKNOWN_KEY)
        return current[kid]


@lru_cache(maxsize=_KEY_SETS_KEPT)
def _signing_keys(jwks_url: str) -> _SigningKeys:
    """The process-wide key cache for one configured issuer's key address."""
    return _SigningKeys(jwks_url)


async def published_key(issuer: str, header: dict[str, Any]) -> jwt.PyJWK:
    """Return the key ``header`` says a Clerk token was signed with.

    Raises:
        ClerkSessionError: The header names no key, or none this issuer publishes.
    """
    return await published_key_at(f"{issuer}{_JWKS_PATH}", header)


async def published_key_at(jwks_url: str, header: dict[str, Any]) -> jwt.PyJWK:
    """Return the key ``header`` names, from the set published at ``jwks_url``.

    Raises:
        ClerkSessionError: The header names no key, or none published there.
    """
    kid = header.get("kid")
    if not isinstance(kid, str):
        raise ClerkSessionError(ClerkRefusal.MALFORMED)
    return await _signing_keys(jwks_url).get(kid)


def forget_signing_keys() -> None:
    """Drop every cached key, so a test starts as a new process does."""
    _signing_keys.cache_clear()


# ── The token ─────────────────────────────────────────────────────────────────


def _read_unverified(token: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return the header and claims of ``token`` before anything vouches for them."""
    if len(token) > _MAX_TOKEN_LENGTH:
        raise ClerkSessionError(ClerkRefusal.MALFORMED)
    try:
        parsed = jwt.decode_complete(token, options={"verify_signature": False})
    except jwt.PyJWTError:
        raise ClerkSessionError(ClerkRefusal.MALFORMED) from None
    return parsed["header"], parsed["payload"]


def _header_worth_a_lookup(token: str, issuer: str) -> dict[str, Any]:
    """Return the token's header once it is plausibly this issuer's session.

    Nothing here is trusted: these are the caller's own claims. The point is
    that a token wrong on its face costs no key lookup.
    """
    header, claims = _read_unverified(token)
    if header.get("alg") != CLERK_ALGORITHM:
        raise ClerkSessionError(ClerkRefusal.WRONG_ALGORITHM)
    if claims.get("iss") != issuer:
        raise ClerkSessionError(ClerkRefusal.WRONG_ISSUER)
    if header.get("typ") not in _SESSION_HEADER_TYPES or _OAUTH_CLAIMS & claims.keys():
        raise ClerkSessionError(ClerkRefusal.NOT_A_SESSION)
    return header


_DECODE_REFUSALS: Final[tuple[tuple[type[jwt.PyJWTError], ClerkRefusal], ...]] = (
    (jwt.ExpiredSignatureError, ClerkRefusal.EXPIRED),
    (jwt.ImmatureSignatureError, ClerkRefusal.NOT_YET_VALID),
    (jwt.InvalidIssuerError, ClerkRefusal.WRONG_ISSUER),
    (jwt.InvalidSignatureError, ClerkRefusal.BAD_SIGNATURE),
)


def _decode_refusal(error: jwt.PyJWTError) -> ClerkRefusal:
    """Name a decode failure; one nobody named is a token no session looks like."""
    return next(
        (kind for error_type, kind in _DECODE_REFUSALS if isinstance(error, error_type)),
        ClerkRefusal.NOT_A_SESSION,
    )


def _verified_claims(token: str, key: jwt.PyJWK, issuer: str) -> dict[str, Any]:
    """Check signature, times and issuer. The algorithm is ours, never the header's."""
    try:
        claims: dict[str, Any] = jwt.decode(
            token,
            key.key,
            algorithms=[CLERK_ALGORITHM],
            issuer=issuer,
            leeway=CLOCK_LEEWAY_SECONDS,
            options={"require": list(_REQUIRED_CLAIMS)},
        )
    except jwt.PyJWTError as error:
        raise ClerkSessionError(_decode_refusal(error)) from None
    return claims


def names_a_clerk_user(claims: dict[str, Any]) -> bool:
    """Whether ``sub`` is a Clerk user id, and not some other kind of subject."""
    return _USER_ID.fullmatch(str(claims["sub"])) is not None


def _names_a_session(claims: dict[str, Any]) -> bool:
    return names_a_clerk_user(claims) and _SESSION_ID.fullmatch(str(claims["sid"])) is not None


def _made_for_us(claims: dict[str, Any]) -> bool:
    """A token that names an origin must name one of ours; a phone's names none."""
    if "azp" not in claims:
        return True
    origin = claims["azp"]
    return isinstance(origin, str) and origin in _permitted_origins()


def _finished_signing_in(claims: dict[str, Any]) -> bool:
    """Neither a session with steps left to do nor one with an unproven address."""
    return claims.get("sts", "active") == "active" and claims.get("email_verified", True) is True


def _session_refusal(claims: dict[str, Any]) -> ClerkRefusal | None:
    """Judge verified claims: the first thing wrong with them, or ``None``."""
    checks = (
        (_names_a_session(claims), ClerkRefusal.NOT_A_SESSION),
        (_made_for_us(claims), ClerkRefusal.WRONG_ORIGIN),
        (_finished_signing_in(claims), ClerkRefusal.NOT_SIGNED_IN),
        ("act" not in claims, ClerkRefusal.IMPERSONATED),
    )
    return next((kind for passed, kind in checks if not passed), None)


def names_clerk_algorithm(token: str) -> bool:
    """Whether ``token`` says it is signed the way Clerk signs, and Adepthood never does.

    Only a way to choose which check to run. It vouches for nothing, and a token
    that lies here fails the check it chose.
    """
    try:
        return jwt.get_unverified_header(token).get("alg") == CLERK_ALGORITHM
    except jwt.PyJWTError:
        return False


async def _verify(token: str) -> ClerkSession:
    issuer = configured_issuer()
    if issuer is None:
        raise ClerkSessionError(ClerkRefusal.NOT_CONFIGURED)
    key = await published_key(issuer, _header_worth_a_lookup(token, issuer))
    claims = _verified_claims(token, key, issuer)
    refusal = _session_refusal(claims)
    if refusal is not None:
        raise ClerkSessionError(refusal)
    return ClerkSession(
        user_id=claims["sub"],
        session_id=claims["sid"],
        issued_at=datetime.fromtimestamp(claims["iat"], tz=UTC),
    )


async def verify_clerk_session(token: str) -> ClerkSession:
    """Verify ``token`` as a current Workshop session made for this app.

    May wait on the issuer for its keys, so call it before the request's first
    query: no database connection should be held across that request.

    Args:
        token: The compact token, without its ``Bearer`` prefix.

    Returns:
        The Clerk user it proves, and when it was issued.

    Raises:
        ClerkSessionError: For every refusal, with one message for all of them.
    """
    try:
        return await _verify(token)
    except ClerkSessionError as refused:
        logger.info("clerk_session_refused", extra={"reason": refused.kind.value})
        raise
