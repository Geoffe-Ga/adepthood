"""The operator's side of operator access to a writer's vault (#3887).

The only way anyone at Adepthood may read a writer's vault content
(``RECOVERY-RUNBOOK.md``, "Reading a writer's vault"):

* ``POST /admin/vault-operator-grants`` -- ask, with a reason from the closed
  set and a note for the owner. The owner is told at once, in the app and by
  email; it opens on their approval or 24 hours later unless they decline,
  except ``security_incident``, which opens at once and is still told at once.
  Refused for an account with no vault, and while one grant is pending or open;
* ``POST /admin/vault-operator-grants/{grant_id}/token`` -- while it is open,
  the Creek operator-grant token, valid no later than the grant's end.

Admin only (:func:`dependencies.auth.require_admin`). The note goes into the
encrypted note table and nowhere else: not a log line, not an email, not the
response.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, Path, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from dependencies.auth import require_admin
from error_responses import build_router
from errors import not_found
from models.user import User
from models.vault_operator_grant import GRANT_ID_PATTERN
from routers.auth import session_signing_secret
from routers.oauth_tokens import token_signer
from routers.vault_operator_grants import refused
from schemas.vault_operator_grants import (
    OperatorGrantAdminResponse,
    OperatorGrantRequest,
    OperatorGrantTokenResponse,
)
from services.email import EmailSender, get_email_sender
from services.oauth_authorization import account_vault_resource
from services.oauth_tokens import agent_subject
from services.vault_operator_grants import (
    GrantMailer,
    GrantRefusal,
    GrantRefusedError,
    GrantRequest,
    GrantView,
    grant,
    mint_operator_token,
    start_grant,
)

router = build_router(
    prefix="/admin",
    tags=["admin"],
    extra_statuses=(status.HTTP_404_NOT_FOUND, status.HTTP_409_CONFLICT),
)


def _admin_response(view: GrantView) -> OperatorGrantAdminResponse:
    """What an operator learns back: the grant's id, where it stands, and its times."""
    return OperatorGrantAdminResponse(
        grant_id=view.grant_id, state=view.state, opens_at=view.opens_at, ends_at=view.ends_at
    )


@router.post(
    "/vault-operator-grants",
    response_model=OperatorGrantAdminResponse,
    status_code=status.HTTP_201_CREATED,
)
async def request_operator_grant(
    body: OperatorGrantRequest,
    admin: Annotated[User, Depends(require_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
    sender: Annotated[EmailSender, Depends(get_email_sender)],
) -> OperatorGrantAdminResponse:
    """Ask to read one account's vault; its owner is told before anything opens."""
    request = GrantRequest(
        user_id=body.user_id,
        reason=body.reason,
        hours=body.hours,
        requester_id=admin.id,
        note=body.note,
    )
    try:
        view = await start_grant(
            session,
            request,
            now=datetime.now(UTC),
            mailer=GrantMailer(sender=sender),
        )
    except GrantRefusedError as error:
        raise refused(error) from None
    return _admin_response(view)


@router.post("/vault-operator-grants/{grant_id}/token", response_model=OperatorGrantTokenResponse)
async def mint_operator_grant_token(
    grant_id: Annotated[str, Path(pattern=GRANT_ID_PATTERN)],
    _admin: Annotated[User, Depends(require_admin)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> OperatorGrantTokenResponse:
    """The Creek operator-grant token for an open grant; ``409`` while it is not open."""
    view = await grant(session, grant_id)
    if view is None:
        raise not_found("operator_grant")
    audience = await account_vault_resource(session, view.user_id)
    if audience is None:
        raise refused(GrantRefusedError(GrantRefusal.NO_AGENT_ADDRESS))
    signer = token_signer(datetime.now(UTC))
    subject = await agent_subject(session, view.user_id, secret=session_signing_secret())
    try:
        token, expires_at = mint_operator_token(
            signer, subject=subject, audience=audience, view=view
        )
    except GrantRefusedError as error:
        raise refused(error) from None
    return OperatorGrantTokenResponse(access_token=token, expires_at=expires_at)
