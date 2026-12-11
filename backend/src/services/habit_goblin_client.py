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
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Literal, cast
from urllib.parse import quote

import httpx

HABIT_GOBLIN_URL_ENV_VAR = "HABIT_GOBLIN_URL"
HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR = "HABIT_GOBLIN_TOKEN_SECRET"  # noqa: S105  # nosec B105
HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR = "HABIT_GOBLIN_TOKEN_ISSUER"  # noqa: S105  # nosec B105
HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR = "HABIT_GOBLIN_TOKEN_AUDIENCE"  # noqa: S105  # nosec B105

_DEFAULT_TOKEN_PARTY = "habit-goblin"  # noqa: S105  # nosec B105
_OWNER_TOKEN_LIFETIME = timedelta(minutes=10)
_MINIMUM_SECRET_BYTES = 16

HabitTransition = Literal["pause", "resume", "archive"]
JsonObject = dict[str, object]


@dataclass(frozen=True, slots=True)
class _RequestOptions:
    payload: JsonObject | None = None
    params: Mapping[str, str] | None = None
    idempotency_key: str | None = None


_DEFAULT_REQUEST_OPTIONS = _RequestOptions()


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

        base_url = _validated_base_url(raw_url)
        secret = environment.get(HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR, "").encode()
        if len(secret) < _MINIMUM_SECRET_BYTES:
            msg = (
                f"{HABIT_GOBLIN_TOKEN_SECRET_ENV_VAR} must contain at least "
                f"{_MINIMUM_SECRET_BYTES} bytes when {HABIT_GOBLIN_URL_ENV_VAR} is set"
            )
            raise ValueError(msg)

        issuer = environment.get(
            HABIT_GOBLIN_TOKEN_ISSUER_ENV_VAR,
            _DEFAULT_TOKEN_PARTY,
        ).strip()
        audience = environment.get(
            HABIT_GOBLIN_TOKEN_AUDIENCE_ENV_VAR,
            _DEFAULT_TOKEN_PARTY,
        ).strip()
        if not issuer or not audience:
            msg = "Habit Goblin token issuer and audience must not be empty"
            raise ValueError(msg)
        return cls(
            base_url=base_url,
            token_secret=secret,
            token_issuer=issuer,
            token_audience=audience,
        )


def _validated_base_url(raw_url: str) -> str:
    try:
        parsed = httpx.URL(raw_url)
    except httpx.InvalidURL as error:
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must be a valid HTTP(S) URL"
        raise ValueError(msg) from error
    if parsed.scheme not in {"http", "https"} or not parsed.host:
        msg = f"{HABIT_GOBLIN_URL_ENV_VAR} must be an absolute HTTP(S) URL"
        raise ValueError(msg)
    if parsed.query or parsed.fragment or parsed.userinfo:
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

    async def list_habits(self, *, user_id: int) -> list[JsonObject]:
        """List Habits from the authoritative owner-scoped service."""
        body = await self._request_json(
            user_id=user_id,
            method="GET",
            path="/v1/habits",
        )
        if not isinstance(body, list) or not all(isinstance(item, dict) for item in body):
            msg = "Habit Goblin returned a non-list response"
            raise TypeError(msg)
        return cast("list[JsonObject]", body)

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
