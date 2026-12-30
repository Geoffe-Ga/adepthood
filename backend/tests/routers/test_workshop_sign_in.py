"""Linking by signing in to the Workshop from Settings (#4058, ADR 0016).

The app opens the Workshop's sign-in page and brings back a one-time code. Every
test here trades one with the local stand-in issuer over real HTTP, so the code,
its PKCE verifier, the signature and the published keys are all real.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Any

import httpx
import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from models.auth_identity import AuthIdentity, AuthProvider
from services import clerk_sessions
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR
from services.clerk_sign_in import CLERK_OAUTH_CLIENT_ID_ENV_VAR
from tests.helpers.oauth import signup
from tests.support.clerk_stand_in import (
    AUTHORIZE_PATH,
    CLIENT_ID,
    ClerkStandIn,
    native_claims,
    running_stand_in,
    s256,
)

LINK = "/auth/workshop-link"
#: No account service is configured in this file, so Habit Goblin is not offered (ADR 0017).
HABITS_OFF = {"available": False, "allowed": False}
WORKSHOP_USER = "user_2workshopAda"
REDIRECT = "https://app.example.com/workshop-link"
VERIFIER = "correct-horse-battery-staple-and-then-some-more"
OTHER_VERIFIER = "another-attempt-altogether-made-by-somebody-else"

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


def _signed_in(workshop: ClerkStandIn, user_id: str = WORKSHOP_USER) -> dict[str, str]:
    """What the app holds after ``user_id`` signed in on the Workshop's page."""
    code = workshop.code_for(user_id, challenge=s256(VERIFIER), redirect_uri=REDIRECT)
    return {"code": code, "code_verifier": VERIFIER, "redirect_uri": REDIRECT}


async def _link(client: AsyncClient, headers: Headers, sign_in: dict[str, str]) -> Response:
    return await client.post(LINK, json={"sign_in": sign_in}, headers=headers)


async def _subjects(session: AsyncSession) -> list[str]:
    rows = await session.execute(
        select(AuthIdentity.subject).where(AuthIdentity.provider == AuthProvider.CLERK)
    )
    return list(rows.scalars())


# --- the offer ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_offer_says_how_to_start(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """The app is told which page to open and which client it is, and nothing else."""
    headers, _ = await signup(async_client, "ada")

    status = await async_client.get(LINK, headers=headers)

    assert status.json() == {
        "available": True,
        "linked": False,
        "sign_in": {
            "authorization_endpoint": f"{workshop.issuer}{AUTHORIZE_PATH}",
            "client_id": CLIENT_ID,
        },
        "habits": HABITS_OFF,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("client_id", ["", "   "])
async def test_no_client_means_no_offer(
    async_client: AsyncClient,
    workshop: ClerkStandIn,
    monkeypatch: pytest.MonkeyPatch,
    client_id: str,
) -> None:
    """Without a registered client there is no page to open, and a code is refused unasked."""
    monkeypatch.setenv(CLERK_OAUTH_CLIENT_ID_ENV_VAR, client_id)
    headers, _ = await signup(async_client, "ada")

    status = await async_client.get(LINK, headers=headers)
    refused = await _link(async_client, headers, _signed_in(workshop))

    assert status.json() == {
        "available": True,
        "linked": False,
        "sign_in": None,
        "habits": HABITS_OFF,
    }
    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert workshop.trades == []


@pytest.mark.asyncio
async def test_a_client_with_no_issuer_is_still_off(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The issuer is the switch. A client id alone turns nothing on."""
    monkeypatch.setenv(CLERK_OAUTH_CLIENT_ID_ENV_VAR, CLIENT_ID)
    headers, _ = await signup(async_client, "ada")

    status = await async_client.get(LINK, headers=headers)

    assert status.json() == {
        "available": False,
        "linked": False,
        "sign_in": None,
        "habits": HABITS_OFF,
    }


# --- finishing a sign-in ------------------------------------------------------


@pytest.mark.asyncio
async def test_a_finished_sign_in_links_that_person(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """The code becomes the Clerk user it was issued to, and Clerk is sent no more than it needs."""
    headers, _ = await signup(async_client, "ada")
    sign_in = _signed_in(workshop)

    linked = await _link(async_client, headers, sign_in)

    assert linked.status_code == HTTPStatus.NO_CONTENT, linked.text
    assert await _subjects(db_session) == [WORKSHOP_USER]
    assert workshop.trades == [
        {**sign_in, "grant_type": "authorization_code", "client_id": CLIENT_ID}
    ]
    status = await async_client.get(LINK, headers=headers)
    assert status.json()["linked"] is True


@pytest.mark.asyncio
async def test_a_code_works_once(async_client: AsyncClient, workshop: ClerkStandIn) -> None:
    """Somebody who saw the code go by cannot use it after the person did."""
    ada, _ = await signup(async_client, "ada")
    bea, _ = await signup(async_client, "bea")
    sign_in = _signed_in(workshop)
    assert (await _link(async_client, ada, sign_in)).status_code == HTTPStatus.NO_CONTENT

    again = await _link(async_client, bea, sign_in)

    assert (again.status_code, again.json()) == (
        HTTPStatus.BAD_REQUEST,
        {"detail": "invalid_workshop_session"},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        {"code": "never-issued"},
        {"code_verifier": OTHER_VERIFIER},
        {"redirect_uri": "https://elsewhere.example.com/"},
    ],
    ids=["code", "verifier", "address"],
)
async def test_every_half_of_the_proof_has_to_match(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    change: dict[str, str],
) -> None:
    """A code is worth nothing without the secret and the address it was made for."""
    headers, _ = await signup(async_client, "ada")

    refused = await _link(async_client, headers, {**_signed_in(workshop), **change})

    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert refused.json() == {"detail": "invalid_workshop_session"}
    assert await _subjects(db_session) == []


# --- what the answer has to say -----------------------------------------------

# Fixed instants, so every test process collects the same cases.
_LONG_AGO = int(datetime(2020, 1, 1, tzinfo=UTC).timestamp())
_FAR_OFF = int(datetime(2100, 1, 1, tzinfo=UTC).timestamp())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "claims",
    [
        {"aud": "another-program"},
        {"aud": None},
        {"iss": "https://clerk.example.com"},
        {"exp": _LONG_AGO},
        {"exp": None},
        {"iat": _FAR_OFF},
        {"sub": None},
        {"sub": "client_2notAPerson"},
        {"email_verified": False},
        {"email_verified": "true"},
    ],
    ids=lambda claims: "-".join(f"{name}={value}" for name, value in claims.items())[:40],
)
async def test_an_identity_that_does_not_check_out_links_nobody(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    claims: dict[str, Any],
) -> None:
    """The right signature is not enough. It must name a proven person, for this app, now."""
    headers, _ = await signup(async_client, "ada")
    workshop.identity_claims = claims

    refused = await _link(async_client, headers, _signed_in(workshop))

    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert await _subjects(db_session) == []


@pytest.mark.asyncio
async def test_a_clock_a_moment_ahead_is_forgiven(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """The token is read the second it is made, so clocks need not agree exactly."""
    headers, _ = await signup(async_client, "ada")
    workshop.identity_claims = {"iat": datetime.now(UTC) + timedelta(seconds=3)}

    linked = await _link(async_client, headers, _signed_in(workshop))

    assert linked.status_code == HTTPStatus.NO_CONTENT


@pytest.mark.asyncio
async def test_a_forged_identity_links_nobody(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """Signed by a key the issuer never published, under the name of one it did."""
    headers, _ = await signup(async_client, "ada")
    forged = type(workshop.key)("forger").sign(
        {**native_claims(workshop.issuer, WORKSHOP_USER), "aud": CLIENT_ID}, kid=workshop.key.kid
    )
    workshop.token_answer = (HTTPStatus.OK, json.dumps({"id_token": forged}).encode())

    refused = await _link(async_client, headers, _signed_in(workshop))

    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert await _subjects(db_session) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        (HTTPStatus.INTERNAL_SERVER_ERROR, b"{}"),
        (HTTPStatus.OK, b"not json"),
        (HTTPStatus.OK, b"[]"),
        (HTTPStatus.OK, b'{"access_token": "standin-access"}'),
        (HTTPStatus.OK, b'{"id_token": 7}'),
        (HTTPStatus.OK, b'{"id_token": "not-a-token"}'),
    ],
    ids=["error", "not-json", "not-an-object", "no-identity", "a-number", "not-a-token"],
)
async def test_an_unusable_answer_is_a_refusal_not_a_crash(
    async_client: AsyncClient, workshop: ClerkStandIn, answer: tuple[HTTPStatus, bytes]
) -> None:
    """Whatever Clerk says, the person gets the one message that lets them try again."""
    headers, _ = await signup(async_client, "ada")
    workshop.token_answer = answer

    refused = await _link(async_client, headers, _signed_in(workshop))

    assert (refused.status_code, refused.json()) == (
        HTTPStatus.BAD_REQUEST,
        {"detail": "invalid_workshop_session"},
    )


@pytest.mark.asyncio
async def test_an_unreachable_issuer_is_a_refusal(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """Clerk being down stops linking. It stops nobody's sign-in."""
    headers, _ = await signup(async_client, "ada")
    sign_in = _signed_in(workshop)
    workshop.stop()

    refused = await _link(async_client, headers, sign_in)

    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert (await async_client.get(LINK, headers=headers)).status_code == HTTPStatus.OK


# --- one proof, kept quiet ----------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("both", [True, False], ids=["both", "neither"])
async def test_exactly_one_proof_is_taken(
    async_client: AsyncClient, workshop: ClerkStandIn, both: bool
) -> None:
    """Two proofs might name two people, and none names nobody."""
    headers, _ = await signup(async_client, "ada")
    body: dict[str, object] = (
        {"sign_in": _signed_in(workshop), "session_token": workshop.session_token("user_2other")}
        if both
        else {}
    )

    refused = await async_client.post(LINK, json=body, headers=headers)

    assert refused.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert workshop.trades == []


@pytest.mark.asyncio
async def test_a_refusal_logs_why_and_never_the_code(
    async_client: AsyncClient, workshop: ClerkStandIn, caplog: pytest.LogCaptureFixture
) -> None:
    """An operator sees the reason. Neither half of the code reaches a log."""
    headers, _ = await signup(async_client, "ada")
    sign_in = {**_signed_in(workshop), "code_verifier": OTHER_VERIFIER}

    with caplog.at_level(logging.DEBUG):
        await _link(async_client, headers, sign_in)

    refusals = [r for r in caplog.records if r.getMessage() == "clerk_sign_in_refused"]
    assert [vars(record)["reason"] for record in refusals] == ["code_refused"]
    logged = " ".join(str(vars(record)) for record in caplog.records)
    assert sign_in["code"] not in logged
    assert OTHER_VERIFIER not in logged


@pytest.mark.asyncio
async def test_no_transaction_is_open_while_clerk_is_asked(
    async_client: AsyncClient, workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Clerk may be slow; a slow Clerk must not use up the connection pool."""
    headers, _ = await signup(async_client, "ada")
    sessions: list[AsyncSession] = []
    open_transactions: list[bool] = []
    commit = AsyncSession.commit
    post = httpx.AsyncClient.post

    async def _remember(self: AsyncSession) -> None:
        sessions.append(self)
        await commit(self)

    async def _observed(self: AsyncClient, url: str, **kwargs: Any) -> Response:  # noqa: ANN401
        if url.startswith(workshop.issuer):
            open_transactions.append(any(session.in_transaction() for session in sessions))
        return await post(self, url, **kwargs)

    monkeypatch.setattr(AsyncSession, "commit", _remember)
    monkeypatch.setattr(httpx.AsyncClient, "post", _observed)
    linked = await _link(async_client, headers, _signed_in(workshop))

    assert linked.status_code == HTTPStatus.NO_CONTENT
    assert sessions
    assert open_transactions == [False]
