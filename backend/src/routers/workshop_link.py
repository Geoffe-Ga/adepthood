"""Link and unlink a Workshop account (ADR 0016), off unless Clerk is configured.

Linking takes two proofs in one request: the Adepthood session in the
``Authorization`` header says which account, and the Workshop session in the
body says which Clerk user. A Workshop session cannot stand in for the first,
so a link is always made by somebody signed in to Adepthood itself.

The second proof is a finished Workshop sign-in, or a Workshop session the
caller already holds. The app sends the first: its web address is not the
Workshop's, so no browser would give it the second.

A link says who somebody is and allows nothing. Letting Habit Goblin use one's
habits is a second decision with a route of its own (#4185), and it too takes
Adepthood's own session: a program holding a person's Workshop session cannot
grant itself this. The person can, having signed in here with the Workshop
(``routers.workshop_sign_in``), because that takes them finishing a sign-in made
for Adepthood.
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
from schemas.workshop_link import (
    HabitGoblinPermission,
    WorkshopLinkRequest,
    WorkshopLinkStatus,
    WorkshopSignInOffer,
)
from services.clerk_sessions import (
    ClerkSessionError,
    clerk_sessions_enabled,
    verify_clerk_session,
)
from services.clerk_sign_in import SignInProof, finish_sign_in, sign_in_offer
from services.workshop_assertions import habit_goblin_enabled
from services.workshop_link import (
    LinkOutcome,
    allow_habits,
    habits_allowed,
    has_workshop_link,
    link_workshop_account,
    stop_habits,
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
        nothing = HabitGoblinPermission(available=False, allowed=False)
        return WorkshopLinkStatus(available=False, linked=False, habits=nothing)
    offer = sign_in_offer()
    return WorkshopLinkStatus(
        available=True,
        linked=await has_workshop_link(session, user_id),
        habits=HabitGoblinPermission(
            available=habit_goblin_enabled(), allowed=await habits_allowed(session, user_id)
        ),
        sign_in=offer
        and WorkshopSignInOffer(
            authorization_endpoint=offer.authorization_endpoint, client_id=offer.client_id
        ),
    )


async def _proven_user(payload: WorkshopLinkRequest) -> str:
    """Return the Clerk user the one proof in ``payload`` names."""
    if payload.sign_in is not None:
        return await finish_sign_in(SignInProof(**payload.sign_in.model_dump()))
    return (await verify_clerk_session(payload.session_token or "")).user_id


async def _prove_workshop_user(payload: WorkshopLinkRequest) -> str:
    """Prove the Workshop half, answering a failure with a 400.

    Not a 401: the caller's own session is fine, and the app takes a 401 to mean
    that it has ended.
    """
    try:
        return await _proven_user(payload)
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
    """Link the signed-in account to the Workshop account proven in the body.

    The session check above opened a transaction. It is closed before the
    Workshop half is verified, because that may wait on Clerk and no pooled
    connection should wait with it.
    """
    _require_enabled()
    await session.commit()
    workshop_user_id = await _prove_workshop_user(payload)
    outcome = await link_workshop_account(session, user_id, workshop_user_id)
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


def _require_habit_goblin() -> None:
    """Answer 404 where this deployment does not serve Habit Goblin."""
    if not habit_goblin_enabled():
        raise not_found("habit_goblin")


@router.put("/habits", status_code=status.HTTP_204_NO_CONTENT)
@limiter.limit("20/minute")
async def allow_habit_goblin(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    user_id: Annotated[int, Depends(get_adepthood_session_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Let Habit Goblin see this account's habits and check them off."""
    _require_habit_goblin()
    if not await allow_habits(session, user_id):
        raise conflict("workshop_account_not_linked")
    logger.info("habit_goblin_permission", extra={"user_id": user_id, "outcome": "allowed"})


@router.delete("/habits", status_code=status.HTTP_204_NO_CONTENT)
async def stop_habit_goblin(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Stop Habit Goblin. Its next request is refused, wherever this deployment stands.

    Not refused while Habit Goblin is switched off here: a yes that is still
    stored would count again the day it is switched back on.
    """
    await stop_habits(session, user_id)
    logger.info("habit_goblin_permission", extra={"user_id": user_id, "outcome": "stopped"})
