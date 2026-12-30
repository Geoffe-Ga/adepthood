"""Operator access to a writer's vault: consent first, a reason, the owner told (#3887).

Pinned here, against the real routes and an injected clock:

* **The owner's own grant** opens at once for 2, 8 or 24 hours, and the owner
  is told (a notice row for the request and for the opening, and an email).
* **An operator's request** needs the admin role, a vault, and no other grant
  standing; it is pending, the owner is told at once (never the note in the
  email), and it opens on approval, or 24 hours later, unless declined.
  ``security_incident`` opens at once and is told at once.
* **Stop now** and the end time both end it; the token's status follows.
* **No opening without a notice**, on every path that opens.
* The note is the owner's to read verbatim, and reaches no log.
"""

from __future__ import annotations

import inspect
import logging
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Final

import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.vault_access_log import VaultOperatorReason
from models.user import User
from models.vault_operator_grant import (
    GrantEventKind,
    VaultOperatorGrantEvent,
    VaultOperatorGrantNotice,
)
from services import vault_operator_grants
from services.email import RecordingEmailSender
from services.oauth_authorization import OAUTH_ISSUER_ENV_VAR
from services.oauth_tokens import AgentTokenClaims, TokenStatus, agent_subject
from services.user_vault_config import store_vault_config
from services.vault_access_due import VaultContacts
from services.vault_operator_grants import (
    MAX_TOKEN_LIFETIME,
    OPERATOR_REQUEST_DELAY,
    GrantMailer,
    GrantRefusal,
    GrantRefusedError,
    GrantRequest,
    GrantState,
    advance_operator_grants,
    approve_grant,
    grant,
    operator_token_status,
    start_grant,
    stop_grant,
    vault_token_active,
)
from tests.helpers import oauth as oauth_flow

pytestmark = pytest.mark.usefixtures("wire_email_sender")

_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_KEY: Final = "operator-grant-vault-key-0123456789"  # pragma: allowlist secret
_NOTE: Final = "SENTINEL_NOTE You asked us to find your March entries."
_SECRET: Final = "operator-grant-test-secret"  # pragma: allowlist secret
_T0: Final = datetime(2026, 12, 1, 10, 0, tzinfo=UTC)


async def _signup(client: AsyncClient, name: str) -> tuple[dict[str, str], int]:
    """A fresh account: its bearer header and id."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


async def _with_vault(session: AsyncSession, user_id: int) -> None:
    """Give the account a vault of its own."""
    await store_vault_config(
        session, user_id, vault_url="https://grants.vaults.example", api_key=_KEY
    )
    await session.commit()


async def _admin(client: AsyncClient, session: AsyncSession) -> dict[str, str]:
    """An operator account with the admin role; its bearer header."""
    headers, user_id = await _signup(client, "operator")
    await session.execute(update(User).where(col(User.id) == user_id).values(is_admin=True))
    await session.commit()
    return headers


async def _events(session: AsyncSession, user_id: int) -> list[tuple[str, str]]:
    """The account's lifecycle events as (grant id, event), in order written."""
    result = await session.execute(
        select(VaultOperatorGrantEvent.grant_id, VaultOperatorGrantEvent.event)
        .where(col(VaultOperatorGrantEvent.user_id) == user_id)
        .order_by(col(VaultOperatorGrantEvent.id))
    )
    return [(row[0], row[1]) for row in result.all()]


async def _notices(session: AsyncSession, user_id: int) -> list[tuple[str, str, bool]]:
    """The account's notices as (grant id, event, emailed)."""
    result = await session.execute(
        select(
            VaultOperatorGrantNotice.grant_id,
            VaultOperatorGrantNotice.event,
            VaultOperatorGrantNotice.emailed,
        )
        .where(col(VaultOperatorGrantNotice.user_id) == user_id)
        .order_by(col(VaultOperatorGrantNotice.id))
        .execution_options(populate_existing=True)
    )
    return [(row[0], row[1], row[2]) for row in result.all()]


async def _every_opening_was_told(session: AsyncSession) -> None:
    """The invariant: each ``opened`` event has an ``opened`` notice for its grant."""
    opened = await session.execute(
        select(VaultOperatorGrantEvent.grant_id).where(
            col(VaultOperatorGrantEvent.event) == GrantEventKind.OPENED.value
        )
    )
    told = await session.execute(
        select(VaultOperatorGrantNotice.grant_id).where(
            col(VaultOperatorGrantNotice.event) == GrantEventKind.OPENED.value
        )
    )
    assert set(opened.scalars().all()) <= set(told.scalars().all())


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


@pytest.fixture
def caplog_info(caplog: pytest.LogCaptureFixture) -> Iterator[pytest.LogCaptureFixture]:
    """Every record the app's own loggers emit at their production level and above.

    INFO, not DEBUG: below it the test lane's SQLite driver traces every bound
    parameter, which no deployed database driver here does.
    """
    with caplog.at_level(logging.INFO):
        yield caplog


# --- the owner's own grant --------------------------------------------------------


@pytest.mark.asyncio
async def test_the_owner_lets_support_look_for_two_hours_and_is_told(
    async_client: AsyncClient, db_session: AsyncSession, email_sender: RecordingEmailSender
) -> None:
    """Open at once, for exactly the hours chosen; a notice and an email for each step."""
    headers, user_id = await _signup(async_client, "owner_gives")
    await _with_vault(db_session, user_id)

    response = await async_client.post("/vault/operator-grants", json={"hours": 2}, headers=headers)

    assert response.status_code == HTTPStatus.CREATED
    body = response.json()
    assert body["state"] == "open"
    assert body["reason"] == "owner_requested_support"
    assert body["owner_initiated"] is True
    assert body["note"] is None
    opened_at = datetime.fromisoformat(body["opened_at"])
    assert datetime.fromisoformat(body["ends_at"]) - opened_at == timedelta(hours=2)
    grant_id = body["grant_id"]
    assert await _events(db_session, user_id) == [(grant_id, "requested"), (grant_id, "opened")]
    assert await _notices(db_session, user_id) == [
        (grant_id, "requested", True),
        (grant_id, "opened", True),
    ]
    assert len(email_sender.sent) == 2
    await _every_opening_was_told(db_session)


@pytest.mark.parametrize("hours", [1, 3, 25])
@pytest.mark.asyncio
async def test_only_two_eight_or_twenty_four_hours(
    async_client: AsyncClient, db_session: AsyncSession, hours: int
) -> None:
    """Any other length is refused before anything is written."""
    headers, user_id = await _signup(async_client, f"owner_hours_{hours}")
    await _with_vault(db_session, user_id)

    response = await async_client.post(
        "/vault/operator-grants", json={"hours": hours}, headers=headers
    )

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _events(db_session, user_id) == []


@pytest.mark.asyncio
async def test_stop_now_ends_it_and_a_second_stop_is_refused(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Revoked at once; there is nothing left to stop."""
    headers, user_id = await _signup(async_client, "owner_stops")
    await _with_vault(db_session, user_id)
    grant_id = (
        await async_client.post("/vault/operator-grants", json={"hours": 8}, headers=headers)
    ).json()["grant_id"]

    stopped = await async_client.post(f"/vault/operator-grants/{grant_id}/stop", headers=headers)
    again = await async_client.post(f"/vault/operator-grants/{grant_id}/stop", headers=headers)

    assert stopped.json()["state"] == "revoked"
    assert stopped.json()["grant_id"] == grant_id
    assert again.status_code == HTTPStatus.CONFLICT
    assert again.json()["detail"] == "grant_not_open"


# --- the operator's request --------------------------------------------------------


@pytest.mark.asyncio
async def test_an_operator_request_is_pending_told_at_once_and_never_emails_the_note(
    async_client: AsyncClient,
    db_session: AsyncSession,
    email_sender: RecordingEmailSender,
    caplog_info: pytest.LogCaptureFixture,
) -> None:
    """Pending for 24 hours; the owner reads the note verbatim; no log or email carries it."""
    owner_headers, user_id = await _signup(async_client, "owner_asked")
    await _with_vault(db_session, user_id)
    admin = await _admin(async_client, db_session)

    asked = await async_client.post(
        "/admin/vault-operator-grants",
        json={"user_id": user_id, "reason": "owner_data_recovery", "note": _NOTE},
        headers=admin,
    )

    assert asked.status_code == HTTPStatus.CREATED
    assert asked.json()["state"] == "pending"
    assert _NOTE not in asked.text
    listed = (await async_client.get("/vault/operator-grants", headers=owner_headers)).json()
    assert listed[0]["state"] == "pending"
    assert listed[0]["note"] == _NOTE
    assert listed[0]["reason_label"] == "You asked to recover your writing"
    requested_at = datetime.fromisoformat(listed[0]["requested_at"])
    assert datetime.fromisoformat(listed[0]["opens_at"]) - requested_at == OPERATOR_REQUEST_DELAY
    assert [(n[1], n[2]) for n in await _notices(db_session, user_id)] == [("requested", True)]
    assert len(email_sender.sent) == 1
    assert "SENTINEL_NOTE" not in str(email_sender.sent[0])
    spoken = [r.name for r in caplog_info.records if "SENTINEL_NOTE" in r.getMessage()]
    assert spoken == []
    leaks = [r.name for r in caplog_info.records if "SENTINEL_NOTE" in str(r.__dict__)]
    assert leaks == []


@pytest.mark.asyncio
async def test_approving_opens_it_now_for_the_hours_asked(
    async_client: AsyncClient, db_session: AsyncSession, email_sender: RecordingEmailSender
) -> None:
    """The issue's Tuesday: requested, approved, open for two hours from the approval."""
    owner_headers, user_id = await _signup(async_client, "owner_approves")
    await _with_vault(db_session, user_id)
    admin = await _admin(async_client, db_session)
    grant_id = (
        await async_client.post(
            "/admin/vault-operator-grants",
            json={"user_id": user_id, "reason": "owner_data_recovery", "note": _NOTE, "hours": 2},
            headers=admin,
        )
    ).json()["grant_id"]

    approved = await async_client.post(
        "/vault/operator-grants/standing/approve", headers=owner_headers
    )

    body = approved.json()
    assert body["state"] == "open"
    assert body["grant_id"] == grant_id
    assert datetime.fromisoformat(body["ends_at"]) - datetime.fromisoformat(
        body["opened_at"]
    ) == timedelta(hours=2)
    assert [n[1] for n in await _notices(db_session, user_id)] == ["requested", "opened"]
    assert len(email_sender.sent) == 2
    await _every_opening_was_told(db_session)


@pytest.mark.asyncio
async def test_declining_ends_it_without_opening(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """One tap declines; it never opens, and the clock does not open it later."""
    owner_headers, user_id = await _signup(async_client, "owner_declines")
    await _with_vault(db_session, user_id)
    admin = await _admin(async_client, db_session)
    grant_id = (
        await async_client.post(
            "/admin/vault-operator-grants",
            json={"user_id": user_id, "reason": "owner_requested_support", "note": _NOTE},
            headers=admin,
        )
    ).json()["grant_id"]

    declined = await async_client.post(
        "/vault/operator-grants/standing/decline", headers=owner_headers
    )
    await advance_operator_grants(
        _factory(db_session),
        GrantMailer(sender=RecordingEmailSender()),
        clock=lambda: datetime.now(UTC) + OPERATOR_REQUEST_DELAY + timedelta(hours=1),
    )

    assert declined.json()["state"] == "declined"
    assert declined.json()["grant_id"] == grant_id
    assert [e[1] for e in await _events(db_session, user_id)] == ["requested", "declined"]


@pytest.mark.asyncio
async def test_a_security_incident_opens_at_once_and_is_told_at_once(
    async_client: AsyncClient, db_session: AsyncSession, email_sender: RecordingEmailSender
) -> None:
    """No delay, and no quiet: the owner hears of the request and the opening together."""
    _, user_id = await _signup(async_client, "owner_incident")
    await _with_vault(db_session, user_id)
    admin = await _admin(async_client, db_session)

    asked = await async_client.post(
        "/admin/vault-operator-grants",
        json={"user_id": user_id, "reason": "security_incident", "note": _NOTE},
        headers=admin,
    )

    assert asked.json()["state"] == "open"
    assert [n[1] for n in await _notices(db_session, user_id)] == ["requested", "opened"]
    assert len(email_sender.sent) == 2
    await _every_opening_was_told(db_session)


@pytest.mark.asyncio
async def test_the_admin_route_needs_the_admin_role(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A writer cannot ask for another writer's vault."""
    _, user_id = await _signup(async_client, "owner_target")
    await _with_vault(db_session, user_id)
    stranger, _ = await _signup(async_client, "not_an_operator")

    response = await async_client.post(
        "/admin/vault-operator-grants",
        json={"user_id": user_id, "reason": "security_incident", "note": _NOTE},
        headers=stranger,
    )

    assert response.status_code == HTTPStatus.FORBIDDEN
    assert await _events(db_session, user_id) == []


@pytest.mark.asyncio
async def test_an_account_without_a_vault_is_refused(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """There is nothing to read, so there is nothing to grant."""
    _, user_id = await _signup(async_client, "owner_no_vault")
    admin = await _admin(async_client, db_session)

    response = await async_client.post(
        "/admin/vault-operator-grants",
        json={"user_id": user_id, "reason": "owner_requested_support", "note": _NOTE},
        headers=admin,
    )

    assert response.status_code == HTTPStatus.CONFLICT
    assert response.json()["detail"] == "no_vault"
    assert await _events(db_session, user_id) == []


@pytest.mark.asyncio
async def test_only_one_grant_stands_at_a_time(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A second request while one is pending or open is refused, by either side."""
    owner_headers, user_id = await _signup(async_client, "owner_one_at_a_time")
    await _with_vault(db_session, user_id)
    admin = await _admin(async_client, db_session)
    body = {"user_id": user_id, "reason": "owner_requested_support", "note": _NOTE}
    await async_client.post("/admin/vault-operator-grants", json=body, headers=admin)

    second = await async_client.post("/admin/vault-operator-grants", json=body, headers=admin)
    own = await async_client.post(
        "/vault/operator-grants", json={"hours": 2}, headers=owner_headers
    )

    assert second.status_code == own.status_code == HTTPStatus.CONFLICT
    assert second.json()["detail"] == "grant_already_active"
    assert [e[1] for e in await _events(db_session, user_id)] == ["requested"]


# --- the clock ---------------------------------------------------------------------


async def _bound_account(session: AsyncSession, client: AsyncClient, name: str) -> int:
    """An account with a vault, for the service-level clock tests."""
    _, user_id = await _signup(client, name)
    await _with_vault(session, user_id)
    return user_id


@pytest.mark.asyncio
async def test_a_pending_request_opens_after_24_hours_and_tells_the_owner(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Not a minute early; at 24 hours, opened, with its notice and email."""
    user_id = await _bound_account(db_session, async_client, "clock_opens")
    sender = RecordingEmailSender()
    mailer = GrantMailer(sender=sender)
    request = GrantRequest(
        user_id=user_id,
        reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT,
        hours=2,
        requester_id=1,
        note=_NOTE,
    )
    view = await start_grant(db_session, request, now=_T0, mailer=mailer)

    await advance_operator_grants(
        _factory(db_session),
        mailer,
        clock=lambda: _T0 + OPERATOR_REQUEST_DELAY - timedelta(minutes=1),
    )
    early = await grant(db_session, view.grant_id)
    await advance_operator_grants(
        _factory(db_session), mailer, clock=lambda: _T0 + OPERATOR_REQUEST_DELAY
    )
    due = await grant(db_session, view.grant_id)

    assert early is not None
    assert early.state is GrantState.PENDING
    assert due is not None
    assert due.state is GrantState.OPEN
    assert len(sender.sent) == 2
    await _every_opening_was_told(db_session)


@pytest.mark.asyncio
async def test_an_open_grant_ends_at_its_end_and_its_token_with_it(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Active inside the window; withdrawn after the end, after a stop, or before it opened."""
    user_id = await _bound_account(db_session, async_client, "clock_ends")
    mailer = GrantMailer(sender=RecordingEmailSender())
    request = GrantRequest(
        user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=2
    )
    view = await start_grant(db_session, request, now=_T0, mailer=mailer)
    subject = await agent_subject(db_session, user_id, secret=_SECRET)

    def claims(issued: datetime, who: str = subject) -> AgentTokenClaims:
        return AgentTokenClaims(
            subject=who, client_id=f"operator-grant:{view.grant_id}", issued_at=issued
        )

    async def status(issued: datetime, now: datetime, who: str = subject) -> TokenStatus:
        return await operator_token_status(db_session, claims(issued, who), secret=_SECRET, now=now)

    inside = _T0 + timedelta(minutes=30)
    assert await status(inside, inside) is TokenStatus.ACTIVE
    assert await status(_T0 - timedelta(minutes=5), inside) is TokenStatus.GRANT_WITHDRAWN
    assert await status(inside, inside, who="someone-else") is TokenStatus.UNKNOWN_SUBJECT
    assert await status(inside, _T0 + timedelta(hours=2)) is TokenStatus.GRANT_WITHDRAWN

    await advance_operator_grants(
        _factory(db_session), mailer, clock=lambda: _T0 + timedelta(hours=2)
    )
    ended = await grant(db_session, view.grant_id)
    assert ended is not None
    assert ended.state is GrantState.ENDED


@pytest.mark.asyncio
async def test_an_operators_token_check_owes_the_owner_a_copy_of_the_read(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The vault asks before it serves an operator, and a yes owes a log copy (#4151)."""
    user_id = await _bound_account(db_session, async_client, "operator_contact")
    request = GrantRequest(
        user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=2
    )
    mailer = GrantMailer(sender=RecordingEmailSender())
    view = await start_grant(db_session, request, now=_T0, mailer=mailer)
    claims = AgentTokenClaims(
        subject=await agent_subject(db_session, user_id, secret=_SECRET),
        client_id=f"operator-grant:{view.grant_id}",
        issued_at=_T0 + timedelta(minutes=1),
    )
    contacts = VaultContacts()
    monkeypatch.setattr(vault_operator_grants, "VAULT_CONTACTS", contacts)

    late = _T0 + timedelta(hours=3)
    await operator_token_status(db_session, claims, secret=_SECRET, now=late)
    assert contacts.take() == {}

    during = _T0 + timedelta(minutes=2)
    await operator_token_status(db_session, claims, secret=_SECRET, now=during)
    assert list(contacts.take()) == [user_id]


@pytest.mark.asyncio
async def test_a_stopped_grant_withdraws_its_token_at_once(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stop now lands on the vault's next status lookup."""
    user_id = await _bound_account(db_session, async_client, "clock_stop")
    mailer = GrantMailer(sender=RecordingEmailSender())
    request = GrantRequest(
        user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=8
    )
    view = await start_grant(db_session, request, now=_T0, mailer=mailer)
    subject = await agent_subject(db_session, user_id, secret=_SECRET)
    await stop_grant(db_session, view, now=_T0 + timedelta(minutes=10))

    status = await operator_token_status(
        db_session,
        AgentTokenClaims(
            subject=subject,
            client_id=f"operator-grant:{view.grant_id}",
            issued_at=_T0 + timedelta(minutes=1),
        ),
        secret=_SECRET,
        now=_T0 + timedelta(minutes=11),
    )

    assert status is TokenStatus.GRANT_WITHDRAWN


@pytest.mark.asyncio
async def test_approving_a_grant_that_is_not_pending_is_refused(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """An open grant cannot be approved again."""
    user_id = await _bound_account(db_session, async_client, "clock_reapprove")
    mailer = GrantMailer(sender=RecordingEmailSender())
    request = GrantRequest(
        user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=2
    )
    view = await start_grant(db_session, request, now=_T0, mailer=mailer)

    with pytest.raises(GrantRefusedError) as refused:
        await approve_grant(db_session, view, now=_T0, mailer=mailer)

    assert refused.value.refusal is GrantRefusal.NOT_PENDING


def test_only_one_function_writes_an_opened_event() -> None:
    """Structural half of "no opening without a notice": ``_open`` is the one opener."""
    source = inspect.getsource(vault_operator_grants)
    openers = [
        name
        for name, member in inspect.getmembers(vault_operator_grants, inspect.isfunction)
        if member.__module__ == vault_operator_grants.__name__
        and "GrantEventKind.OPENED, now" in inspect.getsource(member)
    ]
    assert openers == ["_open"]
    assert source.count("_notice(session, view, GrantEventKind.OPENED)") == 1


# --- the token ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_open_grant_mints_the_creek_operator_token_until_its_end(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``operator-grant:<id>``, the reason, ``vault:read``, expiring at the grant's end."""
    (key,) = oauth_flow.install_signing_keys(monkeypatch)
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, "https://issuer.example")
    owner_headers, user_id = await _signup(async_client, "token_owner")
    resource = await oauth_flow.connect_vault(db_session, user_id, "token-owner")
    await db_session.commit()
    admin = await _admin(async_client, db_session)
    grant_id = (
        await async_client.post(
            "/admin/vault-operator-grants",
            json={"user_id": user_id, "reason": "owner_data_recovery", "note": _NOTE},
            headers=admin,
        )
    ).json()["grant_id"]
    pending = await async_client.post(
        f"/admin/vault-operator-grants/{grant_id}/token", headers=admin
    )
    opened = (
        await async_client.post("/vault/operator-grants/standing/approve", headers=owner_headers)
    ).json()

    minted = await async_client.post(
        f"/admin/vault-operator-grants/{grant_id}/token", headers=admin
    )

    assert pending.status_code == HTTPStatus.CONFLICT
    assert pending.json()["detail"] == "grant_not_open"
    assert minted.status_code == HTTPStatus.OK
    claims = jwt.decode(
        minted.json()["access_token"],
        key.public_key(),
        algorithms=["ES256"],
        audience=resource,
    )
    assert claims["client_id"] == f"operator-grant:{grant_id}"
    assert claims["reason"] == "owner_data_recovery"
    assert claims["scope"] == "vault:read"
    assert claims["exp"] == int(datetime.fromisoformat(opened["ends_at"]).timestamp())
    assert 0 < claims["exp"] - claims["iat"] <= MAX_TOKEN_LIFETIME.total_seconds()
    assert _NOTE not in minted.text


@pytest.mark.asyncio
async def test_a_non_admin_cannot_mint_the_token(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The token route is admin-only too."""
    headers, user_id = await _signup(async_client, "token_stranger")
    await _with_vault(db_session, user_id)
    grant_id = (
        await async_client.post("/vault/operator-grants", json={"hours": 2}, headers=headers)
    ).json()["grant_id"]

    response = await async_client.post(
        f"/admin/vault-operator-grants/{grant_id}/token", headers=headers
    )

    assert response.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_the_vaults_status_lookup_judges_a_grant_token_by_its_grant(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Active while open; inactive once stopped -- never judged by the agent rules."""
    user_id = await _bound_account(db_session, async_client, "status_dispatch")
    view = await start_grant(
        db_session,
        GrantRequest(user_id=user_id, reason=VaultOperatorReason.OWNER_REQUESTED_SUPPORT, hours=2),
        now=datetime.now(UTC),
        mailer=GrantMailer(sender=RecordingEmailSender()),
    )
    claims = AgentTokenClaims(
        subject=await agent_subject(db_session, user_id, secret=_SECRET),
        client_id=f"operator-grant:{view.grant_id}",
        issued_at=datetime.now(UTC),
    )

    before = await vault_token_active(db_session, claims, secret=_SECRET, now=datetime.now(UTC))
    await stop_grant(db_session, view, now=datetime.now(UTC))
    after = await vault_token_active(db_session, claims, secret=_SECRET, now=datetime.now(UTC))
    stranger = await vault_token_active(
        db_session,
        replace(claims, client_id="operator-grant:g_" + "0" * 32),
        secret=_SECRET,
        now=datetime.now(UTC),
    )

    assert (before, after, stranger) == (True, False, False)
