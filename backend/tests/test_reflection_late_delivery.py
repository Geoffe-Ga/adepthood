"""A reflection the phone gave up on is delivered late, never charged unseen (#3915).

``POST /journal/{id}/resonance`` commits its charge before it dials, and a
client that stops waiting does not stop the handler: neither uvicorn nor
Starlette's ``BaseHTTPMiddleware`` cancels an endpoint when the peer goes away.
So a pass the phone timed out on still runs to the end, saves its notes and
keeps its charge.

ADR 0012 settles what that charge buys: the reflection is delivered late. A
charge stands only when the pass persisted notes (an empty or demo pass is
refunded, a failed one is credited back), and the phone reads persisted notes
back from ``GET /journal/{id}/marginalia`` on every open of the entry and after
a timed-out pass. These tests hold both halves: the phone's giving up changes
nothing on the server, and what the charge paid for is there to be read.

The in-process test client runs the app inside the request's own task, so
cancelling that task would cancel the handler too, which a real disconnect
does not. The phone's giving up is therefore modelled as what it is to the
server: nobody awaits the response. The request runs as its own task, the test
stops waiting on it while the provider is still mid-dial, and only later lets
the provider answer.
"""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from models.marginalia import Marginalia
from models.user import User
from services import marginalia as marginalia_service
from services.botmason import LLMResponse
from services.usage import DEFAULT_MONTHLY_CAP

_BODY = "I walked to the river and the willow bent without breaking."
_QUOTE = "the willow bent without breaking"
_NOTES = json.dumps({"notes": [{"kind": "theme", "quote": _QUOTE, "note": "It holds."}]})
_NO_HITS = json.dumps({"hits": []})

# How long the phone's wait is modelled as lasting before it gives up: any
# positive moment works, since the provider is held until the test releases it.
_PHONE_GIVES_UP_AFTER_SECONDS = 0.05
_SETTLE_SECONDS = 10.0


class _HeldProvider:
    """A metered provider whose first dial waits until the test releases it."""

    def __init__(self) -> None:
        """Start with the dial neither reached nor released."""
        self.reached = asyncio.Event()
        self.release = asyncio.Event()

    async def __call__(
        self,
        user_message: str,
        _history: object,
        *,
        system_prompt: str | None = None,
        api_key: object = None,
    ) -> LLMResponse:
        """Hold the reflection's dial, then answer as a real (charged) provider."""
        del api_key
        task = f"{system_prompt or ''}\n{user_message}"
        is_detection = '"hits"' in task or "COMPLETED" in task
        if not is_detection:
            self.reached.set()
            await self.release.wait()
        return LLMResponse(
            text=_NO_HITS if is_detection else _NOTES,
            provider="openai",
            model="gpt-4o-mini",
            prompt_tokens=12,
            completion_tokens=4,
        )


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """Create an account and return its bearer headers."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {resp.json()['token']}"}


async def _messages_used(session: AsyncSession, username: str) -> int:
    """How many monthly messages the account has spent, read fresh."""
    session.expire_all()
    user = (
        await session.execute(select(User).where(col(User.email) == f"{username}@example.com"))
    ).scalar_one()
    return user.monthly_messages_used


@pytest.mark.asyncio
async def test_a_pass_the_phone_gave_up_on_is_saved_charged_and_readable_on_next_open(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The case #3915 names, end to end: gone client, saved notes, kept charge, late delivery."""
    provider = _HeldProvider()
    monkeypatch.setattr(marginalia_service, "generate_response", provider)
    headers = await _signup(async_client, "late-reader")
    created = await async_client.post("/journal/", json={"message": _BODY}, headers=headers)
    assert created.status_code == HTTPStatus.CREATED
    entry_id = int(created.json()["id"])

    passing = asyncio.create_task(
        async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    )
    await asyncio.wait_for(provider.reached.wait(), _SETTLE_SECONDS)
    # The phone gives up mid-generation: its wait ends with the dial in flight.
    done, _ = await asyncio.wait({passing}, timeout=_PHONE_GIVES_UP_AFTER_SECONDS)
    assert not done, "the pass answered before the phone gave up; nothing was proven"

    # The server carries on regardless: the provider answers, the pass settles.
    provider.release.set()
    abandoned = await asyncio.wait_for(passing, _SETTLE_SECONDS)
    assert abandoned.status_code == HTTPStatus.OK, abandoned.text

    # Saved and charged, although nobody read the answer.
    saved = (
        await db_session.execute(
            select(Marginalia).where(col(Marginalia.journal_entry_id) == entry_id)
        )
    ).scalars()
    assert [note.anchor_text for note in saved] == [_QUOTE]
    assert await _messages_used(db_session, "late-reader") == 1

    # Delivered late: the read the phone makes on its next open of the entry.
    reopened = await async_client.get(f"/journal/{entry_id}/marginalia", headers=headers)
    assert reopened.status_code == HTTPStatus.OK
    assert [item["anchor_text"] for item in reopened.json()["items"]] == [_QUOTE]
    assert abandoned.json()["remaining_messages"] == DEFAULT_MONTHLY_CAP - 1
