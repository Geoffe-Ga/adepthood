"""Thin Adepthood-to-Habit-Goblin client boundary."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from datetime import UTC, date, datetime

import httpx
import pytest

from services.habit_goblin_client import (
    HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR,
    HABIT_GOBLIN_URL_ENV_VAR,
    HabitGoblinConfig,
    HabitGoblinUnavailableError,
    HttpHabitGoblinClient,
)

_NOW = datetime(2026, 12, 11, 10, tzinfo=UTC)
_SECRET = "test-only-habit-goblin-secret"  # pragma: allowlist secret
_BASE_URL = "https://habit-goblin.example.test"


def _decode_owner_token(token: str) -> dict[str, object]:
    encoded_payload, encoded_signature = token.split(".")
    payload = base64.urlsafe_b64decode(encoded_payload + "=" * (-len(encoded_payload) % 4))
    signature = base64.urlsafe_b64decode(encoded_signature + "=" * (-len(encoded_signature) % 4))
    assert hmac.compare_digest(
        signature,
        hmac.new(_SECRET.encode(), encoded_payload.encode(), hashlib.sha256).digest(),
    )
    decoded = json.loads(payload)
    assert isinstance(decoded, dict)
    return decoded


def _config() -> HabitGoblinConfig:
    config = HabitGoblinConfig.from_environment(
        {
            HABIT_GOBLIN_URL_ENV_VAR: f"{_BASE_URL}/",
            HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR: _SECRET,
        }
    )
    assert config is not None
    return config


def test_habit_goblin_is_optional_when_no_url_is_configured() -> None:
    assert HabitGoblinConfig.from_environment({}) is None
    assert HabitGoblinConfig.from_environment({HABIT_GOBLIN_URL_ENV_VAR: "  "}) is None


def test_configured_habit_goblin_requires_a_strong_shared_secret() -> None:
    with pytest.raises(ValueError, match=HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR):
        HabitGoblinConfig.from_environment({HABIT_GOBLIN_URL_ENV_VAR: _BASE_URL})

    with pytest.raises(ValueError, match="at least 16 bytes"):
        HabitGoblinConfig.from_environment(
            {
                HABIT_GOBLIN_URL_ENV_VAR: _BASE_URL,
                HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR: "short",  # pragma: allowlist secret
            }
        )


@pytest.mark.asyncio
async def test_get_habit_maps_the_authenticated_user_to_a_short_lived_owner_token() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"id": "habit-1", "name": "Morning pages"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        result = await client.get_habit(user_id=42, habit_id="habit-1")

    assert result == {"id": "habit-1", "name": "Morning pages"}
    request = requests.pop()
    assert request.url == httpx.URL(f"{_BASE_URL}/v1/habits/habit-1")
    scheme, token = request.headers["Authorization"].split(" ", maxsplit=1)
    assert scheme == "Bearer"
    assert _decode_owner_token(token) == {
        "aud": "habit-goblin",
        "exp": int(_NOW.timestamp()) + 600,
        "iss": "habit-goblin",
        "sub": "adepthood:user:42",
    }


@pytest.mark.asyncio
async def test_account_erasure_uses_the_authenticated_owner_only() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"rows_erased": 7})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        result = await client.erase_account(user_id=42)

    assert result == {"rows_erased": 7}
    request = requests.pop()
    assert request.method == "DELETE"
    assert request.url == httpx.URL(f"{_BASE_URL}/v1/account")
    assert request.content == b""
    _, token = request.headers["Authorization"].split(" ", maxsplit=1)
    assert _decode_owner_token(token)["sub"] == "adepthood:user:42"


@pytest.mark.asyncio
async def test_account_export_uses_the_authenticated_owner_only() -> None:
    requests: list[httpx.Request] = []
    exported = {
        "format": "habit-goblin-export",
        "format_version": 1,
        "habits": [],
    }

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json=exported)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        result = await client.export_account(user_id=42)

    assert result == exported
    request = requests.pop()
    assert request.method == "GET"
    assert request.url == httpx.URL(f"{_BASE_URL}/v1/export")
    _, token = request.headers["Authorization"].split(" ", maxsplit=1)
    assert _decode_owner_token(token)["sub"] == "adepthood:user:42"


@pytest.mark.asyncio
async def test_account_export_translates_transport_failure() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("service unavailable", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        with pytest.raises(HabitGoblinUnavailableError):
            await client.export_account(user_id=42)


@pytest.mark.asyncio
async def test_account_erasure_translates_transport_failure() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("service unavailable", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        with pytest.raises(HabitGoblinUnavailableError):
            await client.erase_account(user_id=42)


@pytest.mark.asyncio
async def test_list_and_idempotent_create_use_the_authoritative_service() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "habit-1"}])
        return httpx.Response(201, json={"id": "habit-1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        listed = await client.list_habits(user_id=42)
        created = await client.create_habit(
            user_id=42,
            payload={"name": "Morning pages"},
            idempotency_key="offline-create-1",
        )

    assert listed == [{"id": "habit-1"}]
    assert created == {"id": "habit-1"}
    list_request, create_request = requests
    assert list_request.url == httpx.URL(f"{_BASE_URL}/v1/habits")
    assert create_request.headers["Idempotency-Key"] == "offline-create-1"
    assert b"owner" not in create_request.content


@pytest.mark.asyncio
async def test_transition_forwards_only_domain_input_and_never_caller_selected_owner() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"habit_id": "habit-1", "transition": "pause"})

    occurred_at = datetime(2026, 12, 11, 10, 5, tzinfo=UTC)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        result = await client.transition_habit(
            user_id=42,
            habit_id="habit-1",
            transition="pause",
            occurred_at=occurred_at,
        )

    assert result["transition"] == "pause"
    request = requests.pop()
    assert request.method == "POST"
    assert request.url == httpx.URL(f"{_BASE_URL}/v1/habits/habit-1/transitions/pause")
    assert json.loads(request.content) == {"occurred_at": occurred_at.isoformat()}
    assert b"owner" not in request.content


@pytest.mark.asyncio
async def test_today_forwards_timezone_and_date_as_query_only() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"local_date": "2026-12-11", "items": []})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        result = await client.today(
            user_id=42,
            timezone="America/Los_Angeles",
            local_date=date(2026, 12, 11),
        )

    assert result["items"] == []
    request = requests.pop()
    assert dict(request.url.params) == {
        "timezone": "America/Los_Angeles",
        "local_date": "2026-12-11",
    }


@pytest.mark.asyncio
async def test_event_writes_preserve_offline_retry_identity_and_versions() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"event_id": "event/1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        await client.create_event(
            user_id=42,
            habit_id="habit/1",
            payload={"kind": "completion", "occurred_at": _NOW.isoformat()},
            idempotency_key="offline-event-create-1",
        )
        await client.update_event(
            user_id=42,
            habit_id="habit/1",
            event_id="event/1",
            payload={"expected_version": 0, "note": "felt steady"},
            idempotency_key="offline-event-update-1",
        )
        await client.delete_event(
            user_id=42,
            habit_id="habit/1",
            event_id="event/1",
            expected_version=1,
            idempotency_key="offline-event-delete-1",
        )

    assert [request.method for request in requests] == ["POST", "PATCH", "DELETE"]
    assert [request.headers["Idempotency-Key"] for request in requests] == [
        "offline-event-create-1",
        "offline-event-update-1",
        "offline-event-delete-1",
    ]
    assert requests[0].url.raw_path == b"/v1/habits/habit%2F1/events"
    assert requests[1].url.raw_path == b"/v1/habits/habit%2F1/events/event%2F1"
    assert json.loads(requests[2].content) == {"expected_version": 1}
    assert all(b"owner" not in request.content for request in requests)


@pytest.mark.asyncio
async def test_review_adapter_keeps_private_reflection_server_side() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.method == "GET" and request.url.path.endswith("/reviews"):
            return httpx.Response(200, json=[{"review_id": "review-1"}])
        return httpx.Response(200, json={"review_id": "review-1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        await client.create_review(
            user_id=42,
            habit_id="habit-1",
            payload={
                "energy_answer": "more",
                "friction_answer": "less",
                "decision": "keep",
                "reviewed_at": _NOW.isoformat(),
                "reflection": "private words",
            },
            idempotency_key="offline-review-1",
        )
        listed = await client.list_reviews(user_id=42, habit_id="habit-1")
        fetched = await client.get_review(
            user_id=42,
            habit_id="habit-1",
            review_id="review-1",
        )
        cleared = await client.clear_review_reflection(
            user_id=42,
            habit_id="habit-1",
            review_id="review-1",
        )

    assert listed == [{"review_id": "review-1"}]
    assert fetched == {"review_id": "review-1"}
    assert cleared == {"review_id": "review-1"}
    assert requests[0].headers["Idempotency-Key"] == "offline-review-1"
    assert requests[-1].method == "DELETE"
    assert requests[-1].url.path.endswith("/reviews/review-1/reflection")


@pytest.mark.asyncio
async def test_reminder_adapter_preserves_retry_identity_and_due_evaluation() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.method == "GET" and request.url.path.endswith("/reminders"):
            return httpx.Response(200, json=[{"reminder_id": "reminder-1"}])
        if request.url.path == "/v1/reminders/due":
            return httpx.Response(200, json={"items": []})
        return httpx.Response(200, json={"reminder_id": "reminder-1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        await client.create_reminder(
            user_id=42,
            habit_id="habit-1",
            payload={"local_time": "08:00:00", "timezone": "America/Los_Angeles"},
            idempotency_key="offline-reminder-create-1",
        )
        reminders = await client.list_reminders(user_id=42, habit_id="habit-1")
        await client.update_reminder(
            user_id=42,
            habit_id="habit-1",
            reminder_id="reminder-1",
            payload={"expected_version": 0, "local_time": "09:00:00"},
            idempotency_key="offline-reminder-update-1",
        )
        await client.delete_reminder(
            user_id=42,
            habit_id="habit-1",
            reminder_id="reminder-1",
            expected_version=1,
            idempotency_key="offline-reminder-delete-1",
        )
        due = await client.reminders_due(user_id=42)

    assert reminders == [{"reminder_id": "reminder-1"}]
    assert due == {"items": []}
    write_requests = [request for request in requests if request.method != "GET"]
    assert [request.headers["Idempotency-Key"] for request in write_requests] == [
        "offline-reminder-create-1",
        "offline-reminder-update-1",
        "offline-reminder-delete-1",
    ]
    assert requests[-1].url.path == "/v1/reminders/due"


@pytest.mark.asyncio
async def test_collection_response_validation_applies_to_every_adapter_list() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"not": "a list"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        client = HttpHabitGoblinClient(_config(), http_client=http_client, now=lambda: _NOW)
        with pytest.raises(TypeError, match="non-list response"):
            await client.list_events(user_id=42, habit_id="habit-1")
