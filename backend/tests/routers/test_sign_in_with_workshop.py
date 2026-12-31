"""Signing in to Adepthood with a linked Workshop account (ADR 0016).

Nobody is signed in when these requests are made, so the Workshop's answer is the
only proof there is. Every test trades a one-time code with the local stand-in
issuer over real HTTP. What that answer must look like is pinned beside linking,
in ``test_workshop_sign_in.py``; these tests are about whose account it opens.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from datetime import UTC, datetime
from http import HTTPStatus
from typing import Any

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.user import User
from services import clerk_sessions
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR
from services.clerk_sign_in import CLERK_OAUTH_CLIENT_ID_ENV_VAR
from tests.helpers.oauth import signup
from tests.support.clerk_stand_in import (
    AUTHORIZE_PATH,
    CLIENT_ID,
    ClerkStandIn,
    running_stand_in,
    s256,
)

SIGN_IN = "/auth/workshop-sign-in"
LINK = "/auth/workshop-link"
WORKSHOP_USER = "user_2workshopAda"
REDIRECT = "https://app.example.com/workshop-link"
VERIFIER = "correct-horse-battery-staple-and-then-some-more"
OTHER_VERIFIER = "another-attempt-altogether-made-by-somebody-else"
FAILED = {"detail": "workshop_sign_in_failed"}
NOT_LINKED = {"detail": "workshop_sign_in_not_linked"}

Headers = dict[str, str]


@pytest.fixture(autouse=True)
def _unconfigured(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Start every test with nothing configured and no remembered keys."""
    monkeypatch.setenv("ENV", "development")
    monkeypatch.delenv(CLERK_ISSUER_URL_ENV_VAR, raising=False)
    monkeypatch.delenv(CLERK_OAUTH_CLIENT_ID_ENV_VAR, raising=False)
    clerk_sessions.forget_signing_keys()
    yield
    clerk_sessions.forget_signing_keys()


@pytest.fixture
def workshop(monkeypatch: pytest.MonkeyPatch) -> Iterator[ClerkStandIn]:
    """A running stand-in, trusted, with Adepthood registered as its client."""
    with running_stand_in() as stand_in:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, stand_in.issuer)
        monkeypatch.setenv(CLERK_OAUTH_CLIENT_ID_ENV_VAR, CLIENT_ID)
        yield stand_in


def _finished(workshop: ClerkStandIn, user_id: str = WORKSHOP_USER) -> dict[str, str]:
    """What the app holds after ``user_id`` signed in on the Workshop's page."""
    code = workshop.code_for(user_id, challenge=s256(VERIFIER), redirect_uri=REDIRECT)
    return {"code": code, "code_verifier": VERIFIER, "redirect_uri": REDIRECT}


async def _sign_in(client: AsyncClient, finished: dict[str, str]) -> Response:
    return await client.post(SIGN_IN, json=finished)


async def _linked(client: AsyncClient, workshop: ClerkStandIn, name: str) -> tuple[Headers, int]:
    """An account linked to ``WORKSHOP_USER``."""
    headers, user_id = await signup(client, name)
    answer = await client.post(LINK, json={"sign_in": _finished(workshop)}, headers=headers)
    assert answer.status_code == HTTPStatus.NO_CONTENT, answer.text
    return headers, user_id


async def _accounts(session: AsyncSession) -> int:
    return (await session.execute(select(func.count()).select_from(User))).scalar_one()


# --- whether it is on offer ---------------------------------------------------


@pytest.mark.asyncio
async def test_anyone_may_ask_how_to_start(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """The log-in screen asks before anybody is signed in, and is told nothing about anybody."""
    answer = await async_client.get(SIGN_IN)

    assert (answer.status_code, answer.json()) == (
        HTTPStatus.OK,
        {
            "sign_in": {
                "authorization_endpoint": f"{workshop.issuer}{AUTHORIZE_PATH}",
                "client_id": CLIENT_ID,
            }
        },
    )


@pytest.mark.asyncio
async def test_where_it_is_not_configured_there_is_no_way_in(async_client: AsyncClient) -> None:
    """No offer, and a code sent anyway opens nothing."""
    assert (await async_client.get(SIGN_IN)).json() == {"sign_in": None}

    refused = await _sign_in(
        async_client, {"code": "any", "code_verifier": VERIFIER, "redirect_uri": REDIRECT}
    )

    assert (refused.status_code, refused.json()) == (
        HTTPStatus.BAD_REQUEST,
        FAILED,
    )


# --- whose account it opens ---------------------------------------------------


@pytest.mark.asyncio
async def test_a_linked_person_gets_their_own_account(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """An ordinary session, of the account that made the link and no other."""
    await signup(async_client, "bea")
    _, ada = await _linked(async_client, workshop, "ada")

    answer = await _sign_in(async_client, _finished(workshop))

    assert answer.status_code == HTTPStatus.OK, answer.text
    body = answer.json()
    assert (body["user_id"], body["timezone"]) == (ada, "UTC")
    opened = await async_client.get(LINK, headers={"Authorization": f"Bearer {body['token']}"})
    assert opened.json()["linked"] is True


@pytest.mark.asyncio
async def test_an_unlinked_person_gets_nothing_even_with_a_matching_address(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """The link is the only thing that says whose account it is.

    Anybody can make a Workshop account, so an address in Clerk's answer, verified
    or not, neither opens the account that has it nor makes a new one.
    """
    await signup(async_client, "ada")
    before = await _accounts(db_session)
    workshop.identity_claims = {"email": "ada@example.com", "email_verified": True}

    refused = await _sign_in(async_client, _finished(workshop))

    assert (refused.status_code, refused.json()) == (HTTPStatus.CONFLICT, NOT_LINKED)
    assert await _accounts(db_session) == before


@pytest.mark.asyncio
async def test_unlinking_closes_the_door(async_client: AsyncClient, workshop: ClerkStandIn) -> None:
    """Somebody who takes the link away cannot be signed in through it again."""
    headers, _ = await _linked(async_client, workshop, "ada")
    assert (await async_client.delete(LINK, headers=headers)).status_code == HTTPStatus.NO_CONTENT

    refused = await _sign_in(async_client, _finished(workshop))

    assert (refused.status_code, refused.json()) == (HTTPStatus.CONFLICT, NOT_LINKED)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "gate", [{"is_active": False}, {"deleted_at": datetime(2026, 1, 1, tzinfo=UTC)}]
)
async def test_a_closed_account_reads_as_one_never_linked(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    gate: dict[str, Any],
) -> None:
    """The same bytes, so the answer does not say which accounts were closed."""
    _, ada = await _linked(async_client, workshop, "ada")
    await db_session.execute(update(User).where(col(User.id) == ada).values(**gate))
    await db_session.commit()

    refused = await _sign_in(async_client, _finished(workshop))

    assert (refused.status_code, refused.json()) == (HTTPStatus.CONFLICT, NOT_LINKED)


# --- the proof ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_code_signs_in_once(async_client: AsyncClient, workshop: ClerkStandIn) -> None:
    """Somebody who saw it go by cannot use it afterwards."""
    await _linked(async_client, workshop, "ada")
    finished = _finished(workshop)
    assert (await _sign_in(async_client, finished)).status_code == HTTPStatus.OK

    again = await _sign_in(async_client, finished)

    assert (again.status_code, again.json()) == (
        HTTPStatus.BAD_REQUEST,
        FAILED,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        {"code": "never-issued"},
        {"code_verifier": OTHER_VERIFIER},
        {"redirect_uri": "https://elsewhere.example.com/workshop-link"},
    ],
    ids=["code", "verifier", "address"],
)
async def test_a_stolen_code_is_worth_nothing_alone(
    async_client: AsyncClient, workshop: ClerkStandIn, change: dict[str, str]
) -> None:
    """The secret stayed in the browser that began, and the address is part of the deal."""
    await _linked(async_client, workshop, "ada")

    refused = await _sign_in(async_client, {**_finished(workshop), **change})

    assert refused.status_code == HTTPStatus.BAD_REQUEST


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "claims",
    [
        {"aud": "another-program"},
        {"iss": "https://clerk.example.com"},
        {"email_verified": False},
        {"act": {"sub": "user_2somebodyElse"}},
    ],
    ids=["for-another-program", "another-issuer", "unproven-address", "somebody-acting-as-them"],
)
async def test_an_identity_that_does_not_check_out_opens_nothing(
    async_client: AsyncClient, workshop: ClerkStandIn, claims: dict[str, Any]
) -> None:
    """The right person's id is not enough when the rest of the answer is wrong."""
    await _linked(async_client, workshop, "ada")
    workshop.identity_claims = claims

    refused = await _sign_in(async_client, _finished(workshop))

    assert refused.status_code == HTTPStatus.BAD_REQUEST


@pytest.mark.asyncio
async def test_a_workshop_session_alone_is_not_enough(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """Sixty seconds must not become thirty days: only a finished sign-in counts here."""
    await _linked(async_client, workshop, "ada")

    refused = await async_client.post(
        SIGN_IN, json={"session_token": workshop.session_token(WORKSHOP_USER)}
    )

    assert refused.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_nothing_secret_reaches_the_log(
    async_client: AsyncClient, workshop: ClerkStandIn, caplog: pytest.LogCaptureFixture
) -> None:
    """Which account and what became of it, never the code, its secret or the new token."""
    caplog.set_level(logging.DEBUG)
    _, ada = await _linked(async_client, workshop, "ada")
    good, stranger = _finished(workshop), _finished(workshop, "user_2stranger")

    token = (await _sign_in(async_client, good)).json()["token"]
    await _sign_in(async_client, stranger)

    written = "\n".join(str(vars(record)) for record in caplog.records)
    for secret in (good["code"], stranger["code"], VERIFIER, token):
        assert secret not in written
    records = [record for record in caplog.records if record.message == "workshop_sign_in"]
    assert [(getattr(r, "user_id", None), getattr(r, "outcome", None)) for r in records] == [
        (ada, "signed_in"),
        (None, "not_linked"),
    ]


# --- signing out everywhere ---------------------------------------------------


@pytest.mark.asyncio
async def test_it_is_the_way_back_in_after_signing_out_everywhere(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """The old session stays dead, and nobody needed their password."""
    headers, ada = await _linked(async_client, workshop, "ada")
    await async_client.post("/auth/sign-out-everywhere", headers=headers)

    answer = await _sign_in(async_client, _finished(workshop))

    assert (answer.status_code, answer.json()["user_id"]) == (HTTPStatus.OK, ada)
    opened = {"Authorization": f"Bearer {answer.json()['token']}"}
    assert (await async_client.get(LINK, headers=opened)).status_code == HTTPStatus.OK
    assert (await async_client.get(LINK, headers=headers)).status_code == HTTPStatus.UNAUTHORIZED
