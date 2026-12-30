"""Signing in with, linking and unlinking a Workshop (Clerk) account (#4057, ADR 0016).

Everything runs through HTTP against real tokens from the local stand-in
issuer. The first section is the promise the rest is built on: with no issuer
configured, nothing about signing in is any different.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.auth_identity import AuthIdentity, AuthProvider
from models.user import User
from routers.auth import get_current_user
from services import clerk_sessions, workshop_link
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR, CLERK_PERMITTED_ORIGINS_ENV_VAR
from services.creek_vault_on_behalf_of import ON_BEHALF_OF_HEADER, on_behalf_of_headers
from services.email import RecordingEmailSender
from tests.helpers.oauth import PASSWORD, signup
from tests.helpers.password_reset import extract_reset_token
from tests.support.clerk_stand_in import ClerkStandIn, running_stand_in

LINK = "/auth/workshop-link"
ANY_ROUTE = "/auth/workshop-link"
WORKSHOP_USER = "user_2workshopAda"
OTHER_WORKSHOP_USER = "user_2workshopBea"
#: No account service is configured in this file, so Habit Goblin is not offered (ADR 0017).
HABITS_OFF = {"available": False, "allowed": False}

Headers = dict[str, str]


@pytest.fixture(autouse=True)
def _no_issuer(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Start every test with the feature off and no remembered keys."""
    monkeypatch.setenv("ENV", "development")
    monkeypatch.delenv(CLERK_ISSUER_URL_ENV_VAR, raising=False)
    monkeypatch.delenv(CLERK_PERMITTED_ORIGINS_ENV_VAR, raising=False)
    clerk_sessions.forget_signing_keys()
    yield
    clerk_sessions.forget_signing_keys()


@pytest.fixture
def workshop(monkeypatch: pytest.MonkeyPatch) -> Iterator[ClerkStandIn]:
    """The feature on, trusting a running stand-in issuer."""
    with running_stand_in() as stand_in:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, stand_in.issuer)
        yield stand_in


def _bearer(token: str) -> Headers:
    return {"Authorization": f"Bearer {token}"}


async def _link(client: AsyncClient, headers: Headers, token: str) -> Response:
    return await client.post(LINK, json={"session_token": token}, headers=headers)


async def _linked_subjects(session: AsyncSession) -> list[tuple[int, str]]:
    """Every Workshop link in the database, as (account, Clerk user)."""
    rows = await session.execute(
        select(AuthIdentity.user_id, AuthIdentity.subject)
        .where(AuthIdentity.provider == AuthProvider.CLERK)
        .order_by(col(AuthIdentity.id))
    )
    return [(row[0], row[1]) for row in rows]


async def _signed_up_and_linked(
    client: AsyncClient, workshop: ClerkStandIn, name: str = "ada"
) -> tuple[Headers, int]:
    headers, user_id = await signup(client, name)
    linked = await _link(client, headers, workshop.session_token(WORKSHOP_USER))
    assert linked.status_code == HTTPStatus.NO_CONTENT, linked.text
    return headers, user_id


# --- off unless configured ----------------------------------------------------


@pytest.mark.asyncio
async def test_with_no_issuer_nothing_changes(async_client: AsyncClient) -> None:
    """Password sign-in works, the link is not on offer, and a Workshop token is a 401."""
    headers, _ = await signup(async_client, "ada")
    with running_stand_in() as stand_in:
        token = stand_in.session_token(WORKSHOP_USER)

    status = await async_client.get(LINK, headers=headers)
    assert status.json() == {
        "available": False,
        "linked": False,
        "sign_in": None,
        "habits": HABITS_OFF,
    }
    assert (await _link(async_client, headers, token)).status_code == HTTPStatus.NOT_FOUND
    assert (await async_client.delete(LINK, headers=headers)).status_code == HTTPStatus.NOT_FOUND

    refused = await async_client.get(ANY_ROUTE, headers=_bearer(token))
    assert (refused.status_code, refused.json()) == (
        HTTPStatus.UNAUTHORIZED,
        {"detail": "unauthorized"},
    )
    login = await async_client.post(
        "/auth/login", json={"email": "ada@example.com", "password": PASSWORD}
    )
    assert login.status_code == HTTPStatus.OK
    assert (await async_client.get(ANY_ROUTE, headers=headers)).status_code == HTTPStatus.OK


# --- either token -------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_linked_workshop_session_is_that_account(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """Both tokens reach the same person, and the old one keeps working after linking."""
    headers, user_id = await _signed_up_and_linked(async_client, workshop)
    by_workshop = _bearer(workshop.session_token(WORKSHOP_USER))

    for each in (headers, by_workshop):
        assert await get_current_user(db_session, each["Authorization"]) == user_id
        assert (await async_client.get(ANY_ROUTE, headers=each)).status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_a_workshop_session_tied_to_nobody_is_refused(
    async_client: AsyncClient, workshop: ClerkStandIn, caplog: pytest.LogCaptureFixture
) -> None:
    """A valid Workshop sign-in is not an Adepthood account. The 401 says nothing more."""
    await _signed_up_and_linked(async_client, workshop)
    token = workshop.session_token(OTHER_WORKSHOP_USER)

    with caplog.at_level(logging.INFO):
        refused = await async_client.get(ANY_ROUTE, headers=_bearer(token))

    assert (refused.status_code, refused.json()) == (
        HTTPStatus.UNAUTHORIZED,
        {"detail": "unauthorized"},
    )
    reasons = [getattr(record, "reason", None) for record in caplog.records]
    assert "workshop_not_linked" in reasons
    assert token not in caplog.text


@pytest.mark.asyncio
async def test_a_bad_workshop_session_is_refused(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """Being linked does not excuse a token that fails verification."""
    await _signed_up_and_linked(async_client, workshop)
    expired = workshop.session_token(WORKSHOP_USER, exp=datetime.now(UTC) - timedelta(minutes=5))

    refused = await async_client.get(ANY_ROUTE, headers=_bearer(expired))

    assert refused.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [{"is_active": False}, {"deleted_at": datetime.now(UTC)}])
async def test_a_disabled_or_deleted_account_is_refused(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    change: dict[str, object],
) -> None:
    """The Workshop cannot open an account that Adepthood has closed."""
    _, user_id = await _signed_up_and_linked(async_client, workshop)
    await db_session.execute(update(User).where(col(User.id) == user_id).values(**change))
    await db_session.commit()

    refused = await async_client.get(
        ANY_ROUTE, headers=_bearer(workshop.session_token(WORKSHOP_USER))
    )

    assert refused.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_workshop_session_cannot_be_traded_for_a_long_lived_token(
    async_client: AsyncClient, workshop: ClerkStandIn
) -> None:
    """Refresh renews Adepthood's own token only; sixty seconds must not become thirty days."""
    await _signed_up_and_linked(async_client, workshop)

    refused = await async_client.post(
        "/auth/refresh", headers=_bearer(workshop.session_token(WORKSHOP_USER))
    )

    assert refused.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_one_workshop_sign_in_is_one_session_to_the_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
) -> None:
    """The vault's record names the sign-in, not each sixty-second token."""
    await _signed_up_and_linked(async_client, workshop)

    async def _stamp(session_id: str) -> str:
        token = workshop.session_token(WORKSHOP_USER, sid=session_id, jti=session_id[::-1])
        await get_current_user(db_session, f"Bearer {token}")
        return on_behalf_of_headers()[ON_BEHALF_OF_HEADER]

    first = await _stamp("sess_one")
    assert first == await _stamp("sess_one")
    assert first != await _stamp("sess_two")


# --- linking ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_linking_and_unlinking_show_in_the_status(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """Available, then linked, then not; and unlinking ends the Workshop's way in."""
    headers, user_id = await signup(async_client, "ada")
    before = await async_client.get(LINK, headers=headers)
    assert before.json() == {
        "available": True,
        "linked": False,
        "sign_in": None,
        "habits": HABITS_OFF,
    }

    token = workshop.session_token(WORKSHOP_USER)
    assert (await _link(async_client, headers, token)).status_code == HTTPStatus.NO_CONTENT
    linked = await async_client.get(LINK, headers=headers)
    assert linked.json() == {
        "available": True,
        "linked": True,
        "sign_in": None,
        "habits": HABITS_OFF,
    }
    assert await _linked_subjects(db_session) == [(user_id, WORKSHOP_USER)]

    unlinked = await async_client.delete(LINK, headers=headers)
    assert unlinked.status_code == HTTPStatus.NO_CONTENT
    assert await _linked_subjects(db_session) == []
    refused = await async_client.get(ANY_ROUTE, headers=_bearer(token))
    assert refused.status_code == HTTPStatus.UNAUTHORIZED
    assert (await async_client.get(ANY_ROUTE, headers=headers)).status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_linking_twice_and_unlinking_twice_are_harmless(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """A repeated tap, or a retry after a lost answer, changes nothing."""
    headers, user_id = await _signed_up_and_linked(async_client, workshop)

    again = await _link(async_client, headers, workshop.session_token(WORKSHOP_USER))
    assert again.status_code == HTTPStatus.NO_CONTENT
    assert await _linked_subjects(db_session) == [(user_id, WORKSHOP_USER)]

    for _ in range(2):
        unlinked = await async_client.delete(LINK, headers=headers)
        assert unlinked.status_code == HTTPStatus.NO_CONTENT


@pytest.mark.asyncio
async def test_a_second_workshop_account_must_wait_for_the_first_to_be_unlinked(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """Swapping is two deliberate steps, so nobody ends up with a link they cannot see."""
    headers, user_id = await _signed_up_and_linked(async_client, workshop)

    refused = await _link(async_client, headers, workshop.session_token(OTHER_WORKSHOP_USER))

    assert refused.status_code == HTTPStatus.CONFLICT
    assert refused.json() == {"detail": "workshop_account_already_linked"}
    assert await _linked_subjects(db_session) == [(user_id, WORKSHOP_USER)]


@pytest.mark.asyncio
async def test_linking_needs_a_valid_workshop_session(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """A bad proof is a 400: a 401 would tell the app its own sign-in had ended."""
    headers, _ = await signup(async_client, "ada")
    expired = workshop.session_token(WORKSHOP_USER, exp=datetime.now(UTC) - timedelta(minutes=5))

    refused = await _link(async_client, headers, expired)

    assert refused.status_code == HTTPStatus.BAD_REQUEST
    assert refused.json() == {"detail": "invalid_workshop_session"}
    assert await _linked_subjects(db_session) == []


@pytest.mark.asyncio
async def test_linking_needs_an_adepthood_session(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """Nobody at all, and a Workshop session on its own, are both turned away."""
    _, user_id = await _signed_up_and_linked(async_client, workshop)
    token = workshop.session_token(OTHER_WORKSHOP_USER)

    anonymous = await _link(async_client, {}, token)
    by_workshop = await _link(async_client, _bearer(workshop.session_token(WORKSHOP_USER)), token)

    assert anonymous.status_code == by_workshop.status_code == HTTPStatus.UNAUTHORIZED
    assert await _linked_subjects(db_session) == [(user_id, WORKSHOP_USER)]


@pytest.mark.asyncio
async def test_a_race_for_one_workshop_account_has_one_winner(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two accounts linking the same Workshop user at once: the database picks one."""
    _, ada = await _signed_up_and_linked(async_client, workshop, "ada")
    bea_headers, _ = await signup(async_client, "bea")
    seen: list[str] = []
    real = workshop_link.find_linked_user_id

    async def _sees_nobody_the_first_time(session: AsyncSession, clerk_user_id: str) -> int | None:
        seen.append(clerk_user_id)
        return None if len(seen) == 1 else await real(session, clerk_user_id)

    monkeypatch.setattr(workshop_link, "find_linked_user_id", _sees_nobody_the_first_time)
    lost = await _link(async_client, bea_headers, workshop.session_token(WORKSHOP_USER))

    assert lost.status_code == HTTPStatus.CONFLICT
    assert lost.json() == {"detail": "workshop_account_in_use"}
    assert await _linked_subjects(db_session) == [(ada, WORKSHOP_USER)]


@pytest.mark.asyncio
async def test_the_key_fetch_holds_no_database_connection(
    async_client: AsyncClient,
    workshop: ClerkStandIn,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The issuer may be slow; a slow issuer must not use up the connection pool."""
    headers, _ = await signup(async_client, "ada")
    open_transactions: list[bool] = []
    sessions: list[AsyncSession] = []
    commit = AsyncSession.commit

    async def _remember(self: AsyncSession) -> None:
        sessions.append(self)
        await commit(self)

    monkeypatch.setattr(AsyncSession, "commit", _remember)
    fetch = clerk_sessions._fetch_key_document  # noqa: SLF001

    def _observed(jwks_url: str) -> dict[str, object]:
        open_transactions.append(any(session.in_transaction() for session in sessions))
        return fetch(jwks_url)

    monkeypatch.setattr(clerk_sessions, "_fetch_key_document", _observed)
    linked = await _link(async_client, headers, workshop.session_token(WORKSHOP_USER))

    assert linked.status_code == HTTPStatus.NO_CONTENT
    assert sessions
    assert open_transactions == [False]


@pytest.mark.asyncio
@pytest.mark.usefixtures("workshop")
async def test_linking_is_limited_like_login(async_client: AsyncClient) -> None:
    """Five tries a minute, then a wait."""
    headers, _ = await signup(async_client, "ada")

    answers = [(await _link(async_client, headers, "not-a-token")).status_code for _ in range(6)]

    assert answers == [HTTPStatus.BAD_REQUEST] * 5 + [HTTPStatus.TOO_MANY_REQUESTS]


# --- never the last way in ----------------------------------------------------


async def _leave_no_password(session: AsyncSession, user_id: int) -> None:
    """An account that never had a password, as one made by the Workshop will be."""
    await session.execute(update(User).where(col(User.id) == user_id).values(password_hash="!"))
    await session.commit()


@pytest.mark.asyncio
async def test_the_last_way_to_sign_in_cannot_be_unlinked(
    async_client: AsyncClient, db_session: AsyncSession, workshop: ClerkStandIn
) -> None:
    """With no password and no other provider, unlinking would lock the person out."""
    headers, user_id = await _signed_up_and_linked(async_client, workshop)
    await _leave_no_password(db_session, user_id)

    refused = await async_client.delete(LINK, headers=headers)

    assert refused.status_code == HTTPStatus.CONFLICT
    assert refused.json() == {"detail": "only_way_to_sign_in"}
    assert await _linked_subjects(db_session) == [(user_id, WORKSHOP_USER)]


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", [AuthProvider.GOOGLE, AuthProvider.APPLE])
async def test_another_provider_is_a_way_to_sign_in(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    provider: AuthProvider,
) -> None:
    """Google or Apple is enough to let the Workshop link go, and stays linked itself."""
    headers, user_id = await _signed_up_and_linked(async_client, workshop)
    await _leave_no_password(db_session, user_id)
    db_session.add(
        AuthIdentity(
            user_id=user_id,
            provider=provider,
            subject="social-subject",
            email_at_link_time="ada@example.com",
        )
    )
    await db_session.commit()

    unlinked = await async_client.delete(LINK, headers=headers)

    assert unlinked.status_code == HTTPStatus.NO_CONTENT
    left = (await db_session.execute(select(AuthIdentity.provider))).scalars().all()
    assert left == [provider]


# --- a password reset signs out everywhere ------------------------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("wire_email_sender")
async def test_a_password_reset_removes_the_workshop_link(
    async_client: AsyncClient,
    db_session: AsyncSession,
    workshop: ClerkStandIn,
    email_sender: RecordingEmailSender,
) -> None:
    """Someone who got in and linked their own Workshop account does not survive the reset."""
    await _signed_up_and_linked(async_client, workshop)
    await async_client.post("/auth/password-reset/request", json={"email": "ada@example.com"})
    reset_token = extract_reset_token(email_sender.sent[-1].body)

    reset = await async_client.post(
        "/auth/password-reset/confirm",
        json={
            "token": reset_token,
            "new_password": "a-completely-new-passphrase",  # pragma: allowlist secret
        },
    )

    assert reset.status_code == HTTPStatus.OK, reset.text
    assert await _linked_subjects(db_session) == []
    refused = await async_client.get(
        ANY_ROUTE, headers=_bearer(workshop.session_token(WORKSHOP_USER))
    )
    assert refused.status_code == HTTPStatus.UNAUTHORIZED
