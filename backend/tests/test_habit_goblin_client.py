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
    HttpHabitGoblinClient,
)

_NOW = datetime(2026, 12, 11, 10, tzinfo=UTC)
_SECRET = "test-only-habit-goblin-secret"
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
                HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR: "short",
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
