"""Sign in to Adepthood with a linked Workshop account (ADR 0016).

The person signs in on the Workshop's own page and comes back with a one-time
code. This trades it, learns which Clerk user it stands for, and opens the
Adepthood account that person linked in Settings.

The link is the only thing that says whose account it is. Anybody can make a
Workshop account under any address, so an address never matches one here, and an
unlinked person is told to link rather than given a new account: making accounts
belongs to a later phase, behind the licence.

What comes back is Adepthood's own session, as after a password. A bare Workshop
session is not accepted for it: that would turn sixty seconds into thirty days.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import Depends, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from error_responses import build_router
from errors import bad_request, conflict
from rate_limit import limiter
from routers.auth import AuthResponse, open_account
from schemas.workshop_link import WorkshopSignIn, WorkshopSignInOffer, WorkshopSignInStatus
from services.clerk_sessions import ClerkSessionError
from services.clerk_sign_in import SignInProof, finish_sign_in, sign_in_offer
from services.workshop_link import find_linked_user_id

logger = logging.getLogger(__name__)

router = build_router(
    prefix="/auth/workshop-sign-in",
    tags=["auth"],
    extra_statuses=(status.HTTP_409_CONFLICT,),
)


@router.get("", response_model=WorkshopSignInStatus)
async def read_workshop_sign_in() -> WorkshopSignInStatus:
    """Say how to start, for a log-in screen where nobody is signed in yet."""
    offer = sign_in_offer()
    return WorkshopSignInStatus(
        sign_in=offer
        and WorkshopSignInOffer(
            authorization_endpoint=offer.authorization_endpoint, client_id=offer.client_id
        )
    )


@router.post("", response_model=AuthResponse)
@limiter.limit("5/minute")
async def sign_in_with_workshop(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    payload: WorkshopSignIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> AuthResponse:
    """Open the account linked to whoever finished signing in at the Workshop.

    The code is traded before the first query, because that waits on Clerk and no
    pooled connection should wait with it. Two refusals: the sign-in did not check
    out, or it did and opens nothing here. An account that was closed answers as
    one never linked; only the log tells them apart.
    """
    try:
        workshop_user_id = await finish_sign_in(SignInProof(**payload.model_dump()))
    except ClerkSessionError:
        raise bad_request("workshop_sign_in_failed") from None
    user_id = await find_linked_user_id(session, workshop_user_id)
    opened = None if user_id is None else await open_account(session, user_id)
    if opened is None:
        outcome = "not_linked" if user_id is None else "account_closed"
        logger.info("workshop_sign_in", extra={"user_id": user_id, "outcome": outcome})
        raise conflict("workshop_sign_in_not_linked")
    logger.info("workshop_sign_in", extra={"user_id": user_id, "outcome": "signed_in"})
    return opened
