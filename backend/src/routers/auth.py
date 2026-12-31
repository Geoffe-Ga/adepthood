"""Authentication endpoints with JWT tokens, rate limiting, and account lockout."""

from __future__ import annotations

import asyncio
import enum
import hashlib
import logging
import os
import secrets
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Annotated, Any, NoReturn

import bcrypt
import jwt
from cachetools import TTLCache
from fastapi import Depends, Header, HTTPException, Request, status
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import Row, func, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from client_ip import client_throttle_key, resolve_client_ip
from database import get_session
from domain.dates import ensure_aware
from domain.entitlements import (
    REASON_DUPLICATE_SIGNUP,
    REASON_LICENSE_ALREADY_BOUND,
    REASON_SIGNUP_REDEMPTION,
    GumroadUnavailableError,
    LicenseOutcome,
    verify_aptitude_license,
)
from domain.license_claims import ClaimOutcome, claim_license, new_claim_refused
from domain.timezone import normalize_timezone
from error_responses import build_router
from errors import bad_request, conflict, service_unavailable
from models.auth_identity import AuthIdentity, AuthProvider
from models.login_attempt import LoginAttempt
from models.password_reset_token import PasswordResetToken
from models.revoked_token import RevokedToken
from models.user import DEFAULT_USER_TIMEZONE, DISPLAY_NAME_MAX_LENGTH, User
from rate_limit import invalid_license_cap_exhausted, limiter, record_invalid_license_attempt
from schemas.password_reset import (
    PasswordResetAccepted,
    PasswordResetCancel,
    PasswordResetConfirm,
    PasswordResetRequest,
)
from services.app_links import web_base_url
from services.clerk_sessions import (
    ClerkSessionError,
    clerk_sessions_enabled,
    names_clerk_algorithm,
    verify_clerk_session,
)
from services.creek_vault_on_behalf_of import bind_request_session
from services.email import (
    EmailDeliveryError,
    EmailMessagePayload,
    EmailSender,
    get_email_sender,
)
from services.email_templates import reset_email_html
from services.oauth_apple import verify_apple_id_token
from services.oauth_google import verify_google_id_token
from services.oidc import OIDCIdentity, OIDCTokenError
from services.token_packs import claim_token_pack_sales
from services.users import get_user_timezone
from services.workshop_link import find_linked_user_id, forget_workshop_links

if TYPE_CHECKING:
    from schemas.gumroad import GumroadPurchase

logger = logging.getLogger(__name__)

router = build_router(
    prefix="/auth",
    tags=["auth"],
    extra_statuses=(status.HTTP_409_CONFLICT, status.HTTP_503_SERVICE_UNAVAILABLE),
)

SECRET_KEY = os.getenv("SECRET_KEY", "")
_JWT_ALGORITHM = "HS256"

# JWT lifetime (#2804).  The token doubles as the refresh credential -- it
# lives in device secure storage, ``/auth/refresh`` rotates it and revokes
# the previous ``jti``, a password change invalidates everything minted
# before it (SPEC R7), and disabled or deleted users are refused on every
# request -- so it is sized like a rotating refresh token rather than a
# browser session.  30 days is the default lifetime the mainstream identity
# providers ship for that role and the ceiling this project treats as best
# practice; the client renews at half-life, so only a month without opening
# the app ends a session.  Do not raise this without also revisiting the
# controls above: they are what make a month-long bearer acceptable.
_TOKEN_TTL = timedelta(days=30)

# Password-reset token TTL.  30 minutes is long enough for slow inboxes
# and a user who walks away mid-flow, short enough to bound exposure if
# the link leaks via screenshot or shoulder surf.
_PASSWORD_RESET_TTL = timedelta(minutes=30)

# bcrypt cost for the reset-token digest.  These tokens are 256-bit
# random URL-safe strings (not user-typed input), so cost-12 is wasted.
# Cost 10 is fast enough that the constant-time miss-path computation
# in the request endpoint stays within the SPEC R4 timing window.
_PASSWORD_RESET_BCRYPT_ROUNDS = 10

# Cap on simultaneous outstanding reset rows for one user.  When a
# fourth request arrives the oldest active row is auto-cancelled --
# the wire response is still 202 to preserve the anti-enumeration
# contract (SPEC R5).
_MAX_OUTSTANDING_TOKENS_PER_USER = 3

# Single-source-of-truth message body for the request endpoint --
# returning the exact same bytes on hit and miss is the SPEC R4
# anti-enumeration contract.  Keep this immutable; do not interpolate
# per-request data.
_RESET_REQUEST_GENERIC_MESSAGE = (
    "If an account exists for that address, a reset link has been sent."
)

# Number of bytes consumed by ``secrets.token_urlsafe`` when minting a
# fresh reset token.  32 bytes encodes to a 43-character URL-safe
# string and gives 256 bits of entropy.
_RESET_TOKEN_BYTES = 32

# Anti-enumeration dummy bcrypt inputs.  Two pre-computed digests at
# different costs so each timing-parity site spends the same bcrypt
# budget as the operation it is masking:
#
# * cost-10 -- masks the reset-token verify (``_hash_reset_token`` /
#   ``_verify_reset_token``).  Used by the request endpoint's miss
#   branch so an attacker cannot tell registered from unknown emails
#   from response timing (SPEC R4).
# * cost-12 -- masks the user-password verify (``_verify_password``).
#   Used by the confirm endpoint's invalid-token branch so an attacker
#   cannot tell "real token + reused password" from "bogus token" by
#   measuring whether ``_reject_if_password_reuse`` ran.
#
# The work runs at module import once; each ``_consume_dummy_*`` call
# only pays the verify cost.  The plaintext is a fixed throwaway so
# the same digest can be reused across calls without collision risk.
_DUMMY_BCRYPT_PASSWORD = b"adepthood-reset-anti-enumeration-dummy"
_DUMMY_BCRYPT_HASH = bcrypt.hashpw(_DUMMY_BCRYPT_PASSWORD, bcrypt.gensalt(rounds=10))
_DUMMY_PASSWORD_VERIFY_HASH = bcrypt.hashpw(_DUMMY_BCRYPT_PASSWORD, bcrypt.gensalt(rounds=12))

_MIN_PASSWORD_LENGTH = 8

# bcrypt silently truncates input at 72 bytes (BUG-AUTH-004): a user who
# signs up with a 100-char passphrase has the last 28 bytes ignored, and
# any subsequent login that types those same bytes succeeds even on a
# typo'd suffix.  Reject before hashing so the failure is loud at
# signup/login rather than a silent security regression.
_BCRYPT_MAX_PASSWORD_BYTES = 72

# Cap on the application-level password length.  Lower than the bcrypt
# limit so the "password too long" error surfaces cleanly via Pydantic's
# 422 validation envelope rather than a 500 from the bcrypt helper, and
# high enough to comfortably support passphrases (NIST SP 800-63B
# encourages long passphrases).
_MAX_PASSWORD_LENGTH = 64

# Cap on the signup license_key length.  A non-blank key drives a real
# outbound POST to Gumroad per allowlisted product before the invalid-license
# throttle applies, so an unbounded string is a free upstream-amplification /
# DoS lever — mirror the password field's explicit bound.  Real Gumroad
# license keys are ~35-char dashed uppercase-hex, so 128 is a generous ceiling
# that still rejects abuse well before the string reaches the verifier.
_MAX_LICENSE_KEY_LENGTH = 128

# Client-visible detail strings for the license-gated signup flow. The two
# rejection details are deliberately generic (no "wrong product" / "wrong
# email" / "account exists" variants) so no path leaks account or license
# state — the specific cause is logged server-side only.
_DETAIL_LICENSE_REQUIRED = "license_required"
_DETAIL_INVALID_LICENSE = "invalid_license"
_DETAIL_LICENSE_UNAVAILABLE = "license_verification_unavailable"
_DETAIL_TOO_MANY_LICENSE_ATTEMPTS = "too_many_license_attempts"

# Account lockout: lock after this many consecutive failed attempts.
MAX_FAILED_ATTEMPTS = 5

# How long the lockout lasts before the user can try again.
LOCKOUT_DURATION = timedelta(minutes=15)


_SECRET_PLACEHOLDER = "replace-me"  # noqa: S105  # nosec B105  # pragma: allowlist secret


def _get_secret_key() -> str:
    if not SECRET_KEY or SECRET_KEY == _SECRET_PLACEHOLDER:
        msg = "SECRET_KEY environment variable must be set to a secure value"
        raise RuntimeError(msg)
    return SECRET_KEY


# Length of the email log fingerprint. Twelve hex chars (48 bits) is ample to
# distinguish accounts in a single tenant's log stream while remaining short
# enough to read at a glance, and it is not reversible to the original email.
_EMAIL_LOG_FINGERPRINT_LEN = 12


def _email_log_fingerprint(email: str) -> str:
    """Stable, non-reversible identifier safe for logs — never log raw emails.

    Returned value is deterministic for a given normalized email, so operators
    can still correlate events across log lines (e.g. repeated failed logins)
    without exposing PII to log aggregation.
    """
    digest = hashlib.sha256(email.strip().lower().encode("utf-8")).hexdigest()
    return digest[:_EMAIL_LOG_FINGERPRINT_LEN]


class AuthRequest(BaseModel):
    """Login payload — email + password.

    ``password`` carries explicit length bounds (BUG-AUTH-017): an
    unbounded ``str`` field accepts arbitrarily large inputs, which both
    wastes the bcrypt cost on a guaranteed-rejected request and gives an
    attacker a free DoS lever (each attempt costs ~250 ms server-side).
    The bounds also keep the field aligned with the
    ``_BCRYPT_MAX_PASSWORD_BYTES`` ceiling so a request that would
    silently be truncated by bcrypt is rejected with 422 instead.

    ``license_key`` is optional at the schema level so login's payload is
    unchanged, but the signup handler requires it — signup is gated on a
    verified APTITUDE Gumroad license.  It carries an explicit
    ``_MAX_LICENSE_KEY_LENGTH`` bound for the same DoS reason ``password``
    does: a non-blank key is forwarded into a per-product loop of outbound
    Gumroad verify calls before the invalid-license throttle applies, so an
    unbounded string would amplify each attempt upstream.  Over-length input
    is rejected with a 422 (a schema-shape rejection, like an over-length
    password) that says nothing about whether the key is valid.
    """

    email: EmailStr
    password: str = Field(min_length=_MIN_PASSWORD_LENGTH, max_length=_MAX_PASSWORD_LENGTH)
    license_key: str | None = Field(default=None, max_length=_MAX_LICENSE_KEY_LENGTH)

    @field_validator("email", mode="before")
    @classmethod
    def _normalize_email(cls, value: object) -> object:
        """Strip whitespace and lowercase emails at the boundary.

        Addresses BUG-AUTH-003 (case-sensitive lookups) and BUG-AUTH-010
        (whitespace from paste/autofill). Applied before ``EmailStr``
        validation so the normalized form is what gets stored and compared.
        """
        if isinstance(value, str):
            return value.strip().lower()
        return value


class SignupRequest(AuthRequest):
    """Signup payload — email + password + optional IANA ``timezone``.

    The timezone is sent by the frontend on first signup (read from
    ``Intl.DateTimeFormat().resolvedOptions().timeZone``) so streak and
    daily-completion math computes "today" in the user's local calendar
    from day one.  Validated at the trust boundary (here) rather than
    silently coerced at runtime so a malformed value surfaces as 422
    instead of permanently storing bad data — the runtime fallback to
    UTC inside :mod:`domain.dates` is a safety net, not a license to
    accept garbage.

    Omitting ``timezone`` keeps the column at its ``"UTC"`` default, so
    existing clients that have not been migrated to send the field do
    not break.
    """

    timezone: str = DEFAULT_USER_TIMEZONE

    @field_validator("timezone", mode="before")
    @classmethod
    def _validate_timezone(cls, value: object) -> str:
        """Reject malformed IANA strings before they reach the DB."""
        return normalize_timezone(value, DEFAULT_USER_TIMEZONE)


class AuthResponse(BaseModel):
    """Response shape for ``/auth/signup``, ``/auth/login``, ``/auth/refresh``.

    ``timezone`` is the IANA string the server has on record so the
    frontend can wire it into the auth context immediately and pass it
    to user-local helpers (Habit stats, streak displays) without a
    follow-up ``GET /users/me``.  Always populated -- defaults to
    ``"UTC"`` for the anti-enumeration dummy response and for legacy
    rows that pre-date the column.
    """

    token: str
    user_id: int
    timezone: str = DEFAULT_USER_TIMEZONE


async def _hash_password(password: str) -> str:
    """Hash ``password`` with bcrypt-12 after enforcing the 72-byte input cap.

    bcrypt silently truncates input at 72 bytes (BUG-AUTH-004), so a
    user who typed a 100-char passphrase would later be authenticated by
    any string that shares the same first 72 bytes.  Reject explicitly
    here -- callers reach this helper after Pydantic's
    ``_MAX_PASSWORD_LENGTH`` cap so this branch only fires for
    multi-byte UTF-8 input that fits character-wise but overflows
    byte-wise (a 64-char password of 4-byte characters is 256 bytes).

    12 rounds of bcrypt hashing (~250 ms on modern hardware).  This is
    the OWASP-recommended minimum; it makes brute-force attacks
    prohibitively expensive while keeping login latency acceptable for
    users.
    """
    encoded = password.encode("utf-8")
    if len(encoded) > _BCRYPT_MAX_PASSWORD_BYTES:
        msg = f"password exceeds bcrypt's {_BCRYPT_MAX_PASSWORD_BYTES}-byte limit"
        raise ValueError(msg)
    # bcrypt-12 is ~250 ms of CPU; run it in a worker thread so it does not
    # block the event loop and serialize concurrent auth requests (§5.3).
    hashed: bytes = await asyncio.to_thread(bcrypt.hashpw, encoded, bcrypt.gensalt(rounds=12))
    return hashed.decode("utf-8")


async def _verify_password(password: str, password_hash: str) -> bool:
    """Constant-time bcrypt compare, offloaded to a worker thread (§5.3)."""
    return bool(
        await asyncio.to_thread(bcrypt.checkpw, password.encode(), password_hash.encode("utf-8"))
    )


def _new_jti() -> str:
    """Return a fresh per-token unique identifier.

    Used as the ``jti`` claim on every issued JWT so ``/auth/refresh``
    can revoke the old token by storing this value in
    :class:`models.revoked_token.RevokedToken` (BUG-AUTH-013).
    16 bytes of entropy (32 hex chars) is plenty -- the value is
    namespaced by user, so collision is irrelevant for security and
    only needs to be unique enough that two tokens issued within the
    same millisecond don't share a row.
    """
    return secrets.token_hex(16)


def _create_token(user_id: int) -> tuple[str, str]:
    """Mint a fresh JWT with a per-token ``jti`` claim.

    Returns ``(token, jti)`` so callers that need to revoke the
    previous token (e.g. ``/auth/refresh``) can persist the old jti
    before swapping in the new one.  Tokens minted before the jti
    column existed have no claim and are treated as legacy-but-valid
    by ``get_current_user`` -- their original TTL is the grace window.

    ``iat`` is encoded as a fractional Unix timestamp (RFC 7519
    NumericDate allows non-integer values) so the SPEC R7
    ``password_changed_at`` gate can distinguish two tokens issued in
    the same wall-clock second.  Without sub-second precision the
    integer-second iat collides with a same-second password reset and
    the wrong token wins (CI repro: BUG-AUTH-024).

    ``exp`` stays an integer.  Sub-second precision is only needed for
    the ``iat`` gate; ``exp`` is consumed by external decoders (the
    mobile client, future admin dashboards) where some JWT libraries
    use strict integer coercion and a float would surprise them.
    Keeping the float change minimum-blast-radius.
    """
    now = datetime.now(UTC)
    jti = _new_jti()
    payload = {
        "sub": str(user_id),
        "exp": int((now + _TOKEN_TTL).timestamp()),
        "iat": now.timestamp(),
        "jti": jti,
    }
    token = str(jwt.encode(payload, _get_secret_key(), algorithm=_JWT_ALGORITHM))
    return token, jti


async def _record_attempt(
    session: AsyncSession,
    email: str,
    ip_address: str,
    *,
    success: bool,
) -> None:
    """Persist a login attempt record for auditing and lockout tracking."""
    attempt = LoginAttempt(
        email=email,
        ip_address=ip_address,
        success=success,
    )
    session.add(attempt)
    await session.commit()

    logger.info(
        "auth_attempt",
        extra={
            "email_fingerprint": _email_log_fingerprint(email),
            "ip_address": ip_address,
            "success": success,
            "timestamp": datetime.now(UTC).isoformat(),
        },
    )


async def _is_account_locked(session: AsyncSession, email: str) -> bool:
    """Check whether the account is locked due to excessive failed attempts.

    An account is locked when the most recent MAX_FAILED_ATTEMPTS login
    attempts are all failures and the oldest of those failures is within
    the LOCKOUT_DURATION window.
    """
    cutoff = datetime.now(UTC) - LOCKOUT_DURATION
    result = await session.execute(
        select(LoginAttempt)
        .where(LoginAttempt.email == email, LoginAttempt.created_at >= cutoff)
        .order_by(LoginAttempt.created_at.desc())  # type: ignore[attr-defined]
        .limit(MAX_FAILED_ATTEMPTS)
    )
    recent_attempts = result.scalars().all()

    if len(recent_attempts) < MAX_FAILED_ATTEMPTS:
        return False

    # All recent attempts within the window must be failures to trigger lockout
    return all(not attempt.success for attempt in recent_attempts)


# Per-process per-email asyncio lock used to serialize the lockout check +
# attempt-record sequence so two concurrent failed attempts inside the same
# worker cannot both pass the check at the threshold-1 boundary
# (BUG-AUTH-007). For multi-worker deployments the matching PostgreSQL
# advisory lock below closes the cross-process race.
#
# Issue #273: a TTL+LRU cache, not a defaultdict — an adversary cycling
# unique synthesized emails across enough source IPs to dodge per-IP rate
# limits could otherwise grow the dict by one Lock per address for the
# life of the worker.  Eviction is safe: a lock is held only for a single
# sub-second login flow, and a fresh lock after eviction reopens no race
# because the cross-worker ``pg_advisory_xact_lock`` layer is independent
# of this in-process one.
_LOGIN_LOCKS_MAX = 10_000
# Matches ``LOCKOUT_DURATION`` so a hot email's lock survives the whole
# window it is serializing.
_LOGIN_LOCKS_TTL_SECONDS = LOCKOUT_DURATION.total_seconds()

_login_locks: TTLCache[str, asyncio.Lock] = TTLCache(
    maxsize=_LOGIN_LOCKS_MAX, ttl=_LOGIN_LOCKS_TTL_SECONDS
)


def _login_lock_for(email: str) -> asyncio.Lock:
    """Get-or-create the serialization lock for ``email``.

    Safe without its own guard: coroutines on one event loop cannot
    interleave between the ``get`` miss and the store, so two concurrent
    callers for the same email always share one lock instance.
    """
    lock = _login_locks.get(email)
    if lock is None:
        lock = asyncio.Lock()
        _login_locks[email] = lock
    return lock


# 8-byte advisory-lock key derived from a SHA-256 of the normalized email.
# Pinned to int8 because pg_advisory_xact_lock(bigint) is the single-arg
# form; truncating the digest is fine because collisions only cause spurious
# serialization, not a security failure.
_ADVISORY_LOCK_KEY_BYTES = 8


def _advisory_lock_key(email: str) -> int:
    """Derive the int8 advisory-lock key for ``email``.

    First 8 bytes of the SHA-256 digest, packed big-endian SIGNED so the
    result always fits ``pg_advisory_xact_lock(bigint)``.  Extracted from
    ``_acquire_email_lock_pg`` so the packing is pinned by unit tests
    (issue #274): truncating to a different width or packing unsigned
    would either break the int8 range or silently change every lock key,
    and both now fail the derivation tests instead of surfacing as a
    production Postgres error.
    """
    digest = hashlib.sha256(email.encode("utf-8")).digest()[:_ADVISORY_LOCK_KEY_BYTES]
    return int.from_bytes(digest, "big", signed=True)


async def _acquire_email_lock_pg(session: AsyncSession, email: str) -> None:
    """Take a transaction-scoped advisory lock on ``email`` (PostgreSQL only).

    Closes the cross-worker half of BUG-AUTH-007: in production the
    ``_login_locks`` asyncio dictionary only serializes coroutines inside
    one Uvicorn worker, so a fleet of workers can still race the lockout
    check against the attempt insert.  ``pg_advisory_xact_lock`` lives in
    the database, so every worker observes the same lock and the
    check + record sequence is atomic per email.

    SQLite (used in tests) does not implement advisory locks, so the
    function is a no-op there; the in-process ``_login_locks`` is enough
    because every test runs in a single Python process.
    """
    bind = session.get_bind()
    if bind.dialect.name != "postgresql":
        return
    await session.execute(
        text("SELECT pg_advisory_xact_lock(:k)").bindparams(k=_advisory_lock_key(email))
    )


@asynccontextmanager
async def _serialize_login(session: AsyncSession, email: str) -> AsyncIterator[None]:
    """Acquire both the in-process and PG advisory locks for ``email``.

    Held for the duration of the login flow so the lockout check, the
    password verify, and the attempt-record commit run as one atomic
    decision per email (BUG-AUTH-007).  The advisory lock is
    transaction-scoped, so it releases when the session commits or rolls
    back at the end of the request — no manual ``pg_advisory_unlock``
    needed.
    """
    async with _login_lock_for(email):
        await _acquire_email_lock_pg(session, email)
        yield


async def _reject_if_license_cap_exhausted(request: Request, license_key: str | None) -> None:
    """Refuse a client that has spent its hourly budget, before any Gumroad call.

    This is the front gate of the two-layer cap. The cap exists to stop a
    client grinding license keys through Gumroad, so it has to be consulted
    *before* the verify loop rather than only when shaping the response: an
    unmatched key costs one outbound request per allowlisted product, and a
    throttle applied afterwards would let a spent client keep paying that cost
    on every guess. The peek is non-consuming, so asking never charges the
    client. Deliberately unguarded: a storage failure must propagate rather
    than be swallowed into an allow, which is the very hole this closes.

    A blank or whitespace-only key short-circuits inside the license gate
    before any egress, so it is not a guess and there is nothing here to
    protect -- it passes through to the ordinary ``license_required`` refusal,
    the same exemption ``_count_invalid_license_attempt`` makes.

    The refusal answers exactly as the in-band 429 does -- same status, same
    detail, charged against the same throttle key -- and spends the dummy
    bcrypt that the signup path's own 429 spends, which the OAuth in-band 429
    skips. Wall-clock parity with the pre-gate 429 is
    deliberately not claimed -- refusing before the Gumroad round trip is
    necessarily faster than refusing after one, and the 429 status already
    discloses the throttled state outright, so there is nothing left for the
    timing to leak. This is the doctrine ``_needs_license_conflict``
    documents. Routing the OAuth rung through here also gives its capped case
    the dummy verify it previously skipped.
    """
    if not (license_key or "").strip():
        return
    if not invalid_license_cap_exhausted(client_throttle_key(request)):
        return
    await _consume_dummy_password_verify()
    raise HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=_DETAIL_TOO_MANY_LICENSE_ATTEMPTS,
    )


async def _reject_invalid_license(request: Request) -> NoReturn:
    """Reject a signup whose license failed verification (anti-enumeration).

    Counts the attempt toward the invalid-license cap, spends the dummy
    bcrypt verify for timing parity, then raises the generic 400 — or 429
    once the hourly cap is exceeded.

    That 429 is the second layer of the cap, not a duplicate of the front
    gate: two concurrent requests can both pass a non-consuming peek with the
    budget one short, and whichever ``hit`` comes back False here must still
    answer 429 rather than fall through to the ordinary 400.
    """
    allowed = record_invalid_license_attempt(client_throttle_key(request))
    await _consume_dummy_password_verify()
    if not allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=_DETAIL_TOO_MANY_LICENSE_ATTEMPTS,
        )
    raise bad_request(_DETAIL_INVALID_LICENSE)


async def _verify_signup_license(request: Request, payload: SignupRequest) -> GumroadPurchase:
    """Run the verify-then-create license gate; return the matched purchase.

    The hourly invalid-license cap is consulted first, so a client that has
    spent its budget is refused before Gumroad is contacted at all; the
    consuming charge and its backstop 429 come later, once a verify has
    actually failed. Refusing up front means a capped client holding a
    genuine key waits out the hour too, which is unavoidable: whether the key
    is real is unknowable without the request the cap forbids.

    Every rejection path spends the same dummy bcrypt verify the success
    path spends on the real hash, so timing does not leak which check
    failed. A Gumroad outage fails closed with 503 before any row is
    written; ``from None`` severs the chain so the caught error's Request
    body (which carries the license key) is unreachable via ``__cause__``.
    Whether the verified purchase is already bound to another account is
    :func:`signup`'s next question, asked after the duplicate-email check.
    """
    await _reject_if_license_cap_exhausted(request, payload.license_key)
    try:
        check = await verify_aptitude_license(payload.license_key)
    except GumroadUnavailableError:
        raise service_unavailable(_DETAIL_LICENSE_UNAVAILABLE) from None
    if check.outcome is LicenseOutcome.LICENSE_REQUIRED:
        await _consume_dummy_password_verify()
        raise bad_request(_DETAIL_LICENSE_REQUIRED)
    if check.outcome is not LicenseOutcome.VERIFIED or check.purchase is None:
        await _reject_invalid_license(request)
    return check.purchase


def _log_signup_rejected(reason_code: str, email: str) -> None:
    """Emit the router's refusal line: a reason code plus the client's email fingerprint.

    The fingerprint is what lets an operator correlate a grind of redeemed
    keys across requests (ADR 0008 Decision 6); it is never the address.
    """
    logger.info(
        "signup_license_rejected",
        extra={"reason_code": reason_code, "email_fingerprint": _email_log_fingerprint(email)},
    )


async def _refuse_signup_creation(
    request: Request,
    license_key: str | None,
    refusal: _CreationRefusal,
) -> NoReturn:
    """Answer a refused account creation with the pre-check paths' exact bytes.

    Either a concurrent request won the unique-index race after our pre-check
    passed, or a rival bound the sale between the pre-check and the commit.
    Only the latter is a licence guess, so only it charges the hourly cap —
    no path around the pre-check is free (ADR 0008 Decision 6) and no benign
    retry pays for it. ``_create_signup_user`` already spent one real bcrypt
    hash, matching the dummy verify the pre-check spends — timing holds.
    """
    if refusal is _CreationRefusal.LICENSE_BOUND:
        await _count_invalid_license_attempt(request, license_key)
    raise bad_request(_DETAIL_INVALID_LICENSE)


async def _signup_email_taken(session: AsyncSession, email: str) -> bool:
    """Whether ``email`` already has an account, without refusing anything.

    Split out from :func:`_reject_duplicate_signup_email` so the licence
    refusal can name the more accurate reason without letting that knowledge
    change what the caller is charged. Runs only on a refusal path.
    """
    result = await session.execute(select(User).where(User.email == email))
    return result.scalars().first() is not None


async def _reject_duplicate_signup_email(session: AsyncSession, email: str) -> None:
    """Reject a signup for an already-registered email with the generic 400.

    Because the sale webhook never creates ``User`` rows, an existing email
    here is always a genuine duplicate — and re-granting or issuing a JWT
    for the existing account off a license alone would be an
    account-takeover lever, so this path always rejects. Same generic
    detail, same dummy verify, no token: the caller cannot tell the account
    exists; only the server log carries ``duplicate_signup``.
    """
    result = await session.execute(select(User).where(User.email == email))
    if result.scalars().first() is None:
        return
    _log_signup_rejected(REASON_DUPLICATE_SIGNUP, email)
    await _consume_dummy_password_verify()
    raise bad_request(_DETAIL_INVALID_LICENSE)


class _CreationRefusal(enum.Enum):
    """Why :func:`_create_licensed_account` wrote nothing.

    Both answer with the same generic bytes on the wire; they differ only in
    what the server charges. A lost email race is an ordinary retry and costs
    nothing; a licence bound elsewhere is a claim on somebody's key and is
    charged against the hourly cap like an unknown key (ADR 0008 Decision 6).
    """

    EMAIL_TAKEN = "email_taken"
    LICENSE_BOUND = "license_bound"


async def _create_licensed_account(
    session: AsyncSession,
    user: User,
    purchase: GumroadPurchase,
    *,
    reason_code: str,
) -> User | _CreationRefusal:
    """Land the account, its licence binding and its entitlement in one transaction.

    A refusal means the account was not created and nothing was written: a
    concurrent request won the email unique-index race after the pre-check
    (the ``ix_user_lower_email_unique`` IntegrityError at flush), or a rival
    bound the sale between the pre-check and the commit (ADR 0008 Decision 2
    — the claim rolls the flushed ``User`` row back with it, so a refused
    claim leaves no orphan account). The caller answers both with the generic
    refusal its pre-check paths return, so nothing on the wire says which
    check fired.

    The commit is the claim's: :func:`claim_license` commits User, binding and
    Entitlement together and folds a lost UNIQUE race into
    ``BOUND_ELSEWHERE`` after rolling back.
    """
    session.add(user)
    try:
        await session.flush()
    except IntegrityError:
        await session.rollback()
        return _CreationRefusal.EMAIL_TAKEN
    outcome = await claim_license(
        session,
        user,
        sale_id=purchase.sale_id,
        product_id=purchase.product_id,
        reason_code=reason_code,
    )
    if outcome is ClaimOutcome.BOUND_ELSEWHERE:
        return _CreationRefusal.LICENSE_BOUND
    await session.refresh(user)
    return user


async def _create_signup_user(
    session: AsyncSession,
    payload: SignupRequest,
    purchase: GumroadPurchase,
) -> User | _CreationRefusal:
    """Hash the password and persist the licensed user, or say why not.

    Pydantic enforces ``_MIN_PASSWORD_LENGTH`` / ``_MAX_PASSWORD_LENGTH``
    before we get here (BUG-AUTH-017), so the only failure mode left is a
    multi-byte UTF-8 password whose char-count fits the cap but whose
    byte-length blows the bcrypt 72-byte limit.  Translate that into a 400
    instead of a 500 so the client gets a uniform validation response and
    we never store a row that bcrypt has silently truncated (BUG-AUTH-004).
    Everything after the hash is :func:`_create_licensed_account`.
    """
    try:
        password_hash = await _hash_password(payload.password)
    except ValueError as exc:
        raise bad_request("password_too_long") from exc
    user = User(
        email=payload.email,
        password_hash=password_hash,
        timezone=payload.timezone,
    )
    return await _create_licensed_account(
        session, user, purchase, reason_code=REASON_SIGNUP_REDEMPTION
    )


@router.post("/signup", response_model=AuthResponse)
@limiter.limit("3/minute")
async def signup(
    request: Request,
    payload: SignupRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    """Create an account gated on a verified APTITUDE Gumroad license.

    Verify-then-create: no ``User``, ``LicenseBinding`` or ``Entitlement`` row
    is written until the license verifies against the product allowlist and
    the signup email is unclaimed. The purchase email is not compared with
    the signup email — a key may have been bought for someone else (ADR
    0008) — but one sale binds to exactly one active account, so a key
    already redeemed by another account is refused with the same generic
    detail an unknown key gets. Every rejection returns that generic detail
    with matched timing (anti-enumeration), and a Gumroad outage fails closed
    with 503. Only the JWT leaves the backend — never any Gumroad
    verify-response field.

    Once the account exists, any token pack bought under the same email
    before signup is swept into the new wallet.
    """
    # Both licence verdicts are reached before the duplicate-email DB check,
    # and the order is load-bearing twice over. Running the same first check
    # for every email keeps an attacker from inferring account existence from
    # which check ran first -- and settling the licence *entirely* first keeps
    # the invalid-licence cap from being charged on a schedule that depends on
    # whether the address exists. Only the duplicate-email refusal is free;
    # were it able to answer ahead of a bound key, one redeemed key presented
    # under two addresses would cost a cap unit for the unregistered one and
    # nothing for the registered one, and the 429 boundary would read that
    # difference back out as the very inference this check exists to prevent.
    purchase = await _verify_signup_license(request, payload)
    if await new_claim_refused(session, purchase.sale_id):
        # A reversed sale, or a valid key another account has already redeemed
        # (ADR 0008 Decisions 2 and 4). Refused before any hash or row, with
        # the unknown key's exact charge, dummy verify and bytes, so "valid
        # but claimed" is never readable off the wire. The UNIQUE constraint
        # still decides a genuine race below.
        #
        # The reason is chosen after the refusal is already certain, so it
        # cannot move the charge: someone re-submitting their own signup is a
        # benign duplicate and is logged as one, rather than inflating the
        # redeemed-key grind signal Decision 6 asks operators to watch.
        reason = (
            REASON_DUPLICATE_SIGNUP
            if await _signup_email_taken(session, payload.email)
            else REASON_LICENSE_ALREADY_BOUND
        )
        _log_signup_rejected(reason, payload.email)
        await _reject_invalid_license(request)
    await _reject_duplicate_signup_email(session, payload.email)
    created = await _create_signup_user(session, payload, purchase)
    if isinstance(created, _CreationRefusal):
        await _refuse_signup_creation(request, payload.license_key, created)
    user = created
    if user.id is None:
        msg = "User ID unexpectedly None after database commit"
        raise RuntimeError(msg)
    await claim_token_pack_sales(session, user)
    token, _ = _create_token(user.id)
    return AuthResponse(token=token, user_id=user.id, timezone=user.timezone)


def _log_blocked_attempt(email: str, ip_address: str, reason: str) -> None:
    """Emit the ``auth_attempt_blocked`` audit log line.

    Extracted from :func:`login` so the body stays at xenon rank A
    after the BUG-MODEL-001 disabled-user gate added a third blocked
    branch (lockout, missing/wrong-password, disabled / deleted).
    """
    logger.info(
        "auth_attempt_blocked",
        extra={
            "email_fingerprint": _email_log_fingerprint(email),
            "ip_address": ip_address,
            "reason": reason,
            "timestamp": datetime.now(UTC).isoformat(),
        },
    )


def _user_state_reject_reason(user: User) -> str | None:
    """Return the audit reason if the user is disabled / deleted, else ``None``.

    Centralises the BUG-MODEL-001 gate so the same classification is
    used in :func:`login` (after credential verification) and
    :func:`_check_user_active` (on every authenticated request).
    """
    if user.deleted_at is not None:
        return "user_deleted"
    if not user.is_active:
        return "user_disabled"
    return None


async def _verify_login_or_raise(
    session: AsyncSession, payload: AuthRequest, ip_address: str
) -> User:
    """Run the lockout + credential + account-state gates for ``login``.

    Each rejection raises ``invalid_credentials`` with the same shape
    so the caller cannot distinguish "locked" from "wrong password"
    from "disabled" -- only the server-side log records the specific
    reason.  The state gate runs *after* the password check so the
    response timing matches that of an ordinary wrong-password attempt
    against a regular account.
    """
    if await _is_account_locked(session, payload.email):
        await _record_attempt(session, payload.email, ip_address, success=False)
        _log_blocked_attempt(payload.email, ip_address, "account_locked")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_credentials")

    result = await session.execute(select(User).where(User.email == payload.email))
    user = result.scalars().first()

    if user is None or not await _verify_password(payload.password, user.password_hash):
        await _record_attempt(session, payload.email, ip_address, success=False)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_credentials")

    reject_reason = _user_state_reject_reason(user)
    if reject_reason is not None:
        _log_blocked_attempt(payload.email, ip_address, reject_reason)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_credentials")

    await _record_attempt(session, payload.email, ip_address, success=True)
    return user


@router.post("/login", response_model=AuthResponse)
@limiter.limit("5/minute")
async def login(
    request: Request,
    payload: AuthRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    ip_address = resolve_client_ip(request)

    # Wrap the lockout-check + verify + record sequence in a per-email
    # serialization so concurrent failed attempts cannot all pass the
    # threshold-1 check before any of them inserts (BUG-AUTH-007).
    async with _serialize_login(session, payload.email):
        user = await _verify_login_or_raise(session, payload, ip_address)

    if user.id is None:
        msg = "User ID unexpectedly None after database commit"
        raise RuntimeError(msg)
    token, _ = _create_token(user.id)
    return AuthResponse(token=token, user_id=user.id, timezone=user.timezone)


async def verify_password_sign_in(
    session: AsyncSession, payload: AuthRequest, ip_address: str
) -> User:
    """Run login's lockout, credential and account-state gates for another sign-in surface.

    The agent consent page (#3532) signs a person in on a server-rendered form
    rather than through ``POST /auth/login``. It must be exactly as hard to
    guess a password there as here, so it goes through the same serialized
    lockout-and-verify sequence and records its attempts in the same table,
    and raises the same uniform ``invalid_credentials`` 401 on every refusal.
    """
    async with _serialize_login(session, payload.email):
        return await _verify_login_or_raise(session, payload, ip_address)


def session_signing_secret() -> str:
    """Return the deployment secret, for a caller that derives its own key from it.

    Public so a module minting a token of another kind -- the OAuth consent
    ticket -- can derive a separate key from the same secret rather than read
    the environment a second time or sign with this one directly.
    """
    return _get_secret_key()


def _decode_token_payload(authorization: str | None) -> dict[str, object]:
    """Decode the bearer JWT and return its payload, or raise 401.

    Split out from ``get_current_user`` so the JWT-decode + ``sub``
    coercion logic stays at xenon rank A while the async revocation
    check lives in the wrapper.  All rejection paths return an
    identical 401 ``unauthorized`` (OWASP A07:2021) so attackers
    cannot distinguish "token expired" from "token forged".
    """
    if not authorization or not authorization.startswith("Bearer "):
        logger.info("token_rejected", extra={"reason": "missing_or_malformed_header"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    token = authorization.split(" ", 1)[1]
    try:
        payload = jwt.decode(token, _get_secret_key(), algorithms=[_JWT_ALGORITHM])
    except jwt.PyJWTError as exc:
        reason = "expired" if isinstance(exc, jwt.ExpiredSignatureError) else "invalid"
        logger.info("token_rejected", extra={"reason": reason})
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized"
        ) from exc
    return payload


def _coerce_sub(payload: dict[str, object]) -> int:
    """Convert the ``sub`` claim to ``int`` or raise 401 (BUG-AUTH-012).

    Without this guard the bare ``int(payload["sub"])`` call raised
    ``KeyError`` / ``ValueError`` uncaught and Starlette surfaced 500
    -- leaking "your token confused us" diagnostics to the attacker.
    """
    sub = payload.get("sub")
    if not isinstance(sub, str | int):
        logger.info("token_rejected", extra={"reason": "malformed_sub"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    try:
        return int(sub)
    except (TypeError, ValueError) as exc:
        logger.info("token_rejected", extra={"reason": "malformed_sub"})
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized"
        ) from exc


def extract_user_id_from_authorization(authorization: str | None) -> int:
    """Decode a Bearer JWT and return the user id, or raise 401.

    Public wrapper combining :func:`_decode_token_payload` and
    :func:`_coerce_sub` so non-router callers (e.g. ``slowapi`` rate-limit
    key functions) can derive the stable user id from the request without
    poking at private helpers.  Skips the revocation check on purpose --
    rate-limiting ahead of FastAPI's DI runs before the canonical
    ``get_current_user`` dependency, and the revocation lookup needs an
    ``AsyncSession`` we don't have here; the route handler itself still
    enforces revocation through :func:`get_current_user`.
    """
    return _coerce_sub(_decode_token_payload(authorization))


async def _check_token_not_revoked(session: AsyncSession, payload: dict[str, object]) -> None:
    """Reject the request if the token's ``jti`` is in the revocation table.

    Tokens minted before the ``jti`` claim existed are treated as
    legacy-but-valid -- the missing claim short-circuits without a DB
    hit, and the token's own TTL is the grace window the prompt requires
    so existing sessions do not all 401 at once on deploy
    (BUG-AUTH-013).
    """
    jti = payload.get("jti")
    if not isinstance(jti, str) or not jti:
        return  # Legacy token -- no revocation possible.
    result = await session.execute(select(RevokedToken.jti).where(RevokedToken.jti == jti))
    if result.scalar_one_or_none() is not None:
        logger.info("token_rejected", extra={"reason": "revoked"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")


def _user_row_reject_reason(row: object | None) -> str | None:
    """Return the rejection reason for a user-state row (or ``None`` if OK).

    Split out from :func:`_check_user_active` so that helper stays at
    xenon rank A while keeping the three distinct outcomes
    (``user_missing``, ``user_deleted``, ``user_disabled``) for
    server-side logging.
    """
    if row is None:
        return "user_missing"
    if getattr(row, "deleted_at", None) is not None:
        return "user_deleted"
    if not getattr(row, "is_active", True):
        return "user_disabled"
    return None


def _coerce_iat_to_datetime(payload: dict[str, object]) -> datetime | None:
    """Return the JWT's ``iat`` claim as a UTC datetime, or ``None`` if absent.

    Tokens minted before the ``iat`` claim existed simply skip the
    SPEC R7 password-changed gate -- their own TTL is the grace
    window the same way it is for the ``jti`` revocation check.
    """
    iat = payload.get("iat")
    if not isinstance(iat, int | float):
        return None
    return datetime.fromtimestamp(iat, tz=UTC)


def _token_predates_password_reset(
    token_iat: datetime | None,
    password_changed_at: datetime | None,
) -> bool:
    """Return ``True`` when the token was minted before the user's last reset.

    Either side being ``None`` disables the gate -- legacy tokens
    without an ``iat`` cannot be compared, and an account that has
    never had a password reset has no floor to compare against.

    Both ``token_iat`` and ``password_changed_at`` carry sub-second
    precision (the former because :func:`_create_token` encodes
    ``iat`` as a fractional Unix timestamp; the latter because the
    column is a ``timestamptz`` populated from ``datetime.now(UTC)``).
    A direct ``<`` comparison correctly distinguishes tokens issued
    even microseconds before vs. after a password reset.

    Legacy tokens whose ``iat`` was encoded as integer seconds (by an
    older ``_create_token`` or by an external test fixture) compare
    against ``password_changed_at`` at second resolution -- the
    integer-second iat reads as the ``T.000000`` boundary, which is
    strictly less than any reset that happened later in the same
    second.  That is the desired semantics: every token from a prior
    moment is rejected.
    """
    if token_iat is None or password_changed_at is None:
        return False
    return ensure_aware(token_iat) < ensure_aware(password_changed_at)


def _token_was_signed_out(
    token_iat: datetime | None,
    signed_out_everywhere_at: datetime | None,
) -> bool:
    """Return ``True`` when the token was made at or before the last sign-out everywhere.

    Stricter than :func:`_token_predates_password_reset` in one way: a token that
    does not say when it was made is refused. The person asked for every session
    to end, and that one cannot show it began afterwards.
    """
    if signed_out_everywhere_at is None:
        return False
    return token_iat is None or ensure_aware(token_iat) <= ensure_aware(signed_out_everywhere_at)


def _session_reject_reason(row: Row[Any] | None, token_iat: datetime | None) -> str | None:
    """Return why this account's row refuses a session made at ``token_iat``, or ``None``."""
    reason = _user_row_reject_reason(row)
    if row is None or reason is not None:
        return reason
    if _token_predates_password_reset(token_iat, row.password_changed_at):
        return "password_changed"
    if _token_was_signed_out(token_iat, row.signed_out_everywhere_at):
        return "signed_out_everywhere"
    return None


async def _check_user_active(
    session: AsyncSession,
    user_id: int,
    token_iat: datetime | None,
    *,
    hold: bool = False,
) -> None:
    """Reject the request if the account is gated or this session has been ended.

    Mirrors the gate the column docstrings on ``User.is_active`` /
    ``User.deleted_at`` promise: an operator who flips ``is_active`` or
    sets ``deleted_at`` expects the affected user's existing tokens to
    stop authenticating immediately (BUG-MODEL-001).  Looked up by
    primary key so the cost is a single indexed SELECT per
    authenticated request, paired with the revocation lookup in
    :func:`_check_token_not_revoked`.

    Also enforces the two ways a person ends every session at once: a password
    reset (SPEC R7) and signing out everywhere. A token made before either is
    refused with the same 401.

    ``hold`` keeps the account's row locked until the caller's transaction ends,
    so that neither can happen between this check and what the caller does next.

    Returns the same 401 ``unauthorized`` as every other rejection path
    so attackers cannot distinguish disabled-account from
    invalid-token (OWASP A07:2021).
    """
    query = select(
        User.is_active,
        User.deleted_at,
        User.password_changed_at,
        User.signed_out_everywhere_at,
    ).where(User.id == user_id)
    result = await session.execute(query.with_for_update() if hold else query)
    reason = _session_reject_reason(result.first(), token_iat)
    if reason is not None:
        logger.info("token_rejected", extra={"reason": reason})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")


def _workshop_token(authorization: str | None) -> str | None:
    """Return the bearer token when it is a Workshop session's to judge, else ``None``.

    ``None`` whenever no Clerk issuer is configured, so every token then takes
    the path it always has.
    """
    if not clerk_sessions_enabled():
        return None
    scheme, _, token = (authorization or "").partition(" ")
    return token if scheme == "Bearer" and names_clerk_algorithm(token) else None


async def _user_of_workshop_session(session: AsyncSession, token: str) -> int:
    """Return the account a Workshop session is linked to, or raise the uniform 401.

    The session is verified before the first query, because that may wait on
    Clerk for its keys and must hold no pooled connection while it does. A valid
    Workshop sign-in that is linked to nobody is not an Adepthood account. Every
    refusal is the same 401 as any other token's; the reason is only logged.
    """
    try:
        workshop = await verify_clerk_session(token)
    except ClerkSessionError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized"
        ) from None
    user_id = await find_linked_user_id(session, workshop.user_id)
    if user_id is None:
        logger.info("token_rejected", extra={"reason": "workshop_not_linked"})
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    await _check_user_active(session, user_id, workshop.issued_at)
    bind_request_session(user_id, workshop.session_id, _get_secret_key())
    return user_id


async def get_current_user(
    session: Annotated[AsyncSession, Depends(get_session)],
    authorization: str | None = Header(default=None),
) -> int:
    """Return the signed-in account, from Adepthood's own token or a linked Workshop session.

    The Workshop half exists only where a Clerk issuer is configured (ADR 0016).
    Everywhere else, and for every token Adepthood signed itself, this is
    :func:`get_adepthood_session_user`.
    """
    workshop_token = _workshop_token(authorization)
    if workshop_token is not None:
        return await _user_of_workshop_session(session, workshop_token)
    return await get_adepthood_session_user(session, authorization)


async def get_adepthood_session_user(
    session: Annotated[AsyncSession, Depends(get_session)],
    authorization: str | None = Header(default=None),
) -> int:
    """Extract, validate, and revocation-check Adepthood's own JWT.

    Routes depend on :func:`get_current_user`. Depend on this one only where a
    Workshop session must not do, as when linking one.

    Async because ``BUG-AUTH-013`` requires a DB lookup against the
    ``revokedtoken`` table on every authenticated request.  The check
    is keyed on the primary-key ``jti`` so the cost is one indexed
    SELECT per request, not a full scan.

    Also gates on the account-state flags landed in BUG-MODEL-001: a
    soft-disabled (``is_active=False``) or soft-deleted
    (``deleted_at IS NOT NULL``) user cannot ride an existing token
    past the deletion / disable boundary.

    All rejection scenarios return an identical 401 with
    ``detail="unauthorized"`` to prevent attackers from distinguishing
    token states (OWASP A07:2021, sec-04). The specific reason is
    logged server-side for debugging.
    """
    payload = _decode_token_payload(authorization)
    await _check_token_not_revoked(session, payload)
    user_id = _coerce_sub(payload)
    await _check_user_active(session, user_id, _coerce_iat_to_datetime(payload))
    jti = payload.get("jti")
    bind_request_session(user_id, jti if isinstance(jti, str) and jti else None, _get_secret_key())
    return user_id


async def _revoke_token_payload(
    session: AsyncSession,
    payload: dict[str, object],
) -> None:
    """Persist the token's ``jti`` to ``revokedtoken`` so it cannot be reused.

    Tokens minted before the ``jti`` claim existed are silently passed
    through (no row to insert) -- their own TTL is the grace window.
    The ``exp`` claim is mirrored into ``expires_at`` so a periodic
    cleanup job can prune past-due rows without re-decoding the JWT.
    Conflicting writes (same jti revoked twice) are caught and ignored
    so an idempotent retry of ``/auth/refresh`` does not 500.
    """
    jti = payload.get("jti")
    exp = payload.get("exp")
    if not isinstance(jti, str) or not jti:
        return  # legacy token, no jti
    expires_at = (
        datetime.fromtimestamp(exp, tz=UTC)
        if isinstance(exp, int | float)
        else datetime.now(UTC) + _TOKEN_TTL
    )
    session.add(RevokedToken(jti=jti, expires_at=expires_at))
    try:
        await session.commit()
    except IntegrityError:
        # Already revoked (e.g. double-clicked refresh); same outcome.
        await session.rollback()


@router.post("/refresh", response_model=AuthResponse)
@limiter.limit("1/minute")
async def refresh_token(
    request: Request,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    """Exchange a valid JWT for a fresh one.

    Rate-limited to 1 request per minute to prevent abuse. The caller
    must present a valid, non-expired token in the Authorization
    header; the response contains a new token with a reset TTL for the
    same user.

    The old token's ``jti`` is revoked (BUG-AUTH-013) before the new
    one is minted so a stolen-and-refreshed token cannot be replayed
    until its original ``exp``.  Tokens minted before the jti claim
    existed are passed through transparently for the duration of their
    TTL -- the grace window the prompt requires for the
    JWT-shape change.

    The account is checked again, and held, once the old token is cancelled.
    Between the first check and here its owner may have reset their password or
    signed out everywhere, and a token made now would be dated after that and
    outlive it.

    The response also re-asserts the stored ``timezone`` so a frontend
    that hot-reloads or evicts its auth context receives the correct
    user-local zone after a refresh, not a stale ``"UTC"`` default.
    """
    # Re-decode the header (``get_current_user`` only surfaces the int
    # ``sub``) so we can persist the old ``jti`` against
    # ``revokedtoken`` before minting the new one.
    old_payload = _decode_token_payload(request.headers.get("Authorization"))
    await _revoke_token_payload(session, old_payload)
    await _check_user_active(session, user_id, _coerce_iat_to_datetime(old_payload), hold=True)

    new_token, _ = _create_token(user_id)
    user_timezone = await get_user_timezone(session, user_id)
    return AuthResponse(token=new_token, user_id=user_id, timezone=user_timezone)


@router.post("/sign-out-everywhere", status_code=status.HTTP_204_NO_CONTENT)
@limiter.limit("5/minute")
async def sign_out_everywhere(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """End every session this account has, the one asking included.

    Logging out only forgets a token on the device, so one that got out keeps
    working until it expires. This refuses every token made up to now.

    The row is locked before the moment is read. A renewal holds the same lock
    while it makes its token (:func:`refresh_token`), so whichever comes second
    sees the other. What signs a person in is left alone: the password, Google,
    Apple and a Workshop link still work afterwards, and agents connected to a
    vault hold grants of their own, which Settings lists and stops one by one.
    """
    await session.execute(select(User.id).where(User.id == user_id).with_for_update())
    await session.execute(
        update(User)
        .where(col(User.id) == user_id)
        .values(signed_out_everywhere_at=datetime.now(UTC))
    )
    await session.commit()
    logger.info("signed_out_everywhere", extra={"user_id": user_id})


# ---------------------------------------------------------------------------
# Password recovery (SPEC plans/SPEC.md)
# ---------------------------------------------------------------------------


async def _hash_reset_token(plaintext: str) -> str:
    """Bcrypt-digest a reset-token plaintext at the cheap-cost (10) setting.

    These tokens are 256-bit randoms, not human input -- the cost-12
    used for passwords is wasted entropy on something already at the
    full hash floor.  Cost 10 is fast enough (~50 ms) that the
    constant-time miss-path computation in ``request`` stays in the
    SPEC R4 timing window.
    """
    digest: bytes = await asyncio.to_thread(
        bcrypt.hashpw,
        plaintext.encode("utf-8"),
        bcrypt.gensalt(rounds=_PASSWORD_RESET_BCRYPT_ROUNDS),
    )
    return digest.decode("utf-8")


async def _verify_reset_token(plaintext: str, token_hash: str) -> bool:
    """Constant-time bcrypt compare for reset-token verification (offloaded)."""
    return bool(
        await asyncio.to_thread(
            bcrypt.checkpw, plaintext.encode("utf-8"), token_hash.encode("utf-8")
        )
    )


async def _consume_dummy_bcrypt() -> None:
    """Spend the cost-10 reset-token verify budget on the request miss path.

    Mirrors the hit path's ``_verify_reset_token`` cost so the request
    endpoint cannot be timing-distinguished by an attacker scraping
    every email in a leak corpus (SPEC R4).
    """
    await asyncio.to_thread(bcrypt.checkpw, _DUMMY_BCRYPT_PASSWORD, _DUMMY_BCRYPT_HASH)


async def _consume_dummy_password_verify() -> None:
    """Spend the cost-12 user-password verify budget on the confirm-miss path.

    Mirrors ``_verify_password(new_password, user.password_hash)`` cost
    so the invalid-token branch of confirm cannot be timing-
    distinguished from the valid-token-with-reused-password branch.
    The user's stored hash is cost-12 (``_hash_password`` uses
    ``bcrypt.gensalt(rounds=12)``) so the masking dummy must also be
    cost-12 -- the cost-10 one is too fast.
    """
    await asyncio.to_thread(bcrypt.checkpw, _DUMMY_BCRYPT_PASSWORD, _DUMMY_PASSWORD_VERIFY_HASH)


def _build_reset_email(to_address: str, plaintext_token: str) -> EmailMessagePayload:
    """Render the reset email containing both action URLs, addressed to ``to_address``.

    The "this wasn't me" link hits ``/auth/password-reset/cancel`` and
    invalidates the token without requiring a login -- possession of
    the token is enough, which is the same trust model as confirm
    (SPEC Example D).

    Each action is offered twice, https first.  The web build is the
    only client that ships, so a body carrying nothing but the
    ``adepthood://`` scheme is a link every real recipient's browser
    refuses -- delivery succeeds and the user stays locked out, which
    looks identical to success from every side.  The custom-scheme
    lines stay because an installed native build registers them, and
    dropping them would fix web by silently breaking the platform this
    flow was written for.

    The https origin comes from :func:`web_base_url`, i.e. from
    deployment configuration, and never from the request.  ``Host`` and
    the ``X-Forwarded-*`` pair are chosen by whoever sent the request,
    so an attacker who could reach them would choose where a victim's
    reset link points, token and all.

    One link per line with the token last, because the token is
    recovered by reading to the end of the line -- both in the test
    helpers and by any human copying it out of a dev log.
    """
    origin = web_base_url()
    body = (
        "Someone requested a password reset for your Adepthood account.\n\n"
        f"Reset your password:  {origin}/reset-password?token={plaintext_token}\n"
        f"This wasn't me:       {origin}/cancel-reset?token={plaintext_token}\n\n"
        "If you have the Adepthood app installed, these open it directly:\n\n"
        f"Reset your password:  adepthood://reset-password?token={plaintext_token}\n"
        f"This wasn't me:       adepthood://cancel-reset?token={plaintext_token}\n\n"
        "Links expire in 30 minutes.  If you did not request this, you can\n"
        "ignore this email — nothing happens until you click a link."
    )
    return EmailMessagePayload(
        to=to_address,
        html=reset_email_html(origin, plaintext_token),
        subject="Reset your Adepthood password",
        body=body,
    )


def _get_security_contact_address() -> str:
    """Return the operator-monitored security contact address.

    Read from ``SECURITY_CONTACT_ADDRESS`` so ops can change the
    inbox without a code deploy.  Defaults to a placeholder
    documented in DEPLOYMENT.md for dev / test / first-deploy
    environments; production deployments MUST set the env var to
    a real, monitored mailbox -- the change-notification email
    routes "this wasn't me" responses there.
    """
    return os.getenv("SECURITY_CONTACT_ADDRESS", "security@adepthood.example")


def _build_change_notification_email(to_address: str) -> EmailMessagePayload:
    """Render the post-confirm out-of-band notification (SPEC R8).

    Sent on every successful confirm so the legitimate user learns
    immediately if an attacker resets their password.  The "this wasn't
    me" link is delivered by the same channel as the original reset
    -- if the attacker controls the inbox the channel is already lost,
    but in the much more common case where they merely guessed a leak
    credential the user catches the takeover within seconds.
    """
    body = (
        "Your Adepthood password was just changed.\n\n"
        "If that was you, you're all set.\n\n"
        "If it wasn't, ask for a new password reset right away so we can lock\n"
        f"the account down, and email {_get_security_contact_address()} so we can help."
    )
    return EmailMessagePayload(
        to=to_address,
        subject="Your Adepthood password was changed",
        body=body,
    )


async def _auto_cancel_oldest_active_token(session: AsyncSession, user_id: int) -> None:
    """Cancel the oldest active reset token if the per-user cap is hit.

    SPEC R5 caps a user at three outstanding tokens -- when a fourth
    arrives the oldest is silently auto-cancelled so the new request
    still succeeds (the wire response stays 202 either way to honour
    R4).  Skips the work entirely if the count is below the cap.

    Concurrency: callers must hold the per-user row lock taken in
    ``_mint_and_persist_reset_token`` (``SELECT user FOR UPDATE``).
    Without it, two near-simultaneous requests can both read
    ``count == cap``, both skip the cancel, and both insert -- leaving
    one extra active row above the cap.  The lock serializes the
    check-then-cancel-then-insert sequence per user.
    """
    now = datetime.now(UTC)
    result = await session.execute(
        select(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user_id,
            col(PasswordResetToken.used_at).is_(None),
            col(PasswordResetToken.cancelled_at).is_(None),
            PasswordResetToken.expires_at > now,
        )
        .order_by(col(PasswordResetToken.created_at).asc())
    )
    active = list(result.scalars().all())
    if len(active) < _MAX_OUTSTANDING_TOKENS_PER_USER:
        return
    overflow = len(active) - _MAX_OUTSTANDING_TOKENS_PER_USER + 1
    for row in active[:overflow]:
        row.cancelled_at = now
        session.add(row)


# Width of the SHA-256 prefix used as ``PasswordResetToken.lookup_key``.
# 16 hex chars = 64 bits = ~18 quintillion-to-one collision odds against
# any other plaintext, which is fine because bcrypt is the actual
# security gate -- the lookup key is a pre-filter to keep the SQL scan
# cheap.  Wider would gain nothing; narrower starts to risk avoidable
# scans on collisions.
_LOOKUP_KEY_HEX_LEN = 16


def _make_lookup_key(plaintext: str) -> str:
    """Return a deterministic non-secret SHA-256 prefix of ``plaintext``.

    Used as a fast indexed pre-filter when looking up a reset token by
    its plaintext value -- the alternative is a full-table bcrypt scan
    on every confirm / cancel, which becomes a DoS amplifier above
    modest user counts.  Bcrypt verify is still the security gate; the
    prefix is just a cheap way to find "the maybe-row".
    """
    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()[:_LOOKUP_KEY_HEX_LEN]


async def _mint_and_persist_reset_token(
    session: AsyncSession,
    user: User,
    request: Request,
) -> str:
    """Create a fresh reset token row and return the plaintext to email out.

    Takes a ``SELECT FOR UPDATE`` lock on the user row before counting
    active tokens so the SPEC R5 cap (max 3 outstanding) holds under
    concurrent requests for the same account.  Without the lock, two
    requests landing in the same millisecond can both observe
    ``count == 3``, both decide a cancel is unnecessary, and both
    insert -- producing 4 active rows and breaking the cap.  SQLite
    (test backend) ignores ``FOR UPDATE`` but serializes writes at
    the connection level anyway, so this is safe in both environments.
    """
    if user.id is None:
        msg = "User without ID hit reset-token mint path"
        raise RuntimeError(msg)
    await session.execute(select(User.id).where(User.id == user.id).with_for_update())
    await _auto_cancel_oldest_active_token(session, user.id)
    plaintext = secrets.token_urlsafe(_RESET_TOKEN_BYTES)
    user_agent = request.headers.get("user-agent", "")[:256]
    row = PasswordResetToken(
        user_id=user.id,
        lookup_key=_make_lookup_key(plaintext),
        token_hash=await _hash_reset_token(plaintext),
        requested_ip=resolve_client_ip(request),
        requested_user_agent=user_agent,
        expires_at=datetime.now(UTC) + _PASSWORD_RESET_TTL,
    )
    session.add(row)
    await session.commit()
    return plaintext


async def _send_reset_email_safely(
    sender: EmailSender,
    to_address: str,
    plaintext_token: str,
) -> None:
    """Send the reset email, swallowing transport errors for R4 parity.

    A transient SMTP outage must not change the response shape -- it
    would otherwise leak "this email is registered" by raising 500
    on the hit path while the miss path stayed at 202.  Failures are
    logged with a fingerprint so the operator still has the audit
    trail.

    Only :class:`EmailDeliveryError` (transient wire failure) is
    swallowed; programmer / configuration errors propagate so they
    surface in monitoring rather than being masked by the
    anti-enumeration shield.
    """
    payload = _build_reset_email(to_address, plaintext_token)
    try:
        # The plaintext token rides ``redact_for_log`` so the sender
        # implementation can mask it before writing the body to a log
        # stream (the dev console adapter does exactly this).  The
        # transmission path (SMTP) ignores the hint and sends the
        # body verbatim because the user receiving the mail needs the
        # unredacted link.
        await sender.send(payload, redact_for_log=plaintext_token)
    except EmailDeliveryError:
        logger.warning(
            "password_reset_email_failed",
            extra={"email_fingerprint": _email_log_fingerprint(to_address)},
        )


async def _send_change_notification_safely(
    sender: EmailSender,
    to_address: str,
) -> None:
    """Send the post-confirm notification, swallowing transport errors.

    Catches :class:`EmailDeliveryError` only; the reset already
    succeeded so a downed SMTP relay must not surface a 500 to the
    user, but a programmer error in the renderer is something we want
    to see in monitoring (and which would not affect the user-visible
    flow either way).
    """
    try:
        await sender.send(_build_change_notification_email(to_address))
    except EmailDeliveryError:
        logger.warning(
            "password_change_notification_failed",
            extra={"email_fingerprint": _email_log_fingerprint(to_address)},
        )


async def _lookup_active_user(session: AsyncSession, email: str) -> User | None:
    """Return the active row for ``email`` (or ``None`` for the miss path).

    "Active" excludes soft-deleted and disabled rows -- a reset on a
    disabled account would be a foothold for re-enabling it via
    password possession alone.
    """
    result = await session.execute(select(User).where(User.email == email))
    user = result.scalars().first()
    if user is None or user.deleted_at is not None or not user.is_active:
        return None
    return user


def _log_reset_event(action: str, email: str, request: Request) -> None:
    """Audit log line for every reset-flow event (SPEC R9 fingerprint-only)."""
    logger.info(
        "password_reset_event",
        extra={
            "action": action,
            "email_fingerprint": _email_log_fingerprint(email),
            "ip_address": resolve_client_ip(request),
            "timestamp": datetime.now(UTC).isoformat(),
        },
    )


@router.post(
    "/password-reset/request",
    response_model=PasswordResetAccepted,
    status_code=status.HTTP_202_ACCEPTED,
)
@limiter.limit("3/hour")
async def request_password_reset(
    request: Request,
    payload: PasswordResetRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
    sender: Annotated[EmailSender, Depends(get_email_sender)],
) -> PasswordResetAccepted:
    """Issue a reset link by email, with anti-enumeration timing parity.

    Always returns 202 with the same body shape regardless of whether
    the email is registered (SPEC R4).  A miss path computes one bcrypt
    digest (``_consume_dummy_bcrypt``) so the response time matches the
    hit path within the SPEC R4 ~50 ms tolerance.
    """
    user = await _lookup_active_user(session, payload.email)
    if user is None:
        # Miss path: do NOT log ``action=requested`` -- the runbook
        # promises that line means "the server accepted the request
        # and called the email backend".  Emitting it here would send
        # operators chasing a missing SMTP delivery for an email that
        # was never sent.  The constant-time bcrypt below preserves
        # SPEC R4 timing parity.
        await _consume_dummy_bcrypt()
        return PasswordResetAccepted(message=_RESET_REQUEST_GENERIC_MESSAGE)
    plaintext = await _mint_and_persist_reset_token(session, user, request)
    await _send_reset_email_safely(sender, payload.email, plaintext)
    _log_reset_event("requested", payload.email, request)
    return PasswordResetAccepted(message=_RESET_REQUEST_GENERIC_MESSAGE)


async def _select_active_token_only(
    session: AsyncSession, plaintext: str
) -> PasswordResetToken | None:
    """Find the still-live reset row matching ``plaintext``, or ``None``.

    Pre-filters by the indexed ``lookup_key`` (a non-secret SHA-256
    prefix of the plaintext) so the SQL hits at most a handful of rows
    even at large user counts.  The bcrypt verify is still the security
    gate -- the lookup_key is a deterministic hash, not a secret, and
    even a 1-in-quintillion collision on the prefix is filtered out by
    the constant-time bcrypt comparison.
    """
    now = datetime.now(UTC)
    result = await session.execute(
        select(PasswordResetToken).where(
            PasswordResetToken.lookup_key == _make_lookup_key(plaintext),
            col(PasswordResetToken.used_at).is_(None),
            col(PasswordResetToken.cancelled_at).is_(None),
            PasswordResetToken.expires_at > now,
        )
    )
    # ``.first()`` rather than iterating: with a 64-bit lookup_key
    # collision odds are 1-in-18-quintillion, so the result set is
    # effectively size-zero or size-one.  On the astronomical-collision
    # case bcrypt rejects the row and confirm 400s -- the user simply
    # re-requests a reset.  No security loss; cleaner than a for loop
    # that almost never iterates.
    row = result.scalars().first()
    if row is None or not await _verify_reset_token(plaintext, row.token_hash):
        return None
    return row


async def _cancel_token_for_disabled_user(
    session: AsyncSession,
    token_row: PasswordResetToken,
    user_row: User | None,
) -> None:
    """Auto-cancel a reset token whose owning user is gone / disabled.

    Without this the row would linger as ``active`` for the full
    30-minute TTL even though confirm refuses it -- consuming the
    per-user cap and going untraced in the audit log.  Cancelling
    here closes the window and emits the correlated ``user_disabled``
    reason so the operator trail does not go cold.
    """
    # Single ``now`` so the column stamp and the audit log line carry
    # exactly the same timestamp -- avoids confusing microsecond drift
    # in ops dashboards correlating row state with log lines.
    now = datetime.now(UTC)
    token_row.cancelled_at = now
    session.add(token_row)
    await session.commit()
    fingerprint_email = user_row.email if user_row is not None else ""
    logger.info(
        "password_reset_event",
        extra={
            "action": "confirm_rejected_user_disabled",
            "email_fingerprint": _email_log_fingerprint(fingerprint_email),
            "timestamp": now.isoformat(),
        },
    )


async def _select_active_token_for_email(
    session: AsyncSession, plaintext: str
) -> tuple[PasswordResetToken, User] | None:
    """Find the (token, user) pair matching the supplied plaintext, or ``None``.

    If the token is real but the owning user has been soft-deleted /
    disabled (or vanished entirely), the token is auto-cancelled and
    a ``confirm_rejected_user_disabled`` audit line is emitted before
    we return ``None``.  Caller still sees the same generic
    ``invalid_or_expired_token`` response -- the disabled-user state
    is server-side audit data only.
    """
    token_row = await _select_active_token_only(session, plaintext)
    if token_row is None:
        return None
    user_row = await session.get(User, token_row.user_id)
    if user_row is None or user_row.deleted_at is not None or not user_row.is_active:
        await _cancel_token_for_disabled_user(session, token_row, user_row)
        return None
    return token_row, user_row


async def _reject_if_password_reuse(user: User, new_password: str) -> None:
    """Reject reuse of the current password (SPEC R10)."""
    if await _verify_password(new_password, user.password_hash):
        raise bad_request("password_unchanged")


async def _clear_recent_failed_attempts(session: AsyncSession, email: str) -> None:
    """Clear the rolling lockout window after a successful reset (SPEC R6).

    The user has proven identity via email possession, so any
    accumulated failed-login attempts (which fed the ``MAX_FAILED_ATTEMPTS``
    lockout) should not block them from logging in with the freshly
    set password.  Deletes only rows inside the active lockout window
    so older audit history is preserved.
    """
    cutoff = datetime.now(UTC) - LOCKOUT_DURATION
    result = await session.execute(
        select(LoginAttempt).where(
            LoginAttempt.email == email,
            LoginAttempt.created_at >= cutoff,
            col(LoginAttempt.success).is_(False),
        )
    )
    for row in result.scalars().all():
        await session.delete(row)


async def _apply_reset_to_user(
    session: AsyncSession,
    user: User,
    token_row: PasswordResetToken,
    new_password_hash: str,
) -> None:
    """Persist the new password hash, mark token used, advance ``password_changed_at``.

    Also drops any Workshop link. A reset signs out everywhere, and somebody who
    got into the account could have linked a Workshop account of their own; it
    would otherwise go on opening the account afterwards. The person can link
    theirs again in Settings.

    Takes a pre-computed bcrypt digest so the caller can hash the
    plaintext exactly once (the previous shape hashed twice -- one
    upfront validation throwaway, one inside this helper -- doubling
    the bcrypt budget on every confirm).

    The committed ``user`` remains usable because this service's session factory
    sets ``expire_on_commit=False``.  Do not refresh it here: a refresh would
    immediately check out another pooled connection and hold it across the
    best-effort notification email the caller sends next.
    """
    # Single ``now`` so the JWT-revocation floor and the token's
    # consumed-at stamp are exactly identical -- avoids confusing
    # microsecond drift in audit dashboards.
    now = datetime.now(UTC)
    user.password_hash = new_password_hash
    user.password_changed_at = now
    token_row.used_at = now
    session.add(user)
    session.add(token_row)
    if user.id is not None:
        await forget_workshop_links(session, user.id)
    await _clear_recent_failed_attempts(session, user.email)
    await session.commit()


@router.post("/password-reset/confirm", response_model=AuthResponse)
@limiter.limit("5/hour")
async def confirm_password_reset(
    request: Request,
    payload: PasswordResetConfirm,
    session: Annotated[AsyncSession, Depends(get_session)],
    sender: Annotated[EmailSender, Depends(get_email_sender)],
) -> AuthResponse:
    """Set a new password from a valid reset token; logs the user in.

    On success the SPEC R7 ``password_changed_at`` column is advanced
    so every outstanding JWT for this user becomes invalid (their
    ``iat`` will predate the new floor).  The post-confirm out-of-band
    notification (R8) is sent best-effort -- failure does not roll
    back the reset.
    """
    found = await _select_active_token_for_email(session, payload.token)
    if found is None:
        # Spend the cost-12 password-verify budget that the success
        # branch's ``_reject_if_password_reuse`` will spend, so the
        # invalid-token vs. valid-token-with-password-reuse paths
        # cannot be timing-distinguished.  The user's stored hash is
        # cost-12 so the dummy must match that cost; the cost-10
        # ``_consume_dummy_bcrypt`` is too fast to mask the verify.
        await _consume_dummy_password_verify()
        _log_reset_event("confirm_rejected", "", request)
        raise bad_request("invalid_or_expired_token")
    token_row, user = found
    await _reject_if_password_reuse(user, payload.new_password)
    # Hash the new password only AFTER the token is validated -- bcrypt
    # is the most expensive operation in this handler (~250 ms cost-12),
    # so deferring saves the cost on the (expected-common) invalid-token
    # path.
    try:
        new_password_hash = await _hash_password(payload.new_password)
    except ValueError as exc:
        raise bad_request("password_too_long") from exc
    await _apply_reset_to_user(session, user, token_row, new_password_hash)
    if user.id is None:
        msg = "User missing ID after reset commit"
        raise RuntimeError(msg)
    await _send_change_notification_safely(sender, user.email)
    _log_reset_event("confirmed", user.email, request)
    new_token, _ = _create_token(user.id)
    return AuthResponse(token=new_token, user_id=user.id, timezone=user.timezone)


@router.post("/password-reset/cancel", status_code=status.HTTP_204_NO_CONTENT)
@limiter.limit("10/hour")
async def cancel_password_reset(
    request: Request,
    payload: PasswordResetCancel,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Mark a still-live reset token as cancelled.

    Possession of the token is the only auth -- the same trust model
    as confirm.  Returns 204 on both hit and miss so the endpoint is
    safe to embed in an email link without leaking whether the link
    is live.

    On the hit path we look up the owning user so the audit log line
    carries the same email fingerprint as ``request`` and ``confirmed``
    -- the runbook's symptom table tells operators to grep by
    fingerprint when investigating "this wasn't me" reports, and an
    empty string would render that flow useless.  The miss path
    (``cancel_noop``) has no user to look up -- the token was never
    valid -- so the empty fingerprint is correct there.
    """
    row = await _select_active_token_only(session, payload.token)
    if row is None:
        _log_reset_event("cancel_noop", "", request)
        return
    row.cancelled_at = datetime.now(UTC)
    session.add(row)
    user = await session.get(User, row.user_id)
    cancelled_email = user.email if user is not None else ""
    await session.commit()
    _log_reset_event("cancelled", cancelled_email, request)


# ---------------------------------------------------------------------------
# Social sign-in (Google / Apple OIDC)
# ---------------------------------------------------------------------------

# Ceiling on the submitted ``id_token``.  Real provider id_tokens run well under
# 2 KB; the cap exists so an over-length body is rejected by Pydantic *before*
# any JWKS lookup is attempted, denying an attacker a free way to drive
# outbound key fetches (and CPU) with garbage.
_MAX_ID_TOKEN_LENGTH = 4096

# Entropy for the unusable password minted behind a social account.  32 bytes
# encodes to a 43-character URL-safe string (256 bits) -- comfortably inside
# bcrypt's 72-byte input window and never shown to anyone, so no password can
# ever authenticate the row.
_SOCIAL_PASSWORD_BYTES = 32

# The two client-visible details of the OAuth ladder.  401 is spent *only* on
# "this token failed cryptographic verification"; every other refusal collapses
# onto the single 409 below.  Keep both immutable and never interpolate:
# byte-identical rejections are what stop the endpoint being an oracle for
# which accounts exist, which are banned, and which license keys are real.
_DETAIL_INVALID_OAUTH_TOKEN = "invalid_oauth_token"  # noqa: S105  # nosec B105  # pragma: allowlist secret
_DETAIL_NEEDS_LICENSE = "needs_license"

# Server-side-only reason codes for the OAuth audit trail.  These carry the
# distinctions the wire response deliberately refuses to make.
_REASON_OAUTH_INVALID_TOKEN = "oauth_invalid_token"  # noqa: S105  # nosec B105  # pragma: allowlist secret
_REASON_OAUTH_LOGIN = "oauth_login"
_REASON_OAUTH_LINKED = "oauth_linked"
_REASON_OAUTH_SIGNUP = "oauth_signup"
_REASON_OAUTH_NEEDS_LICENSE = "oauth_needs_license"
_REASON_OAUTH_ACCOUNT_GATED = "oauth_account_gated"
_REASON_OAUTH_LINK_CONFLICT = "oauth_link_conflict"

# Single log event name so an operator greps one string and filters by
# ``reason_code``.
_OAUTH_LOG_EVENT = "oauth_signin"

# What a provider adapter contributes to the ladder: turn a raw ``id_token``
# into verified claims, or raise ``OIDCTokenError``.  Narrowing the seam to one
# callable is what keeps "one resolution ladder, two thin adapters" true.
_OIDCVerifier = Callable[[str], Awaitable[OIDCIdentity]]


@dataclass(frozen=True)
class _OAuthAttempt:
    """One social sign-in in flight: who vouched, for whom, under what name.

    Bundled rather than passed as three more arguments down every rung so the
    ladder stays provider-agnostic without any rung growing an argument list
    nobody can read.

    ``display_name`` is the *proposed* name, and only the rung that creates a
    brand-new row ever reads it.  Google supplies it from the verified ``name``
    claim, Apple from the request body -- and for both the write is once-only,
    so no later sign-in can rename an account that already exists.
    """

    provider: AuthProvider
    claims: OIDCIdentity
    display_name: str | None


class OAuthSignInRequest(BaseModel):
    """What every social sign-in carries -- an ``id_token``, plus first-run extras.

    ``id_token`` carries an explicit ``_MAX_ID_TOKEN_LENGTH`` bound for the
    same reason ``AuthRequest.password`` carries one: without it an unbounded
    string reaches the verifier, and each attempt can cost a signing-key
    lookup.  The bound rejects abuse at the schema layer, before any of that
    work happens.

    ``license_key`` is optional because most sign-ins are logins or links to an
    already-paid account; it is only consulted on the rung that would create a
    brand-new account, which stays license-gated exactly like ``/auth/signup``.

    ``timezone`` mirrors :class:`SignupRequest`: validated at the trust
    boundary so a malformed IANA string is a 422 rather than a permanently
    stored bad value, and omitting it keeps the column at ``"UTC"``.

    Shared as a base class rather than copied per provider so a bound added
    here can never be added to one provider's route and forgotten on another's.
    """

    id_token: str = Field(min_length=1, max_length=_MAX_ID_TOKEN_LENGTH)
    license_key: str | None = Field(default=None, max_length=_MAX_LICENSE_KEY_LENGTH)
    timezone: str = DEFAULT_USER_TIMEZONE

    @field_validator("timezone", mode="before")
    @classmethod
    def _validate_timezone(cls, value: object) -> str:
        """Reject malformed IANA strings before they reach the DB."""
        return normalize_timezone(value, DEFAULT_USER_TIMEZONE)


class GoogleOAuthRequest(OAuthSignInRequest):
    """Google sign-in payload -- the shared shape, unchanged.

    Google puts the user's name in the ``id_token`` itself, so there is nothing
    for the client to add: everything the create rung needs arrives inside the
    verified claims.
    """


class AppleOAuthRequest(OAuthSignInRequest):
    """Apple sign-in payload -- the shared shape plus the one-shot ``full_name``.

    Apple never puts the name in the token.  It is handed to the client once,
    during the very first authorization, and never sent again -- so the client
    forwards it here or it is lost.  That also makes it the one field on this
    route the provider has *not* vouched for, which is why the ladder consults
    it only when creating a brand-new row: a later request carrying a different
    name can never relabel an account that already exists.

    Blank (or whitespace-only) means "no name", not an empty name, so the
    column stays ``NULL`` and every reader's fallback keeps working.  The
    length bound matches the column's, so an over-long name is a 422 here
    rather than a truncating write or a 500 from mid-transaction.
    """

    full_name: str | None = Field(default=None, max_length=DISPLAY_NAME_MAX_LENGTH)

    @field_validator("full_name")
    @classmethod
    def _normalize_full_name(cls, value: str | None) -> str | None:
        """Trim surrounding whitespace and treat a blank result as absent."""
        if value is None:
            return None
        return value.strip() or None


def _log_oauth(reason_code: str, email: str | None = None) -> None:
    """Emit one OAuth audit line, carrying no user-supplied material.

    The email is reduced to the same non-reversible fingerprint every other
    auth log line uses, and the ``id_token`` is never passed in at all -- it is
    a replayable credential, so a single leaked log line would be a working
    session for whoever reads the log.
    """
    extra: dict[str, object] = {"reason_code": reason_code}
    if email:
        extra["email_fingerprint"] = _email_log_fingerprint(email)
    logger.info(_OAUTH_LOG_EVENT, extra=extra)


async def _needs_license_conflict(email: str | None) -> HTTPException:
    """Build the one refusal every OAuth path that is not a bad token shares.

    A brand-new email without a license, an invalid license under the hourly
    cap, an unverified address colliding with an existing account, a token with
    no email at all, and an account an operator has disabled or deleted all
    end here and receive the *same bytes*: same status, same body, same
    length.  Any variation between them would tell an unauthenticated caller
    which accounts exist and which are banned, so the detail is a constant and
    nothing is ever interpolated into it.

    The dummy bcrypt verify matches the cost of the account-creating path, so
    the dominant CPU cost is the same whichever refusal fired.  That parity is
    deliberately not claimed for wall-clock time: a refusal that reached the
    license check has paid an outbound Gumroad round trip that a refusal
    resolved from the database alone has not.  Closing that gap would mean
    calling Gumroad on every sign-in, including the ordinary logins that need
    no license at all, and the residual it leaves is narrow -- only the holder
    of a provider-verified token for an address can reach those rungs, so the
    most the timing distinguishes is the state of an account whose mailbox the
    caller already controls.

    Returned rather than raised so every call site reads ``raise await
    _needs_license_conflict(...)`` -- the ``raise`` stays visible at the point
    of refusal instead of hiding inside a helper.
    """
    await _consume_dummy_password_verify()
    _log_oauth(_REASON_OAUTH_NEEDS_LICENSE, email)
    return conflict(_DETAIL_NEEDS_LICENSE)


async def _gated_account_conflict(email: str | None) -> HTTPException:
    """Record that the refusal was a gated account, then build the generic 409.

    The distinction exists only in the log: an operator investigating a
    disabled account needs to see ``oauth_account_gated``, while the caller
    must not be able to tell it apart from "we have never heard of you".
    """
    _log_oauth(_REASON_OAUTH_ACCOUNT_GATED, email)
    return await _needs_license_conflict(email)


async def _verify_oauth_identity(id_token: str, verifier: _OIDCVerifier) -> OIDCIdentity:
    """Verify the submitted ``id_token``, or raise the only 401 this route uses.

    401 is reserved *exclusively* for "the token itself did not verify", which
    is a statement about the token and reveals nothing about any account.
    ``from None`` severs the chain so the raw token inside the verifier's error
    context cannot surface in a traceback or a 500 body.

    The provider's verifier is injected rather than chosen here so every
    provider inherits this exact refusal -- same status, same detail, same log
    line -- instead of each route growing its own near-copy of it.
    """
    try:
        return await verifier(id_token)
    except OIDCTokenError:
        _log_oauth(_REASON_OAUTH_INVALID_TOKEN)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=_DETAIL_INVALID_OAUTH_TOKEN,
        ) from None


def _require_user_id(user: User) -> int:
    """Return a committed user's primary key, refusing to continue without one."""
    if user.id is None:
        msg = "User ID unexpectedly None after database commit"
        raise RuntimeError(msg)
    return user.id


def _auth_response_for(user: User) -> AuthResponse:
    """Mint a session token for ``user`` in the standard auth-response shape."""
    user_id = _require_user_id(user)
    token, _ = _create_token(user_id)
    return AuthResponse(token=token, user_id=user_id, timezone=user.timezone)


async def open_account(session: AsyncSession, user_id: int) -> AuthResponse | None:
    """Start a session on ``user_id`` for a caller already proven to own it.

    ``None`` for an account that is gone, disabled or deleted. This judges the
    account and never the caller: whoever calls it has done that.
    """
    user = await session.get(User, user_id)
    if user is None or _user_state_reject_reason(user) is not None:
        return None
    return _auth_response_for(user)


def _linkable_email(claims: OIDCIdentity) -> str | None:
    """Return the normalized address an identity may link or create with.

    Only a provider-verified email qualifies.  An unverified address is the
    account-takeover vector this endpoint exists to close -- anyone can put
    someone else's address on an account at most providers -- so it neither
    links to an existing account nor creates a new one, no matter what else
    the request carries.
    """
    if not claims.email_verified or claims.email is None:
        return None
    return claims.email.strip().lower()


async def _find_identity(
    session: AsyncSession,
    provider: AuthProvider,
    subject: str,
) -> AuthIdentity | None:
    """Return the stored ``provider`` link for ``subject``, or ``None``.

    Keyed on the provider subject rather than the email because a subject is
    the only identifier a provider promises never to reassign -- and scoped by
    provider because subjects are only unique within one, so an unscoped lookup
    would let a collision across providers resolve to the wrong account.
    """
    result = await session.execute(
        select(AuthIdentity).where(
            AuthIdentity.provider == provider,
            AuthIdentity.subject == subject,
        )
    )
    return result.scalars().first()


async def _find_user_by_email(session: AsyncSession, email: str) -> User | None:
    """Case-insensitively find the account owning ``email``.

    Compares on ``lower(email)`` rather than trusting stored casing so a legacy
    row written before the normalizing boundary landed still matches.
    """
    result = await session.execute(select(User).where(func.lower(col(User.email)) == email))
    return result.scalars().first()


async def _insert_identity(
    session: AsyncSession,
    provider: AuthProvider,
    user_id: int,
    subject: str,
    email: str,
) -> bool:
    """Persist the provider link; ``False`` when a concurrent caller won it.

    The ``(provider, subject)`` unique constraint is what makes the race safe:
    the loser rolls back and re-resolves against the row the winner wrote, and
    because both were resolving the same subject they converge on the same
    account.

    ``email_at_link_time`` records the verified address that authorised the
    link.  ``User.email_verified`` is deliberately left alone -- that column
    belongs to the (unbuilt) email-verification flow, and setting it from a
    provider claim would silently satisfy a gate it was never meant to satisfy.
    """
    session.add(
        AuthIdentity(
            user_id=user_id,
            provider=provider,
            subject=subject,
            email_at_link_time=email,
        )
    )
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return False
    return True


async def _login_via_identity(
    session: AsyncSession,
    identity: AuthIdentity,
    email: str | None,
) -> AuthResponse:
    """Mint a token for an already-linked identity, or take the generic exit.

    A link whose account has been soft-disabled, soft-deleted, or hard-deleted
    is refused with the same 409 an unknown caller gets.  Spending the 401 here
    would confirm to any holder of a valid provider token that the identity it
    names is attached to a banned Adepthood account.
    """
    user = await session.get(User, identity.user_id)
    if user is None or _user_state_reject_reason(user) is not None:
        raise await _gated_account_conflict(email)
    _log_oauth(_REASON_OAUTH_LOGIN, email)
    return _auth_response_for(user)


async def _link_or_relogin(
    session: AsyncSession,
    attempt: _OAuthAttempt,
    user: User,
    email: str,
) -> AuthResponse:
    """Attach a first provider link to ``user``, re-resolving once if a racer won.

    The account already exists, so ``attempt.display_name`` is deliberately not
    consulted: the name on that row (or its deliberate absence) belongs to its
    owner, and letting a sign-in overwrite it would make this route a rename
    endpoint for anyone holding a valid token.
    """
    subject = attempt.claims.subject
    if await _insert_identity(session, attempt.provider, _require_user_id(user), subject, email):
        _log_oauth(_REASON_OAUTH_LINKED, email)
        return _auth_response_for(user)
    identity = await _find_identity(session, attempt.provider, subject)
    if identity is None:
        raise await _needs_license_conflict(email)
    return await _login_via_identity(session, identity, email)


async def _resolve_existing_account(
    session: AsyncSession,
    attempt: _OAuthAttempt,
) -> AuthResponse | None:
    """Walk the two rungs that need no license: stored link, then verified email.

    Returns ``None`` when neither rung matched, which hands the caller down to
    the license-gated creation rung.  Anything that matched but must not
    proceed (a disabled or deleted account) never returns at all -- it raises
    the generic refusal from inside.
    """
    claims = attempt.claims
    identity = await _find_identity(session, attempt.provider, claims.subject)
    if identity is not None:
        return await _login_via_identity(session, identity, claims.email)
    email = _linkable_email(claims)
    if email is None:
        return None
    user = await _find_user_by_email(session, email)
    if user is None:
        return None
    if _user_state_reject_reason(user) is not None:
        raise await _gated_account_conflict(email)
    return await _link_or_relogin(session, attempt, user, email)


async def _count_invalid_license_attempt(request: Request, license_key: str | None) -> None:
    """Charge a failed non-blank key against the hourly cap for this client.

    Without this the OAuth route would be a free bypass of the brute-force
    throttle ``/auth/signup`` enforces: an attacker could grind license keys
    here at the per-minute rate forever.  A blank key never reached Gumroad and
    is not a guess, so it is not counted.

    This runs after the verify, so the 429 it raises is the concurrency
    backstop behind ``_reject_if_license_cap_exhausted``, not a duplicate of
    it: concurrent requests can both clear a non-consuming peek on the last
    unit of budget, and whichever ``hit`` comes back False must still refuse.
    """
    if not (license_key or "").strip():
        return
    if record_invalid_license_attempt(client_throttle_key(request)):
        return
    raise HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=_DETAIL_TOO_MANY_LICENSE_ATTEMPTS,
    )


async def _verify_oauth_license(
    request: Request,
    session: AsyncSession,
    email: str,
    license_key: str | None,
) -> GumroadPurchase:
    """Verify the APTITUDE license backing a brand-new social account.

    Anything short of VERIFIED lands on the generic 409 -- a missing key, a
    wrong key, and a valid key another account has already redeemed are
    indistinguishable on the wire, and the last two charge the same hourly
    cap.  The purchase email is not compared with ``email``: a Hide My Email
    address or a gift recipient's own address is as good as the buyer's (ADR
    0008).  ``email`` is used only to fingerprint the refusal log line.  A
    Gumroad outage fails closed with 503 before any row is written; ``from
    None`` severs the chain so the caught error's request body (which carries
    the license key) is unreachable via ``__cause__``.

    The hourly cap is consulted before the verify, so a client that has spent
    its budget here is refused with 429 without Gumroad being contacted; the
    consuming charge and its backstop stay after the failed verify.
    """
    await _reject_if_license_cap_exhausted(request, license_key)
    try:
        check = await verify_aptitude_license(license_key)
    except GumroadUnavailableError:
        raise service_unavailable(_DETAIL_LICENSE_UNAVAILABLE) from None
    if (
        check.outcome is LicenseOutcome.VERIFIED
        and check.purchase is not None
        and not await new_claim_refused(session, check.purchase.sale_id)
    ):
        return check.purchase
    await _count_invalid_license_attempt(request, license_key)
    raise await _needs_license_conflict(email)


async def _insert_social_user(
    session: AsyncSession,
    email: str,
    timezone: str,
    display_name: str | None,
    purchase: GumroadPurchase,
) -> User | _CreationRefusal:
    """Create the licensed account behind a social sign-in, or say why not.

    The stored hash is a fresh 256-bit random run through the same bcrypt cost
    the password flow uses.  That satisfies the NOT NULL hash contract while
    guaranteeing no password can ever authenticate the row, and it keeps the
    creation path's timing indistinguishable from an ordinary signup.

    ``display_name`` is written here and only here.  Apple hands the name over
    exactly once, on the first authorization, so this insert is the sole
    opportunity to keep it.  The row, its licence binding and its entitlement
    land through :func:`_create_licensed_account`, exactly as a password
    signup's do.
    """
    password_hash = await _hash_password(secrets.token_urlsafe(_SOCIAL_PASSWORD_BYTES))
    user = User(
        email=email,
        password_hash=password_hash,
        timezone=timezone,
        display_name=display_name,
    )
    return await _create_licensed_account(
        session, user, purchase, reason_code=REASON_SIGNUP_REDEMPTION
    )


async def _reresolve_after_create_race(
    session: AsyncSession,
    attempt: _OAuthAttempt,
) -> AuthResponse:
    """Re-walk the login / link rungs once after losing the account-create race.

    The winner has now committed the account this request was about to create,
    so the same two rungs that ran a moment ago resolve to it.  Bounded to one
    retry: a second miss means something other than a race, and the generic
    refusal is the honest answer.
    """
    resolved = await _resolve_existing_account(session, attempt)
    if resolved is None:
        raise await _needs_license_conflict(attempt.claims.email)
    return resolved


async def _create_oauth_account(
    request: Request,
    session: AsyncSession,
    payload: OAuthSignInRequest,
    attempt: _OAuthAttempt,
    email: str,
) -> AuthResponse:
    """Create the license-verified account, claim the licence, and link the identity.

    The license is verified before any row is written (verify-then-create); the
    account, its binding and its entitlement then land in one transaction, and
    any token pack bought under the same address before this sign-in is swept
    into the new wallet, exactly as ``/auth/signup`` does.  A refused creation
    re-walks the ladder once, whose miss is the same generic 409 every other
    refusal returns; only a lost licence race is charged against the
    invalid-license cap, a lost email race being an ordinary retry.

    The identity link is written last, and the response is built before it, so
    that losing the link race (a concurrent caller resolved the same subject
    against the account we just created) rolls back only that insert.  Reading
    an ORM attribute after that rollback would be a lazy load outside the
    greenlet; the racer's row points at the same account anyway.
    """
    purchase = await _verify_oauth_license(request, session, email, payload.license_key)
    created = await _insert_social_user(
        session, email, payload.timezone, attempt.display_name, purchase
    )
    if isinstance(created, _CreationRefusal):
        # Only a lost licence race is a guess worth charging; a lost email race
        # re-walks the ladder and, as a rule, logs into the winner's account.
        if created is _CreationRefusal.LICENSE_BOUND:
            await _count_invalid_license_attempt(request, payload.license_key)
        return await _reresolve_after_create_race(session, attempt)
    user = created
    await claim_token_pack_sales(session, user)
    response = _auth_response_for(user)
    if not await _insert_identity(
        session, attempt.provider, response.user_id, attempt.claims.subject, email
    ):
        # Expected only when a racer linked this subject to the account we just
        # created, which leaves the caller signed in to the right account
        # anyway.  Logged rather than ignored so that an integrity failure with
        # some other cause is visible instead of silently looking like a login.
        _log_oauth(_REASON_OAUTH_LINK_CONFLICT, email)
    _log_oauth(_REASON_OAUTH_SIGNUP, email)
    return response


async def _resolve_oauth_user(
    request: Request,
    session: AsyncSession,
    payload: OAuthSignInRequest,
    attempt: _OAuthAttempt,
) -> AuthResponse:
    """Walk the three rungs below verification: log in, link, or create.

    Every provider shares this ladder verbatim.  That is the security property,
    not just a tidiness one: the moment a provider gets its own copy, the two
    drift, and a divergence in which refusals collapse onto the single 409
    reopens the account-enumeration oracle on whichever route drifted.

    The two existing-account lookups autobegin a read transaction.  On the
    create rung, release it before the third-party licence check; account and
    identity creation happen only after that check and retain their existing
    race handling and commit boundaries.
    """
    resolved = await _resolve_existing_account(session, attempt)
    if resolved is not None:
        return resolved
    email = _linkable_email(attempt.claims)
    if email is None:
        raise await _needs_license_conflict(attempt.claims.email)
    await session.commit()
    return await _create_oauth_account(request, session, payload, attempt, email)


@router.post("/oauth/google", response_model=AuthResponse)
@limiter.limit("5/minute")
async def google_oauth_signin(
    request: Request,
    payload: GoogleOAuthRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    """Sign in (or, with a license, sign up) with a Google ``id_token``.

    Four rungs, tried in order, and exactly two possible refusals:

    1. The token is verified against Google's published keys.  Failure is the
       only 401 this route emits, and it writes nothing.
    2. A stored ``(google, subject)`` link logs its account straight in.
    3. Otherwise a *verified* provider email links onto the account that
       already owns it.  An unverified email never links -- that is the
       account-takeover vector.
    4. Otherwise a verified email plus a valid APTITUDE license creates the
       account, exactly as ``/auth/signup`` would.

    Everything else -- no license, a bad license, an unverified address, a
    token with no email, a disabled or deleted account -- is one 409 with
    identical bytes, so the endpoint answers no questions about which accounts
    exist or which are gated.  See :func:`_needs_license_conflict` for the one
    dimension along which that parity is bounded rather than absolute.

    Google puts the display name in the token, so the name a new account is
    created under comes from the verified claims rather than from anything the
    client chose to send.
    """
    claims = await _verify_oauth_identity(payload.id_token, verify_google_id_token)
    attempt = _OAuthAttempt(
        provider=AuthProvider.GOOGLE,
        claims=claims,
        display_name=claims.name,
    )
    return await _resolve_oauth_user(request, session, payload, attempt)


@router.post("/oauth/apple", response_model=AuthResponse)
@limiter.limit("5/minute")
async def apple_oauth_signin(
    request: Request,
    payload: AppleOAuthRequest,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    """Sign in (or, with a license, sign up) with an Apple ``id_token``.

    The same four rungs as :func:`google_oauth_signin`, on the same shared
    ladder, with the same two possible refusals -- deliberately, so neither
    route can become an enumeration oracle the other is not.

    Two things are Apple-shaped, and both are handled outside this function:
    ``email`` arrives only on the very first authorization (so rung 2 keys on
    the stored subject, which every later token still carries), and the user's
    name is never in the token at all.  ``full_name`` from the request body
    fills that gap, and because it is the one unvouched-for field on the route
    it is read only by the rung that creates a brand-new row.
    """
    claims = await _verify_oauth_identity(payload.id_token, verify_apple_id_token)
    attempt = _OAuthAttempt(
        provider=AuthProvider.APPLE,
        claims=claims,
        display_name=payload.full_name,
    )
    return await _resolve_oauth_user(request, session, payload, attempt)
