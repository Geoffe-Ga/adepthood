"""Link and unlink a Workshop account (ADR 0016), off unless Clerk is configured.

Linking takes two proofs in one request: the Adepthood session in the
``Authorization`` header says which account, and the Workshop session in the
body says which Clerk user. A Workshop session cannot stand in for the first,
so a link is always made by somebody signed in to Adepthood itself.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import Depends, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from error_responses import build_router
from errors import bad_request, conflict, not_found
from rate_limit import limiter
from routers.auth import get_adepthood_session_user, get_current_user
from schemas.workshop_link import WorkshopLinkRequest, WorkshopLinkStatus
from services.clerk_sessions import (
    ClerkSession,
    ClerkSessionError,
    clerk_sessions_enabled,
    verify_clerk_session,
)
from services.workshop_link import (
    LinkOutcome,
    has_workshop_link,
    link_workshop_account,
    unlink_workshop_account,
)

logger = logging.getLogger(__name__)

router = build_router(
    prefix="/auth/workshop-link",
    tags=["auth"],
    extra_statuses=(status.HTTP_409_CONFLICT,),
)

_CONFLICTS = {
    LinkOutcome.IN_USE: "workshop_account_in_use",
    LinkOutcome.ALREADY_LINKED: "workshop_account_already_linked",
}


def _require_enabled() -> None:
    """Answer 404 where this deployment does not accept Workshop accounts."""
    if not clerk_sessions_enabled():
        raise not_found("workshop_link")


@router.get("", response_model=WorkshopLinkStatus)
async def read_workshop_link(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> WorkshopLinkStatus:
    """Say whether linking is on offer here, and whether this account is linked."""
    if not clerk_sessions_enabled():
        return WorkshopLinkStatus(available=False, linked=False)
    return WorkshopLinkStatus(available=True, linked=await has_workshop_link(session, user_id))


async def _prove_workshop_session(token: str) -> ClerkSession:
    """Verify the Workshop half, answering a failure with a 400.

    Not a 401: the caller's own session is fine, and the app takes a 401 to mean
    that it has ended.
    """
    try:
        return await verify_clerk_session(token)
    except ClerkSessionError:
        raise bad_request("invalid_workshop_session") from None


@router.post("", status_code=status.HTTP_204_NO_CONTENT)
@limiter.limit("5/minute")
async def create_workshop_link(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    payload: WorkshopLinkRequest,
    user_id: Annotated[int, Depends(get_adepthood_session_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Link the signed-in account to the Workshop account whose session is in the body.

    The session check above opened a transaction. It is closed before the
    Workshop half is verified, because that may wait on Clerk for its keys and
    no pooled connection should wait with it.
    """
    _require_enabled()
    await session.commit()
    workshop = await _prove_workshop_session(payload.session_token)
    outcome = await link_workshop_account(session, user_id, workshop.user_id)
    logger.info("workshop_link", extra={"user_id": user_id, "outcome": outcome.name.lower()})
    if outcome in _CONFLICTS:
        raise conflict(_CONFLICTS[outcome])


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def delete_workshop_link(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Unlink the Workshop account, unless it is the only way this person signs in."""
    _require_enabled()
    if not await unlink_workshop_account(session, user_id):
        raise conflict("only_way_to_sign_in")
    logger.info("workshop_link", extra={"user_id": user_id, "outcome": "unlinked"})
