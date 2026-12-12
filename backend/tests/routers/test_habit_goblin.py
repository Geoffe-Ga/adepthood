"""Adepthood's authenticated, transport-only Habit Goblin proxy."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, cast

import httpx
import pytest

from database import get_session
from main import app
from routers.auth import get_current_user
from routers.habit_goblin import require_habit_goblin_client
from services.habit_goblin_client import (
    HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR,
    HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR,
    HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR,
    HABIT_GOBLIN_URL_ENV_VAR,
    HttpHabitGoblinClient,
    JsonObject,
)

if TYPE_CHECKING:
    from httpx import AsyncClient


class _RecordingClient:
    def __init__(self) -> None:
        self.listed_for: list[int] = []
        self.created: list[tuple[int, JsonObject, str]] = []

    async def list_habits(self, *, user_id: int) -> list[JsonObject]:
        self.listed_for.append(user_id)
        return [{"id": "habit-1", "name": "Morning pages"}]

    async def create_habit(
        self,
        *,
        user_id: int,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        self.created.append((user_id, payload, idempotency_key))
        return {"id": "habit-1", **payload}


def _install_client(client: object) -> None:
    app.dependency_overrides[get_current_user] = lambda: 42
    app.dependency_overrides[require_habit_goblin_client] = lambda: cast(
        "HttpHabitGoblinClient", client
    )


class _AuthenticationTransaction:
    def __init__(self) -> None:
        self.released = False

    async def commit(self) -> None:
        self.released = True


class _TransactionAwareClient(_RecordingClient):
    def __init__(self, transaction: _AuthenticationTransaction) -> None:
        super().__init__()
        self._transaction = transaction

    async def list_habits(self, *, user_id: int) -> list[JsonObject]:
        assert self._transaction.released
        return await super().list_habits(user_id=user_id)


@pytest.mark.asyncio
async def test_list_uses_authenticated_user_without_accepting_an_owner(
    async_client: AsyncClient,
) -> None:
    goblin = _RecordingClient()
    _install_client(goblin)

    response = await async_client.get("/habit-goblin/habits")

    assert response.status_code == httpx.codes.OK
    assert response.json() == [{"id": "habit-1", "name": "Morning pages"}]
    assert goblin.listed_for == [42]


@pytest.mark.asyncio
async def test_proxy_releases_authentication_transaction_before_upstream_wait(
    async_client: AsyncClient,
) -> None:
    transaction = _AuthenticationTransaction()
    _install_client(_TransactionAwareClient(transaction))
    app.dependency_overrides[get_session] = lambda: transaction

    response = await async_client.get("/habit-goblin/habits")

    assert response.status_code == httpx.codes.OK
    assert transaction.released is True


@pytest.mark.asyncio
async def test_create_preserves_offline_retry_identity_at_the_server_side_seam(
    async_client: AsyncClient,
) -> None:
    goblin = _RecordingClient()
    _install_client(goblin)

    response = await async_client.post(
        "/habit-goblin/habits",
        headers={"Idempotency-Key": "offline-habit-create-1"},
        json={"name": "Morning pages"},
    )

    assert response.status_code == httpx.codes.CREATED
    assert goblin.created == [
        (
            42,
            {"name": "Morning pages"},
            "offline-habit-create-1",
        )
    ]


@pytest.mark.asyncio
async def test_create_rejects_caller_selected_owner_fields(async_client: AsyncClient) -> None:
    goblin = _RecordingClient()
    _install_client(goblin)

    response = await async_client.post(
        "/habit-goblin/habits",
        headers={"Idempotency-Key": "offline-habit-create-1"},
        json={"name": "Morning pages", "owner_id": "attacker-selected"},
    )

    assert response.status_code == httpx.codes.UNPROCESSABLE_ENTITY
    assert response.json() == {"detail": "owner_is_transport_derived"}
    assert goblin.created == []


@pytest.mark.asyncio
async def test_unconfigured_proxy_fails_closed_without_exposing_service_credentials(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app.dependency_overrides[get_current_user] = lambda: 42
    for variable in (
        HABIT_GOBLIN_URL_ENV_VAR,
        HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR,
        HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR,
        HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR,
    ):
        monkeypatch.delenv(variable, raising=False)

    response = await async_client.get("/habit-goblin/habits")

    assert response.status_code == httpx.codes.SERVICE_UNAVAILABLE
    assert response.json() == {"detail": "habit_goblin_unavailable"}


class _ConflictClient(_RecordingClient):
    async def create_habit(
        self,
        *,
        user_id: int,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        _ = user_id, payload, idempotency_key
        request = httpx.Request("POST", "https://habit-goblin.example.test/v1/habits")
        response = httpx.Response(
            httpx.codes.CONFLICT,
            request=request,
            json={"detail": "idempotency_conflict"},
        )
        raise httpx.HTTPStatusError("upstream rejected", request=request, response=response)


class _ForbiddenClient(_RecordingClient):
    async def get_habit(self, *, user_id: int, habit_id: str) -> JsonObject:
        _ = user_id, habit_id
        request = httpx.Request("GET", "https://habit-goblin.example.test/v1/habits/habit-1")
        response = httpx.Response(
            httpx.codes.FORBIDDEN,
            request=request,
            json={"detail": "habit_not_owned"},
        )
        raise httpx.HTTPStatusError("upstream rejected", request=request, response=response)


@pytest.mark.asyncio
async def test_proxy_preserves_only_stable_domain_errors(async_client: AsyncClient) -> None:
    _install_client(_ConflictClient())

    response = await async_client.post(
        "/habit-goblin/habits",
        headers={"Idempotency-Key": "offline-habit-create-1"},
        json={"name": "Changed retry"},
    )

    assert response.status_code == httpx.codes.CONFLICT
    assert response.json() == {"detail": "idempotency_conflict"}


@pytest.mark.asyncio
async def test_proxy_preserves_owner_denial_for_authorization_probes(
    async_client: AsyncClient,
) -> None:
    _install_client(_ForbiddenClient())

    response = await async_client.get("/habit-goblin/habits/habit-1")

    assert response.status_code == httpx.codes.FORBIDDEN
    assert response.json() == {"detail": "habit_not_owned"}


class _ParityClient(_RecordingClient):
    def __init__(self) -> None:
        super().__init__()
        self.calls: list[tuple[object, ...]] = []

    async def transition_habit(
        self,
        *,
        user_id: int,
        habit_id: str,
        transition: str,
        occurred_at: datetime,
    ) -> JsonObject:
        self.calls.append(("transition", user_id, habit_id, transition, occurred_at))
        return {"habit_id": habit_id, "state": "paused"}

    async def create_event(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        self.calls.append(("event", user_id, habit_id, payload, idempotency_key))
        return {"id": "event-1", **payload}

    async def create_review(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        self.calls.append(("review", user_id, habit_id, payload, idempotency_key))
        return {"id": "review-1", **payload}

    async def create_reminder(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        self.calls.append(("reminder", user_id, habit_id, payload, idempotency_key))
        return {"id": "reminder-1", **payload}

    async def reminders_due(self, *, user_id: int) -> JsonObject:
        self.calls.append(("due", user_id))
        return {"reminders": []}


@pytest.mark.asyncio
async def test_domain_operations_keep_owner_and_retry_identity_on_transport(
    async_client: AsyncClient,
) -> None:
    goblin = _ParityClient()
    _install_client(goblin)
    occurred_at = "2026-12-11T10:00:00Z"

    transition = await async_client.post(
        "/habit-goblin/habits/habit-1/transitions/pause",
        json={"occurred_at": occurred_at},
    )
    event = await async_client.post(
        "/habit-goblin/habits/habit-1/events",
        headers={"Idempotency-Key": "offline-event-1"},
        json={"kind": "completed", "occurred_at": occurred_at},
    )
    review = await async_client.post(
        "/habit-goblin/habits/habit-1/reviews",
        headers={"Idempotency-Key": "offline-review-1"},
        json={"decision": "keep", "reviewed_at": occurred_at},
    )
    reminder = await async_client.post(
        "/habit-goblin/habits/habit-1/reminders",
        headers={"Idempotency-Key": "offline-reminder-1"},
        json={"local_time": "08:30:00", "timezone": "America/Los_Angeles"},
    )
    due = await async_client.get("/habit-goblin/reminders/due")

    assert [response.status_code for response in (transition, event, review, reminder, due)] == [
        httpx.codes.OK,
        httpx.codes.CREATED,
        httpx.codes.CREATED,
        httpx.codes.CREATED,
        httpx.codes.OK,
    ]
    assert goblin.calls == [
        ("transition", 42, "habit-1", "pause", datetime.fromisoformat(occurred_at)),
        (
            "event",
            42,
            "habit-1",
            {"kind": "completed", "occurred_at": occurred_at},
            "offline-event-1",
        ),
        (
            "review",
            42,
            "habit-1",
            {"decision": "keep", "reviewed_at": occurred_at},
            "offline-review-1",
        ),
        (
            "reminder",
            42,
            "habit-1",
            {"local_time": "08:30:00", "timezone": "America/Los_Angeles"},
            "offline-reminder-1",
        ),
        ("due", 42),
    ]


@pytest.mark.asyncio
async def test_domain_mutations_reject_caller_selected_owner(
    async_client: AsyncClient,
) -> None:
    goblin = _ParityClient()
    _install_client(goblin)

    response = await async_client.post(
        "/habit-goblin/habits/habit-1/events",
        headers={"Idempotency-Key": "offline-event-1"},
        json={"kind": "completed", "owner_id": "attacker-selected"},
    )

    assert response.status_code == httpx.codes.UNPROCESSABLE_ENTITY
    assert response.json() == {"detail": "owner_is_transport_derived"}
    assert goblin.calls == []
