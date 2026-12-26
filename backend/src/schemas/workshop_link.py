"""Request and response shapes for linking a Workshop account (ADR 0016)."""

from __future__ import annotations

from pydantic import BaseModel, Field

# Mirrors ``services.clerk_sessions``' own ceiling, so an over-length value is
# refused by the schema before anything parses it.
_SESSION_TOKEN_MAX_LENGTH = 4096


class WorkshopLinkRequest(BaseModel):
    """Body for ``POST /auth/workshop-link``: proof of a current Workshop sign-in.

    The proof travels in the body because the ``Authorization`` header carries
    the other half: the Adepthood session of the account to link.
    """

    session_token: str = Field(min_length=1, max_length=_SESSION_TOKEN_MAX_LENGTH)


class WorkshopLinkStatus(BaseModel):
    """Answer for ``GET /auth/workshop-link``.

    ``available`` is whether this deployment accepts Workshop accounts at all;
    where it is false there is nothing to show. The Clerk user id is never sent:
    the app has no use for it.
    """

    available: bool
    linked: bool
