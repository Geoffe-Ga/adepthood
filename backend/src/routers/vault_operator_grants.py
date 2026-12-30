"""The owner's side of operator access to their vault (#3887).

* ``GET /vault/operator-grants`` -- every grant this account has had, newest
  first, with any operator note verbatim;
* ``POST /vault/operator-grants`` -- "Let support look at my Corpus" for 2, 8
  or 24 hours: opened at once;
* ``POST /vault/operator-grants/standing/approve`` / ``decline`` -- answer an
  operator's pending request;
* ``POST /vault/operator-grants/{grant_id}/stop`` -- "Stop now".

An operator's request is answered as the account's standing grant -- at most
one stands -- so approve and decline take no id at all; ``404`` when none
stands. Stop names the grant it ends, resolved for the caller alone
(:func:`dependencies.ownership.require_owned_operator_grant`): another
account's id is the same 404 a missing one is, and the probe is audited. The
work is :mod:`services.vault_operator_grants`; this module holds HTTP.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from dependencies.ownership import require_owned_operator_grant
from domain.vault_access_log import VaultOperatorReason
from error_responses import build_router
from errors import conflict, not_found
from routers.auth import get_current_user
from schemas.vault_operator_grants import OperatorGrantResponse, SupportAccessRequest
from services.email import EmailSender, get_email_sender
from services.vault_access_copy import REASON_LABELS
from services.vault_operator_grants import (
    GrantMailer,
    GrantRefusedError,
    GrantRequest,
    GrantView,
    approve_grant,
    decline_grant,
    grants_of,
    notes_of,
    standing_grant,
    start_grant,
    stop_grant,
)

router = build_router(
    prefix="/vault",
    tags=["vault"],
    extra_statuses=(status.HTTP_404_NOT_FOUND, status.HTTP_409_CONFLICT),
)


async def _standing(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> GrantView:
    """The caller's standing grant -- pending, or open and not past its end -- or 404."""
    view = await standing_grant(session, user_id, datetime.now(UTC))
    if view is None:
        raise not_found("operator_grant")
    return view


StandingGrant = Annotated[GrantView, Depends(_standing)]


def grant_response(view: GrantView, note: str | None) -> OperatorGrantResponse:
    """One grant as its owner sees it."""
    return OperatorGrantResponse(
        grant_id=view.grant_id,
        state=view.state,
        reason=view.reason,
        reason_label=REASON_LABELS[view.reason],
        owner_initiated=view.owner_initiated,
        note=note,
        hours=view.hours,
        requested_at=view.requested_at,
        opens_at=view.opens_at,
        opened_at=view.opened_at,
        ends_at=view.ends_at,
        closed_at=view.closed_at,
    )


def refused(error: GrantRefusedError) -> HTTPException:
    """A refused step as a 409 carrying its closed token."""
    return conflict(error.refusal.value)


def _mailer(sender: Annotated[EmailSender, Depends(get_email_sender)]) -> GrantMailer:
    """The owner's emails go through the deployment's configured sender."""
    return GrantMailer(sender=sender)


Mailer = Annotated[GrantMailer, Depends(_mailer)]


async def _answer(session: AsyncSession, view: GrantView) -> OperatorGrantResponse:
    """The view, with its note when an operator left one."""
    return grant_response(view, (await notes_of(session, view.user_id)).get(view.grant_id))


@router.get("/operator-grants", response_model=list[OperatorGrantResponse])
async def list_operator_grants(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> list[OperatorGrantResponse]:
    """Every grant this account has had, newest first; an empty list for none."""
    notes = await notes_of(session, user_id)
    views = await grants_of(session, user_id)
    return [grant_response(view, notes.get(view.grant_id)) for view in views]


@router.post(
    "/operator-grants", response_model=OperatorGrantResponse, status_code=status.HTTP_201_CREATED
)
async def give_support_access(
    body: SupportAccessRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    mailer: Mailer,
) -> OperatorGrantResponse:
    """Let support look at this account's Corpus, read-only, from now for ``hours``."""
    request = GrantRequest(
        user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=body.hours
    )
    try:
        view = await start_grant(session, request, now=datetime.now(UTC), mailer=mailer)
    except GrantRefusedError as error:
        raise refused(error) from None
    return await _answer(session, view)


@router.post("/operator-grants/standing/approve", response_model=OperatorGrantResponse)
async def approve_operator_grant(
    view: StandingGrant, session: Annotated[AsyncSession, Depends(get_session)], mailer: Mailer
) -> OperatorGrantResponse:
    """Say yes to an operator's pending request: it opens now."""
    try:
        opened = await approve_grant(session, view, now=datetime.now(UTC), mailer=mailer)
    except GrantRefusedError as error:
        raise refused(error) from None
    return await _answer(session, opened)


@router.post("/operator-grants/standing/decline", response_model=OperatorGrantResponse)
async def decline_operator_grant(
    view: StandingGrant, session: Annotated[AsyncSession, Depends(get_session)]
) -> OperatorGrantResponse:
    """Say no to an operator's pending request: it ends without opening."""
    try:
        declined = await decline_grant(session, view, now=datetime.now(UTC))
    except GrantRefusedError as error:
        raise refused(error) from None
    return await _answer(session, declined)


@router.post("/operator-grants/{grant_id}/stop", response_model=OperatorGrantResponse)
async def stop_operator_grant(
    view: Annotated[GrantView, Depends(require_owned_operator_grant)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> OperatorGrantResponse:
    """Stop now: an open grant ends at once, and its token stops working."""
    try:
        stopped = await stop_grant(session, view, now=datetime.now(UTC))
    except GrantRefusedError as error:
        raise refused(error) from None
    return await _answer(session, stopped)
