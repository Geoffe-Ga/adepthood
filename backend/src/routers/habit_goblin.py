"""Authenticated thin proxy from Adepthood clients to Habit Goblin."""

from __future__ import annotations

import re
from collections.abc import Awaitable
from typing import Annotated

import httpx
from fastapi import Depends, Header, HTTPException, status

from error_responses import build_router
from errors import bad_gateway, service_unavailable, unprocessable
from routers.auth import get_current_user
from services.habit_goblin_client import (
    HttpHabitGoblinClient,
    JsonObject,
    get_habit_goblin_client,
)

router = build_router(
    prefix="/habit-goblin",
    tags=["habit-goblin"],
    extra_statuses=(
        status.HTTP_409_CONFLICT,
        status.HTTP_502_BAD_GATEWAY,
        status.HTTP_503_SERVICE_UNAVAILABLE,
    ),
)

_FORWARDED_DOMAIN_STATUSES = frozenset(
    {
        status.HTTP_400_BAD_REQUEST,
        status.HTTP_404_NOT_FOUND,
        status.HTTP_409_CONFLICT,
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        status.HTTP_429_TOO_MANY_REQUESTS,
    }
)
_STABLE_DETAIL = re.compile(r"[a-z][a-z0-9_]*")
_OWNER_FIELDS = frozenset({"owner", "owner_id", "user_id"})


def require_habit_goblin_client() -> HttpHabitGoblinClient:
    """Resolve the optional backend-only client or fail closed."""
    client = get_habit_goblin_client()
    if client is None:
        raise service_unavailable("habit_goblin_unavailable")
    return client


def _stable_upstream_detail(response: httpx.Response) -> str:
    """Return only a stable domain token, never an arbitrary upstream body."""
    try:
        payload = response.json()
    except ValueError:
        return "habit_goblin_rejected"
    if not isinstance(payload, dict):
        return "habit_goblin_rejected"
    detail = payload.get("detail")
    if not isinstance(detail, str) or _STABLE_DETAIL.fullmatch(detail) is None:
        return "habit_goblin_rejected"
    return detail


async def _forward[ResultT](call: Awaitable[ResultT]) -> ResultT:
    """Translate the upstream transport into Adepthood's stable error contract."""
    try:
        return await call
    except httpx.HTTPStatusError as error:
        upstream_status = error.response.status_code
        if upstream_status in _FORWARDED_DOMAIN_STATUSES:
            raise HTTPException(
                status_code=upstream_status,
                detail=_stable_upstream_detail(error.response),
            ) from None
        raise bad_gateway("habit_goblin_unavailable") from None
    except (httpx.RequestError, TypeError, ValueError):
        raise bad_gateway("habit_goblin_unavailable") from None


@router.get("/habits", response_model=list[JsonObject])
async def list_habits(
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> list[JsonObject]:
    """List the caller's authoritative Habit Goblin records."""
    return await _forward(client.list_habits(user_id=user_id))


@router.post("/habits", response_model=JsonObject, status_code=status.HTTP_201_CREATED)
async def create_habit(
    payload: JsonObject,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
    idempotency_key: Annotated[
        str,
        Header(alias="Idempotency-Key", min_length=1, max_length=200),
    ],
) -> JsonObject:
    """Create or replay one caller-owned Habit without exposing service credentials."""
    if _OWNER_FIELDS.intersection(payload):
        raise unprocessable("owner_is_transport_derived")
    return await _forward(
        client.create_habit(
            user_id=user_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )
