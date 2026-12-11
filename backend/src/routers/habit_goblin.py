"""Authenticated thin proxy from Adepthood clients to Habit Goblin."""

from __future__ import annotations

import re
from collections.abc import Awaitable
from dataclasses import dataclass
from datetime import date, datetime
from typing import Annotated, TypeVar

import httpx
from fastapi import Depends, Header, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict

from error_responses import build_router
from errors import bad_gateway, service_unavailable, unprocessable
from routers.auth import get_current_user
from services.habit_goblin_client import (
    HabitTransition,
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
        status.HTTP_403_FORBIDDEN,
        status.HTTP_404_NOT_FOUND,
        status.HTTP_409_CONFLICT,
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        status.HTTP_429_TOO_MANY_REQUESTS,
    }
)
_STABLE_DETAIL = re.compile(r"[a-z][a-z0-9_]*")
_OWNER_FIELDS = frozenset({"owner", "owner_id", "user_id"})
_ResultT = TypeVar("_ResultT")


class TransitionRequest(BaseModel):
    """Transport-only lifecycle transition timestamp."""

    model_config = ConfigDict(extra="forbid")
    occurred_at: datetime


IdempotencyKey = Annotated[
    str,
    Header(alias="Idempotency-Key", min_length=1, max_length=200),
]


@dataclass(frozen=True, slots=True)
class ProxyContext:
    """Authenticated owner and backend-only service transport."""

    user_id: int
    client: HttpHabitGoblinClient


def require_habit_goblin_client() -> HttpHabitGoblinClient:
    """Resolve the optional backend-only client or fail closed."""
    client = get_habit_goblin_client()
    if client is None:
        raise service_unavailable("habit_goblin_unavailable")
    return client


def proxy_context(
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> ProxyContext:
    """Resolve shared proxy dependencies without widening endpoint signatures."""
    return ProxyContext(user_id=user_id, client=client)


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


async def _forward(call: Awaitable[_ResultT]) -> _ResultT:  # noqa: UP047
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


def _reject_owner_fields(payload: JsonObject) -> None:
    """Keep owner identity exclusively on the authenticated transport context."""
    if _OWNER_FIELDS.intersection(payload):
        raise unprocessable("owner_is_transport_derived")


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
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Create or replay one caller-owned Habit without exposing service credentials."""
    _reject_owner_fields(payload)
    return await _forward(
        client.create_habit(
            user_id=user_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/habits/today", response_model=JsonObject)
async def today(
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
    timezone: Annotated[str, Query(min_length=1, max_length=100)],
    local_date: date | None = None,
) -> JsonObject:
    """Forward authoritative timezone-aware due evaluation."""
    return await _forward(client.today(user_id=user_id, timezone=timezone, local_date=local_date))


@router.get("/habits/{habit_id}", response_model=JsonObject)
async def get_habit(
    habit_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> JsonObject:
    """Read one caller-owned authoritative Habit."""
    return await _forward(client.get_habit(user_id=user_id, habit_id=habit_id))


@router.post("/habits/{habit_id}/transitions/{transition}", response_model=JsonObject)
async def transition_habit(
    habit_id: str,
    transition: HabitTransition,
    payload: TransitionRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> JsonObject:
    """Forward one explicit lifecycle transition to the owning service."""
    return await _forward(
        client.transition_habit(
            user_id=user_id,
            habit_id=habit_id,
            transition=transition,
            occurred_at=payload.occurred_at,
        )
    )


@router.post(
    "/habits/{habit_id}/events",
    response_model=JsonObject,
    status_code=status.HTTP_201_CREATED,
)
async def create_event(
    habit_id: str,
    payload: JsonObject,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Record or replay one authoritative observation."""
    _reject_owner_fields(payload)
    return await _forward(
        client.create_event(
            user_id=user_id,
            habit_id=habit_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/habits/{habit_id}/events", response_model=list[JsonObject])
async def list_events(
    habit_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> list[JsonObject]:
    """List authoritative observations for one caller-owned Habit."""
    return await _forward(client.list_events(user_id=user_id, habit_id=habit_id))


@router.patch("/habits/{habit_id}/events/{event_id}", response_model=JsonObject)
async def update_event(
    habit_id: str,
    event_id: str,
    payload: JsonObject,
    context: Annotated[ProxyContext, Depends(proxy_context)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Forward one idempotent optimistic observation correction."""
    _reject_owner_fields(payload)
    return await _forward(
        context.client.update_event(
            user_id=context.user_id,
            habit_id=habit_id,
            event_id=event_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.delete("/habits/{habit_id}/events/{event_id}", response_model=JsonObject)
async def delete_event(
    habit_id: str,
    event_id: str,
    payload: JsonObject,
    context: Annotated[ProxyContext, Depends(proxy_context)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Forward one idempotent optimistic observation deletion."""
    _reject_owner_fields(payload)
    expected_version = payload.get("expected_version")
    if not isinstance(expected_version, int) or isinstance(expected_version, bool):
        raise unprocessable("expected_version_required")
    return await _forward(
        context.client.delete_event(
            user_id=context.user_id,
            habit_id=habit_id,
            event_id=event_id,
            expected_version=expected_version,
            idempotency_key=idempotency_key,
        )
    )


@router.post(
    "/habits/{habit_id}/reviews",
    response_model=JsonObject,
    status_code=status.HTTP_201_CREATED,
)
async def create_review(
    habit_id: str,
    payload: JsonObject,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Submit or replay one authoritative experiment review."""
    _reject_owner_fields(payload)
    return await _forward(
        client.create_review(
            user_id=user_id,
            habit_id=habit_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/habits/{habit_id}/reviews", response_model=list[JsonObject])
async def list_reviews(
    habit_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> list[JsonObject]:
    """List authoritative reviews for one caller-owned Habit."""
    return await _forward(client.list_reviews(user_id=user_id, habit_id=habit_id))


@router.get("/habits/{habit_id}/reviews/{review_id}", response_model=JsonObject)
async def get_review(
    habit_id: str,
    review_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> JsonObject:
    """Read one caller-owned authoritative review."""
    return await _forward(
        client.get_review(user_id=user_id, habit_id=habit_id, review_id=review_id)
    )


@router.delete(
    "/habits/{habit_id}/reviews/{review_id}/reflection",
    response_model=JsonObject,
)
async def clear_review_reflection(
    habit_id: str,
    review_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> JsonObject:
    """Purge private reflection while retaining authoritative decision history."""
    return await _forward(
        client.clear_review_reflection(
            user_id=user_id,
            habit_id=habit_id,
            review_id=review_id,
        )
    )


@router.post(
    "/habits/{habit_id}/reminders",
    response_model=JsonObject,
    status_code=status.HTTP_201_CREATED,
)
async def create_reminder(
    habit_id: str,
    payload: JsonObject,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Create or replay one authoritative reminder schedule."""
    _reject_owner_fields(payload)
    return await _forward(
        client.create_reminder(
            user_id=user_id,
            habit_id=habit_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/habits/{habit_id}/reminders", response_model=list[JsonObject])
async def list_reminders(
    habit_id: str,
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> list[JsonObject]:
    """List authoritative reminders for one caller-owned Habit."""
    return await _forward(client.list_reminders(user_id=user_id, habit_id=habit_id))


@router.patch("/habits/{habit_id}/reminders/{reminder_id}", response_model=JsonObject)
async def update_reminder(
    habit_id: str,
    reminder_id: str,
    payload: JsonObject,
    context: Annotated[ProxyContext, Depends(proxy_context)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Forward one idempotent optimistic reminder correction."""
    _reject_owner_fields(payload)
    return await _forward(
        context.client.update_reminder(
            user_id=context.user_id,
            habit_id=habit_id,
            reminder_id=reminder_id,
            payload=payload,
            idempotency_key=idempotency_key,
        )
    )


@router.delete("/habits/{habit_id}/reminders/{reminder_id}", response_model=JsonObject)
async def delete_reminder(
    habit_id: str,
    reminder_id: str,
    payload: JsonObject,
    context: Annotated[ProxyContext, Depends(proxy_context)],
    idempotency_key: IdempotencyKey,
) -> JsonObject:
    """Forward one idempotent optimistic reminder deletion."""
    _reject_owner_fields(payload)
    expected_version = payload.get("expected_version")
    if not isinstance(expected_version, int) or isinstance(expected_version, bool):
        raise unprocessable("expected_version_required")
    return await _forward(
        context.client.delete_reminder(
            user_id=context.user_id,
            habit_id=habit_id,
            reminder_id=reminder_id,
            expected_version=expected_version,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/reminders/due", response_model=JsonObject)
async def reminders_due(
    user_id: Annotated[int, Depends(get_current_user)],
    client: Annotated[HttpHabitGoblinClient, Depends(require_habit_goblin_client)],
) -> JsonObject:
    """Read authoritative lifecycle-aware reminder dispatch eligibility."""
    return await _forward(client.reminders_due(user_id=user_id))
