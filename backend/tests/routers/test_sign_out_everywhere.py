"""``POST /auth/sign-out-everywhere``: one request ends every session an account has.

Logging out on a device forgets the token there and cancels nothing, so a token
that got out goes on working for up to thirty days. This is what cancels it, for
somebody who still has the account but not the token's whereabouts.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Any

import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.auth_identity import AuthIdentity
from models.user import User
from routers import auth
from services import clerk_sessions
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR
from tests.helpers.oauth import PASSWORD, signup
from tests.support.clerk_stand_in import ClerkStandIn, running_stand_in

SIGN_OUT = "/auth/sign-out-everywhere"
WORKSHOP_USER = "user_2workshopAda"

Headers = dict[str, str]


def _bearer(token: str) -> Headers:
    return {"Authorization": f"Bearer {token}"}


def _claims(headers: Headers) -> dict[str, Any]:
    token = headers["Authorization"].removeprefix("Bearer ")
    claims: dict[str, Any] = jwt.decode(token, auth.SECRET_KEY, algorithms=["HS256"])
    return claims


def _signed(claims: dict[str, Any]) -> Headers:
    return _bearer(jwt.encode(claims, auth.SECRET_KEY, algorithm="HS256"))


async def _email_of(session: AsyncSession, user_id: int) -> str:
    result = await session.execute(select(User.email).where(col(User.id) == user_id))
    return result.scalar_one()


async def _log_in(client: AsyncClient, email: str) -> Headers:
    answer = await client.post("/auth/login", json={"email": email, "password": PASSWORD})
    assert answer.status_code == HTTPStatus.OK, answer.text
    return _bearer(answer.json()["token"])


async def _opens(client: AsyncClient, headers: Headers) -> bool:
    """Whether ``headers`` still get in; anything but in or a 401 fails the test."""
    answer = await client.get("/auth/workshop-link", headers=headers)
    assert answer.status_code in {HTTPStatus.OK, HTTPStatus.UNAUTHORIZED}, answer.text
    return answer.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_it_needs_a_session(async_client: AsyncClient) -> None:
    """Nobody can sign out an account they are not signed in to."""
    answer = await async_client.post(SIGN_OUT)
    assert answer.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_every_session_ends_and_signing_in_again_works(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The one that asked, the one on another device, and nobody else's."""
    phone, user_id = await signup(async_client, "ada")
    laptop = await _log_in(async_client, await _email_of(db_session, user_id))
    neighbour, _ = await signup(async_client, "bea")
    assert await _opens(async_client, laptop)

    answer = await async_client.post(SIGN_OUT, headers=phone)

    assert (answer.status_code, answer.content) == (HTTPStatus.NO_CONTENT, b"")
    assert not await _opens(async_client, phone)
    assert not await _opens(async_client, laptop)
    assert await _opens(async_client, neighbour)
    fresh = await _log_in(async_client, await _email_of(db_session, user_id))
    assert await _opens(async_client, fresh)


@pytest.mark.asyncio
async def test_a_cancelled_token_cannot_renew_itself(async_client: AsyncClient) -> None:
    """Refreshing is how a token outlives its month, so it has to end too."""
    headers, _ = await signup(async_client, "ada")
    await async_client.post(SIGN_OUT, headers=headers)

    renewed = await async_client.post("/auth/refresh", headers=headers)

    assert renewed.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_token_that_cannot_say_when_it_was_made_is_refused(
    async_client: AsyncClient,
) -> None:
    """It might be the one that got out. It works until somebody signs out everywhere."""
    headers, _ = await signup(async_client, "ada")
    undated = _signed({key: value for key, value in _claims(headers).items() if key != "iat"})
    assert await _opens(async_client, undated)

    await async_client.post(SIGN_OUT, headers=headers)

    assert not await _opens(async_client, undated)


@pytest.mark.asyncio
async def test_the_moment_itself_belongs_to_the_old_sessions(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A token made at the very instant of the sign-out is refused; one just after is not."""
    headers, user_id = await signup(async_client, "ada")
    await async_client.post(SIGN_OUT, headers=headers)
    row = await db_session.execute(
        select(User.signed_out_everywhere_at).where(col(User.id) == user_id)
    )
    moment = row.scalar_one()
    assert moment is not None
    claims = {**_claims(headers), "jti": "another"}

    same_instant = _signed({**claims, "iat": moment.replace(tzinfo=UTC).timestamp()})
    just_after = _signed({**claims, "iat": moment.replace(tzinfo=UTC).timestamp() + 0.001})

    assert not await _opens(async_client, same_instant)
    assert await _opens(async_client, just_after)


@pytest.fixture
def workshop(monkeypatch: pytest.MonkeyPatch) -> Iterator[ClerkStandIn]:
    """A running stand-in for the Workshop's sign-in, trusted by the backend."""
    monkeypatch.setenv("ENV", "development")
    clerk_sessions.forget_signing_keys()
    with running_stand_in() as stand_in:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, stand_in.issuer)
        yield stand_in
    clerk_sessions.forget_signing_keys()


@pytest.mark.asyncio
async def test_a_workshop_session_from_before_ends_and_the_link_stays(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """The account it is linked to is still theirs, so it stays a way back in."""
    headers, user_id = await signup(async_client, "ada")
    before = workshop.session_token(WORKSHOP_USER)
    linked = await async_client.post(
        "/auth/workshop-link", json={"session_token": before}, headers=headers
    )
    assert linked.status_code == HTTPStatus.NO_CONTENT, linked.text
    assert await _opens(async_client, _bearer(before))

    await async_client.post(SIGN_OUT, headers=headers)

    assert not await _opens(async_client, _bearer(before))
    links = await db_session.execute(
        select(AuthIdentity.subject).where(col(AuthIdentity.user_id) == user_id)
    )
    assert list(links.scalars()) == [WORKSHOP_USER]
    later = datetime.now(UTC) + timedelta(seconds=2)
    assert await _opens(async_client, _bearer(workshop.session_token(WORKSHOP_USER, iat=later)))
