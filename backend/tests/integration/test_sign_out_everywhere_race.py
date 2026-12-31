"""Renewing a token while its account signs out everywhere, on a real PostgreSQL.

Renewal checks a token, cancels it and makes a new one. Whoever holds a stolen
token can renew it at any moment, and if the sign-out lands between the check and
the making, the new token is dated after it and outlives it. SQLite with one
shared session cannot express that. Here the renewal is held at exactly that
point, on a session of its own.
"""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from routers import auth
from tests.helpers.oauth import signup

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from tests.integration.session_per_request import SessionPerRequest

pytestmark = pytest.mark.integration


@pytest.mark.asyncio
async def test_a_renewal_already_under_way_does_not_outlive_the_sign_out(
    pair: SessionPerRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The renewal passed its check first, and still comes away with nothing that works."""
    headers, _ = await signup(pair.client, "renewal_race")
    cancel: Callable[..., Awaitable[None]] = auth._revoke_token_payload  # noqa: SLF001
    checked = asyncio.Event()
    signed_out = asyncio.Event()

    async def _held(*args: object) -> None:
        checked.set()
        await signed_out.wait()
        await cancel(*args)

    monkeypatch.setattr(auth, "_revoke_token_payload", _held)
    renewal = asyncio.create_task(pair.client.post("/auth/refresh", headers=headers))
    await checked.wait()

    ended = await pair.client.post("/auth/sign-out-everywhere", headers=headers)
    signed_out.set()
    renewed = await renewal

    assert ended.status_code == HTTPStatus.NO_CONTENT
    assert renewed.status_code == HTTPStatus.UNAUTHORIZED
