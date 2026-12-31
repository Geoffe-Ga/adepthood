"""Request and response shapes for linking and signing in with a Workshop account (ADR 0016)."""

from __future__ import annotations

from typing import Self

from pydantic import BaseModel, Field, model_validator

# Mirrors ``services.clerk_sessions``' own ceiling, so an over-length value is
# refused by the schema before anything parses it.
_SESSION_TOKEN_MAX_LENGTH = 4096

# RFC 7636 fixes a verifier's length. The other two are only bounds.
_CODE_MAX_LENGTH = 2048
_VERIFIER_MIN_LENGTH = 43
_VERIFIER_MAX_LENGTH = 128
_REDIRECT_MAX_LENGTH = 512


class WorkshopSignIn(BaseModel):
    """What the app holds when a person comes back from the Workshop's sign-in page."""

    code: str = Field(min_length=1, max_length=_CODE_MAX_LENGTH)
    code_verifier: str = Field(min_length=_VERIFIER_MIN_LENGTH, max_length=_VERIFIER_MAX_LENGTH)
    redirect_uri: str = Field(min_length=1, max_length=_REDIRECT_MAX_LENGTH)


class WorkshopLinkRequest(BaseModel):
    """Body for ``POST /auth/workshop-link``: one proof of who the person is there.

    Either a finished sign-in, which is how the app links, or the token of a
    session the caller already holds. The proof travels in the body because the
    ``Authorization`` header carries the other half: the Adepthood session of
    the account to link.
    """

    sign_in: WorkshopSignIn | None = None
    session_token: str | None = Field(
        default=None, min_length=1, max_length=_SESSION_TOKEN_MAX_LENGTH
    )

    @model_validator(mode="after")
    def _exactly_one_proof(self) -> Self:
        """Two proofs could name two people, so refuse to choose between them."""
        if (self.sign_in is None) == (self.session_token is None):
            msg = "send exactly one of sign_in and session_token"
            raise ValueError(msg)
        return self


class WorkshopSignInOffer(BaseModel):
    """How the app opens the Workshop's sign-in page. Nothing here is a secret."""

    authorization_endpoint: str
    client_id: str


class WorkshopSignInStatus(BaseModel):
    """Answer for ``GET /auth/workshop-sign-in``: how to start, or null where nobody can."""

    sign_in: WorkshopSignInOffer | None


class HabitGoblinPermission(BaseModel):
    """Whether Habit Goblin is on offer here, and whether this person allowed it (#4185)."""

    available: bool
    allowed: bool


class WorkshopLinkStatus(BaseModel):
    """Answer for ``GET /auth/workshop-link``.

    ``available`` is whether this deployment accepts Workshop accounts at all;
    where it is false there is nothing to show. ``sign_in`` is how to start
    linking, and is null where the app has no way to. ``habits`` does not wait for a
    link to say what is on offer, so the app can show the switch as soon as one is
    made. The Clerk user id is never
    sent: the app has no use for it.
    """

    available: bool
    linked: bool
    habits: HabitGoblinPermission
    sign_in: WorkshopSignInOffer | None = None
