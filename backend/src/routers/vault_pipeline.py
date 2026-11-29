"""``/vault/pipeline``: the "Your vault" dashboard's read, and its one action.

``GET /vault/pipeline`` (#3775) answers did my files land, what has Creek run
over them, and which parts of the vault hold something: the account's own
upload receipts and stage runs, and Creek's ``GET /v1/pipeline/status``
re-projected (see :mod:`services.vault_pipeline_dashboard`), with whole-corpus
totals (#3795): the account's receipts by outcome, and Creek's count of
documents per stage. Owner-only and read-only. The account is the caller's
own, from their bearer token, and the vault dialled is the one resolved for
that account like every other vault read. The one id a request may carry is
``before``, a cursor into the caller's *own* receipts: it is only ever compared
against rows already filtered to the caller, so another account's receipt id
names nothing here. Nothing is started and nothing is written.

``POST /vault/pipeline/run`` is "Try to fix now": one ``on_demand`` pass over
the whole ladder for the caller's own vault, queued on the durable pipeline
past every stage window (:mod:`services.vault_pipeline_run_now`). It takes no
body and names no id. ``202`` once queued; ``409 pipeline_already_running``
while a pass is going (the dashboard follows that one); ``409
vault_not_connected`` / ``409 pipeline_unsupported`` and ``503
vault_unavailable`` for a vault that cannot take one. Rate-limited per account
at :data:`schemas.corpus.CONSENT_RATE_LIMIT`, the bulk-upload press's budget,
because each press may cost a whole clustering pass.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from bounds import INT32_MAX, MIN_ROW_ID
from database import get_session
from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from error_responses import build_router
from errors import conflict, service_unavailable
from rate_limit import limiter
from rate_limit_keys import per_user_rate_limit_key
from routers.auth import get_current_user
from schemas.corpus import CONSENT_RATE_LIMIT
from schemas.vault_pipeline import (
    VaultPipelineResponse,
    VaultPipelineRunResponse,
    VaultPipelineRunState,
)
from services.vault_pipeline_dashboard import (
    RECEIPT_PAGE_MAX,
    RECEIPT_PAGE_MIN,
    ReceiptPage,
    read_vault_pipeline,
)
from services.vault_pipeline_run_now import RunNowRefusal, run_vault_pipeline_now

router = build_router(
    prefix="/vault",
    tags=["vault"],
    extra_statuses=(status.HTTP_409_CONFLICT, status.HTTP_503_SERVICE_UNAVAILABLE),
)


@router.get("/pipeline", response_model=VaultPipelineResponse)
async def read_vault_pipeline_status(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
    limit: Annotated[int, Query(ge=RECEIPT_PAGE_MIN, le=RECEIPT_PAGE_MAX)] = RECEIPT_PAGE_MAX,
    before: Annotated[int | None, Query(ge=MIN_ROW_ID, le=INT32_MAX)] = None,
) -> VaultPipelineResponse:
    """This account's upload receipts, its stage runs, and its vault's own status.

    Always a ``200``: a vault that is absent, out, or too old to answer leaves
    ``vault`` ``null`` and says which in ``vault_status`` (``vault_unreachable``
    is the outage case), so the dashboard renders a sentence, never an error.
    """
    return await read_vault_pipeline(
        session, user_id, vault, ReceiptPage(limit=limit, before=before)
    )


@router.post(
    "/pipeline/run",
    response_model=VaultPipelineRunResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@limiter.limit(CONSENT_RATE_LIMIT, key_func=per_user_rate_limit_key)
async def run_vault_pipeline(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
) -> VaultPipelineRunResponse:
    """Queue one whole-ladder pass over this account's own vault, now ("Try to fix now").

    Returns once the pass is handed to the durable pipeline; the climb itself
    runs off-request, and ``GET /vault/pipeline`` shows it going.
    """
    refusal = await run_vault_pipeline_now(session, vault, user_id)
    if refusal is RunNowRefusal.VAULT_UNAVAILABLE:
        raise service_unavailable(refusal.value)
    if refusal is not None:
        raise conflict(refusal.value)
    return VaultPipelineRunResponse(state=VaultPipelineRunState.STARTED)
