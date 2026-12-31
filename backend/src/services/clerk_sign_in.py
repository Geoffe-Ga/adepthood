"""Finish a Workshop (Clerk) sign-in that began in the app (ADR 0016).

The Workshop's session belongs to the Workshop's own web address, so a browser
never hands it to Adepthood, which lives at another. To link an account, or to
sign in with a linked one, the app asks the Workshop directly: it opens Clerk's
sign-in page, and Clerk sends back a one-time code. This module trades that code
for the identity it stands for.

It is the ordinary OAuth code flow for a public client, with PKCE. The app makes
a secret for one attempt, shows Clerk only its hash at the start, and gives the
secret here at the end; a code without it is worth nothing. There is no client
secret, so there is none to keep.

Only the identity is wanted. Clerk's answer may also hold an access token. It is
never read, kept or logged.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any, Final

import httpx
import jwt

from services.clerk_sessions import (
    CLERK_ALGORITHM,
    CLOCK_LEEWAY_SECONDS,
    ClerkRefusal,
    ClerkSessionError,
    configured_issuer,
    names_a_clerk_user,
    published_key,
)

__all__ = [
    "CLERK_OAUTH_CLIENT_ID_ENV_VAR",
    "SignInOffer",
    "SignInProof",
    "finish_sign_in",
    "sign_in_offer",
]

logger = logging.getLogger(__name__)

# The public OAuth application made for Adepthood in Clerk. An identifier, not a
# secret: every browser that starts a sign-in shows it.
CLERK_OAUTH_CLIENT_ID_ENV_VAR = "CLERK_OAUTH_CLIENT_ID"

_AUTHORIZE_PATH: Final = "/oauth/authorize"
_TOKEN_PATH: Final = "/oauth/token"  # noqa: S105  # nosec B105 -- a path, not a credential

# A person is watching a button, so a slow answer is a failed one.
_TIMEOUT: Final = httpx.Timeout(5.0)

# Every claim Clerk's identity token always has. ``aud`` is what says it was made
# for Adepthood and not for some other program the person has connected.
_REQUIRED_CLAIMS: Final = ("aud", "exp", "iat", "iss", "sub")


@dataclass(frozen=True)
class SignInOffer:
    """What the app needs to open the Workshop's sign-in page."""

    authorization_endpoint: str
    client_id: str


@dataclass(frozen=True, repr=False)
class SignInProof:
    """What the app holds when the person comes back.

    ``repr`` is withheld because both halves of a usable code are in here.
    """

    code: str
    code_verifier: str
    redirect_uri: str


@dataclass(frozen=True)
class _Application:
    """Adepthood's own registration with one Clerk instance."""

    issuer: str
    client_id: str


def _application() -> _Application | None:
    """Return the registration, or ``None`` when either half is not configured."""
    issuer = configured_issuer()
    client_id = os.getenv(CLERK_OAUTH_CLIENT_ID_ENV_VAR, "").strip()
    return _Application(issuer, client_id) if issuer and client_id else None


def sign_in_offer() -> SignInOffer | None:
    """Say how to start a Workshop sign-in, or ``None`` where there is no way to."""
    application = _application()
    if application is None:
        return None
    return SignInOffer(
        authorization_endpoint=f"{application.issuer}{_AUTHORIZE_PATH}",
        client_id=application.client_id,
    )


async def _trade(application: _Application, proof: SignInProof) -> str:
    """Trade the code for Clerk's identity token.

    ``from None`` throughout: an ``httpx`` error carries the request, and the
    request carries the code and its verifier.
    """
    form = {
        "grant_type": "authorization_code",
        "client_id": application.client_id,
        "code": proof.code,
        "code_verifier": proof.code_verifier,
        "redirect_uri": proof.redirect_uri,
    }
    try:
        async with httpx.AsyncClient(timeout=_TIMEOUT, follow_redirects=False) as client:
            answer = await client.post(f"{application.issuer}{_TOKEN_PATH}", data=form)
        body = answer.raise_for_status().json()
    except (httpx.HTTPError, ValueError):
        raise ClerkSessionError(ClerkRefusal.CODE_REFUSED) from None
    identity = body.get("id_token") if isinstance(body, dict) else None
    if not isinstance(identity, str):
        raise ClerkSessionError(ClerkRefusal.BAD_IDENTITY)
    return identity


async def _verified_claims(application: _Application, identity: str) -> dict[str, Any]:
    """Check signature, times, issuer and audience, and return the claims."""
    try:
        key = await published_key(application.issuer, jwt.get_unverified_header(identity))
        claims: dict[str, Any] = jwt.decode(
            identity,
            key.key,
            algorithms=[CLERK_ALGORITHM],
            issuer=application.issuer,
            audience=application.client_id,
            leeway=CLOCK_LEEWAY_SECONDS,
            options={"require": list(_REQUIRED_CLAIMS)},
        )
    except jwt.PyJWTError:
        raise ClerkSessionError(ClerkRefusal.BAD_IDENTITY) from None
    return claims


async def _identify(application: _Application, identity: str) -> str:
    """Return the Clerk user the token names, once everything about it checks out.

    ``act`` names somebody else signed in as this person, which Clerk's dashboard
    allows its operators. A session made that way is refused, and so is this.
    """
    claims = await _verified_claims(application, identity)
    proven = claims.get("email_verified", True) is True and "act" not in claims
    if not names_a_clerk_user(claims) or not proven:
        raise ClerkSessionError(ClerkRefusal.BAD_IDENTITY)
    return str(claims["sub"])


async def finish_sign_in(proof: SignInProof) -> str:
    """Trade ``proof`` with Clerk and return the user id it proves.

    Waits on Clerk, so no database connection may be held across the call.

    Raises:
        ClerkSessionError: For every refusal, with one message for all of them.
    """
    application = _application()
    if application is None:
        raise ClerkSessionError(ClerkRefusal.NOT_CONFIGURED)
    try:
        return await _identify(application, await _trade(application, proof))
    except ClerkSessionError as refused:
        logger.info("clerk_sign_in_refused", extra={"reason": refused.kind.value})
        raise
