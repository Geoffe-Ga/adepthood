"""Thin authenticated HTTP client for the Habit Goblin service.

The Habit Goblin owns Habit records and lifecycle rules.  This module owns
only Adepthood's side of the transport seam: deployment configuration,
authenticated-user-to-owner mapping, and HTTP serialization.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Literal, cast
from urllib.parse import quote

import httpx

HABIT_GOBLIN_URL_ENV_VAR = "HABIT_GOBLIN_URL"
HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR = (  # pragma: allowlist secret
    "HABIT_GOBLIN_TOKEN_SECRET"  # noqa: S105  # nosec B105
)
HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR = "HABIT_GOBLIN_TOKEN_ISSUER"  # noqa: S105  # nosec B105
HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR = "HABIT_GOBLIN_TOKEN_AUDIENCE"  # noqa: S105  # nosec B105

_DEFAULT_TOKEN_PARTY = "habit-goblin"  # noqa: S105  # nosec B105
_OWNER_TOKEN_LIFETIME = timedelta(minutes=10)
_MINIMUM_SECRET_BYTES = 16

HabitTransition = Literal["pause", "resume", "archive"]
JsonObject = dict[str, object]


class HabitGoblinUnavailableError(RuntimeError):
    """The authoritative service could not confirm a required operation."""


@dataclass(frozen=True, slots=True)
class _RequestOptions:
    payload: JsonObject | None = None
    params: Mapping[str, str] | None = None
    idempotency_key: str | None = None


_DEFAULT_REQUEST_OPTIONS = _RequestOptions()


@dataclass(slots=True)
class _HttpPool:
    client: httpx.AsyncClient | None = None


_HTTP_POOL = _HttpPool()


@dataclass(frozen=True, slots=True)
class HabitGoblinConfig:
    """Validated connection details for the optional Habit Goblin adapter."""

    base_url: str
    token_secret: bytes
    token_issuer: str = _DEFAULT_TOKEN_PARTY
    token_audience: str = _DEFAULT_TOKEN_PARTY

    @classmethod
    def from_environment(cls, environment: Mapping[str, str]) -> HabitGoblinConfig | None:
        """Load configuration, returning ``None`` when the integration is off."""
        raw_url = environment.get(HABIT_GOBLIN_URL_ENV_VAR, "").strip()
        if not raw_url:
            return None

        return cls(
            base_url=_validated_base_url(raw_url),
            token_secret=_required_token_secret(environment),
            token_issuer=_required_token_party(environment, HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR),
            token_audience=_required_token_party(
                environment,
                HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR,
            ),
        )


def _required_token_secret(environment: Mapping[str, str]) -> bytes:
    secret = environment.get(HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR, "").encode()
    if len(secret) < _MINIMUM_SECRET_BYTES:
        msg = (
            f"{HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR} must contain at least "
            f"{_MINIMUM_SECRET_BYTES} bytes when {HABIT_GOBLIN_URL_ENV_VAR} is set"
        )
        raise ValueError(msg)
    return secret


def _required_token_party(environment: Mapping[str, str], variable: str) -> str:
    value = environment.get(variable, _DEFAULT_TOKEN_PARTY).strip()
    if not value:
        msg = "Habit Goblin token issuer and audience must not be empty"
        raise ValueError(msg)
    return value


def _parse_base_url(raw_url: str) -> httpx.URL:
    try:
        return httpx.URL(raw_url)
    except httpx.InvalidURL as error:
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must be a valid HTTP(S) URL"
        raise ValueError(msg) from error


def _validated_base_url(raw_url: str) -> str:
    parsed = _parse_base_url(raw_url)
    if parsed.scheme not in {"http", "https"}:
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must be an absolute HTTP(S) URL"
        raise ValueError(msg)
    if not parsed.host:
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must be an absolute HTTP(S) URL"
        raise ValueError(msg)
    if any((parsed.query, parsed.fragment, parsed.userinfo)):
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must not contain credentials, query, or fragment"
        raise ValueError(msg)
    return raw_url.rstrip("/")


def _owner_id(user_id: int) -> str:
    if isinstance(user_id, bool) or user_id < 1:
        msg = "Adepthood user id must be a positive integer"
        raise ValueError(msg)
    return f"adepthood:user:{user_id}"


def _base64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


class HttpHabitGoblinClient:
    """Owner-scoped transport adapter with no Habit business logic."""

    def __init__(
        self,
        config: HabitGoblinConfig,
        *,
        http_client: httpx.AsyncClient,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        """Bind validated configuration to a caller-owned async HTTP client."""
        self._config = config
        self._http_client = http_client
        self._now = now

    async def get_habit(self, *, user_id: int, habit_id: str) -> JsonObject:
        """Read one Habit owned by the authenticated Adepthood user."""
        return await self._request(
            user_id=user_id,
            method="GET",
            path=f"/v1/habits/{quote(habit_id, safe='')}",
        )

    async def erase_account(self, *, user_id: int) -> JsonObject:
        """Erase all Habit-domain data owned by one Adepthood account."""
        try:
            return await self._request(
                user_id=user_id,
                method="DELETE",
                path="/v1/account",
            )
        except (httpx.HTTPError, TypeError, ValueError) as error:
            raise HabitGoblinUnavailableError from error

    async def export_account(self, *, user_id: int) -> JsonObject:
        """Export all Habit-domain data owned by one Adepthood account."""
        try:
            return await self._request(
                user_id=user_id,
                method="GET",
                path="/v1/export",
            )
        except (httpx.HTTPError, TypeError, ValueError) as error:
            raise HabitGoblinUnavailableError from error

    async def list_habits(self, *, user_id: int) -> list[JsonObject]:
        """List Habits from the authoritative owner-scoped service."""
        return await self._request_list(
            user_id=user_id,
            path="/v1/habits",
        )

    async def create_habit(
        self,
        *,
        user_id: int,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Forward a validated creation payload to the owning service."""
        return await self._request(
            user_id=user_id,
            method="POST",
            path="/v1/habits",
            options=_RequestOptions(
                payload=payload,
                idempotency_key=idempotency_key,
            ),
        )

    async def transition_habit(
        self,
        *,
        user_id: int,
        habit_id: str,
        transition: HabitTransition,
        occurred_at: datetime,
    ) -> JsonObject:
        """Forward an explicit lifecycle transition for one owned Habit."""
        return await self._request(
            user_id=user_id,
            method="POST",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/transitions/{transition}"),
            options=_RequestOptions(payload={"occurred_at": occurred_at.isoformat()}),
        )

    async def today(
        self,
        *,
        user_id: int,
        timezone: str,
        local_date: date | None = None,
    ) -> JsonObject:
        """Read authoritative due evaluation for the user's local day."""
        params = {"timezone": timezone}
        if local_date is not None:
            params["local_date"] = local_date.isoformat()
        return await self._request(
            user_id=user_id,
            method="GET",
            path="/v1/habits/today",
            options=_RequestOptions(params=params),
        )

    async def create_event(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Record one idempotent observation in the authoritative service."""
        return await self._request(
            user_id=user_id,
            method="POST",
            path=f"/v1/habits/{quote(habit_id, safe='')}/events",
            options=_RequestOptions(payload=payload, idempotency_key=idempotency_key),
        )

    async def list_events(self, *, user_id: int, habit_id: str) -> list[JsonObject]:
        """List authoritative observations for one owned Habit."""
        return await self._request_list(
            user_id=user_id,
            path=f"/v1/habits/{quote(habit_id, safe='')}/events",
        )

    async def update_event(
        self,
        *,
        user_id: int,
        habit_id: str,
        event_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Forward one idempotent optimistic event correction."""
        return await self._request(
            user_id=user_id,
            method="PATCH",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/events/{quote(event_id, safe='')}"),
            options=_RequestOptions(payload=payload, idempotency_key=idempotency_key),
        )

    async def delete_event(
        self,
        *,
        user_id: int,
        habit_id: str,
        event_id: str,
        expected_version: int,
        idempotency_key: str,
    ) -> JsonObject:
        """Forward one idempotent optimistic event deletion."""
        return await self._request(
            user_id=user_id,
            method="DELETE",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/events/{quote(event_id, safe='')}"),
            options=_RequestOptions(
                payload={"expected_version": expected_version},
                idempotency_key=idempotency_key,
            ),
        )

    async def create_review(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Submit one idempotent experiment review and decision."""
        return await self._request(
            user_id=user_id,
            method="POST",
            path=f"/v1/habits/{quote(habit_id, safe='')}/reviews",
            options=_RequestOptions(payload=payload, idempotency_key=idempotency_key),
        )

    async def list_reviews(self, *, user_id: int, habit_id: str) -> list[JsonObject]:
        """List authoritative experiment reviews for one owned Habit."""
        return await self._request_list(
            user_id=user_id,
            path=f"/v1/habits/{quote(habit_id, safe='')}/reviews",
        )

    async def get_review(
        self,
        *,
        user_id: int,
        habit_id: str,
        review_id: str,
    ) -> JsonObject:
        """Read one authoritative experiment review."""
        return await self._request(
            user_id=user_id,
            method="GET",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/reviews/{quote(review_id, safe='')}"),
        )

    async def clear_review_reflection(
        self,
        *,
        user_id: int,
        habit_id: str,
        review_id: str,
    ) -> JsonObject:
        """Purge private reflection text while retaining decision history."""
        return await self._request(
            user_id=user_id,
            method="DELETE",
            path=(
                f"/v1/habits/{quote(habit_id, safe='')}/reviews/"
                f"{quote(review_id, safe='')}/reflection"
            ),
        )

    async def create_reminder(
        self,
        *,
        user_id: int,
        habit_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Create one idempotent wall-clock reminder."""
        return await self._request(
            user_id=user_id,
            method="POST",
            path=f"/v1/habits/{quote(habit_id, safe='')}/reminders",
            options=_RequestOptions(payload=payload, idempotency_key=idempotency_key),
        )

    async def list_reminders(
        self,
        *,
        user_id: int,
        habit_id: str,
    ) -> list[JsonObject]:
        """List authoritative reminders for one owned Habit."""
        return await self._request_list(
            user_id=user_id,
            path=f"/v1/habits/{quote(habit_id, safe='')}/reminders",
        )

    async def update_reminder(
        self,
        *,
        user_id: int,
        habit_id: str,
        reminder_id: str,
        payload: JsonObject,
        idempotency_key: str,
    ) -> JsonObject:
        """Forward one idempotent optimistic reminder correction."""
        return await self._request(
            user_id=user_id,
            method="PATCH",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/reminders/{quote(reminder_id, safe='')}"),
            options=_RequestOptions(payload=payload, idempotency_key=idempotency_key),
        )

    async def delete_reminder(
        self,
        *,
        user_id: int,
        habit_id: str,
        reminder_id: str,
        expected_version: int,
        idempotency_key: str,
    ) -> JsonObject:
        """Forward one idempotent optimistic reminder deletion."""
        return await self._request(
            user_id=user_id,
            method="DELETE",
            path=(f"/v1/habits/{quote(habit_id, safe='')}/reminders/{quote(reminder_id, safe='')}"),
            options=_RequestOptions(
                payload={"expected_version": expected_version},
                idempotency_key=idempotency_key,
            ),
        )

    async def reminders_due(self, *, user_id: int) -> JsonObject:
        """Read the authoritative lifecycle-aware dispatch evaluation."""
        return await self._request(
            user_id=user_id,
            method="GET",
            path="/v1/reminders/due",
        )

    async def _request_list(
        self,
        *,
        user_id: int,
        path: str,
    ) -> list[JsonObject]:
        body = await self._request_json(user_id=user_id, method="GET", path=path)
        if not isinstance(body, list) or not all(isinstance(item, dict) for item in body):
            msg = "Habit Goblin returned a non-list response"
            raise TypeError(msg)
        return cast("list[JsonObject]", body)

    async def _request(
        self,
        *,
        user_id: int,
        method: str,
        path: str,
        options: _RequestOptions = _DEFAULT_REQUEST_OPTIONS,
    ) -> JsonObject:
        body = await self._request_json(
            user_id=user_id,
            method=method,
            path=path,
            options=options,
        )
        if not isinstance(body, dict):
            msg = "Habit Goblin returned a non-object response"
            raise TypeError(msg)
        return cast("JsonObject", body)

    async def _request_json(
        self,
        *,
        user_id: int,
        method: str,
        path: str,
        options: _RequestOptions = _DEFAULT_REQUEST_OPTIONS,
    ) -> object:
        headers = {"Authorization": f"Bearer {self._owner_token(user_id)}"}
        if options.idempotency_key is not None:
            headers["Idempotency-Key"] = options.idempotency_key
        response = await self._http_client.request(
            method,
            f"{self._config.base_url}{path}",
            headers=headers,
            json=options.payload,
            params=options.params,
        )
        response.raise_for_status()
        return response.json()

    def _owner_token(self, user_id: int) -> str:
        now = self._now().astimezone(UTC)
        payload = json.dumps(
            {
                "aud": self._config.token_audience,
                "exp": int((now + _OWNER_TOKEN_LIFETIME).timestamp()),
                "iss": self._config.token_issuer,
                "sub": _owner_id(user_id),
            },
            separators=(",", ":"),
            sort_keys=True,
        ).encode()
        encoded_payload = _base64url(payload)
        signature = hmac.new(
            self._config.token_secret,
            encoded_payload.encode(),
            hashlib.sha256,
        ).digest()
        return f"{encoded_payload}.{_base64url(signature)}"


def get_habit_goblin_client() -> HttpHabitGoblinClient | None:
    """Resolve the optional backend-only adapter with one shared transport pool."""
    try:
        config = HabitGoblinConfig.from_environment(os.environ)
    except ValueError:
        return None
    if config is None:
        return None
    if _HTTP_POOL.client is None:
        _HTTP_POOL.client = httpx.AsyncClient(timeout=10.0)
    return HttpHabitGoblinClient(config, http_client=_HTTP_POOL.client)


def habit_goblin_is_configured() -> bool:
    """Return whether this deployment declares the authoritative integration."""
    return bool(os.environ.get(HABIT_GOBLIN_URL_ENV_VAR, "").strip())


async def close_habit_goblin_http_pool() -> None:
    """Close the lazily allocated Habit Goblin transport on app shutdown."""
    client, _HTTP_POOL.client = _HTTP_POOL.client, None
    if client is not None:
        await client.aclose()
