"""``GET /vault/access-log``: who has read your Corpus, and the chain to check it (#3886).

The caller's own account only: the vault is the one their token resolves, and
no account, vault or row id is read from the request -- ``before`` and
``since`` are positions in the caller's own log, never ids of anything else.
The work is :mod:`services.vault_access_view`; this module holds only HTTP.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from bounds import INT32_MAX
from database import get_session
from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from error_responses import build_router
from routers.auth import get_current_user, session_signing_secret
from schemas.vault_access_log import AccessLogResponse
from services.vault_access_view import (
    DEFAULT_ACCESS_LIMIT,
    MAX_ACCESS_LIMIT,
    AccessQuery,
    read_access_log,
)

router = build_router(prefix="/vault", tags=["vault"])


def _access_query(
    limit: Annotated[int, Query(ge=1, le=MAX_ACCESS_LIMIT)] = DEFAULT_ACCESS_LIMIT,
    before: Annotated[int | None, Query(ge=1, le=INT32_MAX)] = None,
    since: Annotated[int | None, Query(ge=0, le=INT32_MAX)] = None,
) -> AccessQuery:
    """The page asked for and the device's remembered head, as one value."""
    return AccessQuery(limit=limit, before=before, since=since)


@router.get("/access-log", response_model=AccessLogResponse)
async def read_vault_access_log(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
    query: Annotated[AccessQuery, Depends(_access_query)],
) -> AccessLogResponse:
    """Every read of this account's Corpus, newest first, from the app's own copy.

    Always a ``200``. ``status: "unavailable"`` means the account has no vault.
    ``before`` pages back; ``since`` is the ``seq`` of the head the device
    remembers, and asks for the rows after it plus that head's own row.
    """
    return await read_access_log(session, user_id, vault, query, secret=session_signing_secret())
