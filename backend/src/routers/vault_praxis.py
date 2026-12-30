"""``/vault/praxis``: the writer's Praxis pages on Your Corpus, listed and opened (#3908).

``GET /vault/praxis`` lists every ``04-Praxis`` page the caller's own vault
admits, each with who made its two judgments, and how many are keyword-made.
Always a ``200``: a vault that is absent, out, or too old to serve the read
(contract 0.49) leaves ``pages`` empty and says which in ``vault_status``.

``?entry_id=`` narrows the list to the pages that go with one of the caller's
journal entries (#4210); ``404 journal_entry_not_found`` when it is not theirs.

``GET /vault/praxis/{praxis_id}`` opens one page to its markdown. ``404
praxis_not_available`` when the vault will not serve that id -- Creek's one
answer for an id that is missing, ambiguous or above the ceiling, so it means
"not available", never "deleted"; ``409 vault_not_connected`` / ``409
praxis_unsupported`` for a vault that cannot be asked; ``503
vault_unavailable`` for one that cannot be reached. A malformed id is a ``422``
before any vault is dialled.

Owner-only and read-only. The vault dialled is resolved from the bearer alone,
and the one id a request may carry names a page *in that vault*: another
account's page id is just an id the caller's own vault does not have. A
source's journal-entry link is checked against the caller's own rows.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, HTTPException, Path, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from bounds import INT32_MAX, MIN_ROW_ID
from database import get_session
from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from domain.vault_praxis import PRAXIS_ID_MAX_LENGTH, PRAXIS_ID_PATTERN
from error_responses import build_router
from errors import conflict, not_found, service_unavailable
from routers.auth import get_current_user
from schemas.vault_praxis import VaultPraxisDetailResponse, VaultPraxisListResponse
from services.entry_praxis import own_live_entry, read_entry_praxis
from services.vault_praxis_pages import PraxisOpenRefusal, open_praxis_page, read_praxis_pages

router = build_router(
    prefix="/vault",
    tags=["vault"],
    extra_statuses=(
        status.HTTP_404_NOT_FOUND,
        status.HTTP_409_CONFLICT,
        status.HTTP_503_SERVICE_UNAVAILABLE,
    ),
)


def _refused(refusal: PraxisOpenRefusal) -> HTTPException:
    """The response for a page that could not be opened: its closed token, by status."""
    if refusal is PraxisOpenRefusal.NOT_AVAILABLE:
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=refusal.value)
    if refusal is PraxisOpenRefusal.UNREACHABLE:
        return service_unavailable(refusal.value)
    return conflict(refusal.value)


@router.get("/praxis", response_model=VaultPraxisListResponse)
async def list_vault_praxis(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
    entry_id: Annotated[
        int | None,
        Query(ge=MIN_ROW_ID, le=INT32_MAX, description="Only the pages that go with this entry."),
    ] = None,
) -> VaultPraxisListResponse:
    """This account's Praxis pages, or only the ones that go with one of its entries."""
    if entry_id is None:
        return await read_praxis_pages(session, user_id, vault)
    entry = await own_live_entry(session, user_id, entry_id)
    if entry is None:
        raise not_found("journal_entry")
    return await read_entry_praxis(session, vault, entry)


@router.get("/praxis/{praxis_id}", response_model=VaultPraxisDetailResponse)
async def read_vault_praxis_page(
    praxis_id: Annotated[
        str, Path(min_length=1, max_length=PRAXIS_ID_MAX_LENGTH, pattern=PRAXIS_ID_PATTERN)
    ],
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
) -> VaultPraxisDetailResponse:
    """One Praxis page from this account's own vault, and its markdown."""
    answer = await open_praxis_page(session, user_id, vault, praxis_id)
    if isinstance(answer, PraxisOpenRefusal):
        raise _refused(answer)
    return answer
