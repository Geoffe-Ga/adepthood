"""Signing in to Habit Goblin with an Adepthood account, end to end through HTTP (ADR 0015, #4026).

Each test drives what Claude drives when a person connects Habit Goblin's
Adepthood address: the consent page, the code exchange, a refresh. The token is
then read the way Habit Goblin's caller, the habit API, reads it: its audience
is the Habit Goblin address and nothing about it reaches a person's vault.
"""

from __future__ import annotations

from datetime import UTC, datetime
from http import HTTPStatus

import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, func, select

from models.agent_grant import AgentGrant
from models.oauth_authorization_code import OAuthAuthorizationCode
from routers.auth import session_signing_secret
from services import oauth_signing_keys
from services.habit_goblin_agents import PILOT_USER_IDS_ENV_VAR
from services.oauth_authorization import HABIT_GOBLIN_RESOURCE_ENV_VAR, OAUTH_ISSUER_ENV_VAR
from services.oauth_tokens import AgentTokenClaims, agent_token_active, derived_subject
from tests.helpers.oauth import (
    HABIT_GOBLIN_RESOURCE,
    HABIT_SCOPE,
    ISSUER,
    PASSWORD,
    approve,
    authorize_params,
    code_exchange_form,
    connect_managed_vault,
    connect_vault,
    decide,
    enable_habit_goblin,
    exchange,
    habit_tokens,
    install_signing_keys,
    redirect_query,
    register_agent,
    signup,
    ticket_from,
)

_AUTHORIZE = "/oauth/authorize"
_METADATA = "/.well-known/oauth-authorization-server"


@pytest.fixture(autouse=True)
def _issuer_and_keys(monkeypatch: pytest.MonkeyPatch) -> object:
    """Every test runs against one configured issuer and one signing key."""
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, ISSUER)
    install_signing_keys(monkeypatch)
    yield
    oauth_signing_keys.reset_cache()


def _claims(access_token: str) -> dict[str, object]:
    """The token's claims, read without a key: these tests are about what it says."""
    claims: dict[str, object] = jwt.decode(access_token, options={"verify_signature": False})
    return claims


async def _grants(db_session: AsyncSession, user_id: int) -> list[AgentGrant]:
    result = await db_session.execute(
        select(AgentGrant)
        .where(col(AgentGrant.user_id) == user_id)
        .order_by(col(AgentGrant.id))
        .execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


async def _code_count(db_session: AsyncSession) -> int:
    result = await db_session.execute(select(func.count()).select_from(OAuthAuthorizationCode))
    return int(result.scalar_one())


# --- the happy path ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_listed_account_signs_in_and_gets_a_token_for_habit_goblin(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The whole sign-in: consent, code, token, and a token that names only the goblin."""
    headers, user_id = await signup(async_client, "geoff")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client, name="Claude")

    tokens = await habit_tokens(async_client, headers, client_id)

    claims = _claims(tokens["access_token"])
    assert claims["aud"] == HABIT_GOBLIN_RESOURCE
    assert claims["iss"] == ISSUER
    assert claims["scope"] == HABIT_SCOPE
    assert claims["client_id"] == client_id
    # The subject is opaque: never the account id, an email or a name.
    assert claims["sub"] == derived_subject(user_id, session_signing_secret())
    assert tokens["refresh_token"].startswith("rt_")
    grants = await _grants(db_session, user_id)
    assert [(g.resource, g.grants) for g in grants] == [
        (HABIT_GOBLIN_RESOURCE, ["habits:read", "habits:write", "offline_access"])
    ]


@pytest.mark.asyncio
async def test_the_consent_page_speaks_about_habits_and_not_about_writing(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A person approving Habit Goblin is told what it can do, in their own terms."""
    headers, user_id = await signup(async_client, "pagereader")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client, name="Claude")

    page = await async_client.get(
        _AUTHORIZE,
        params=authorize_params(client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE),
        headers=headers,
    )

    assert page.status_code == HTTPStatus.OK, page.text
    assert "would like to work with your habits" in page.text
    assert "See your habits and what you logged" in page.text
    assert "Log what you did for a habit" in page.text
    assert "Your journal and your writing are not included." in page.text
    assert "Corpus" not in page.text
    # Reading and logging are offered checked; staying connected is the person's own choice.
    assert 'name="grant.habits:read" value="on" aria-describedby="grant-note" checked' in page.text
    assert 'name="grant.habits:write" value="on" aria-describedby="grant-note" checked' in page.text
    assert 'name="grant.offline_access" value="on" aria-describedby="grant-note">' in page.text


@pytest.mark.asyncio
async def test_signing_in_with_a_password_on_the_page_reaches_the_same_decision(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Claude opens a browser with no app session, so the person types their Adepthood password."""
    _headers, user_id = await signup(async_client, "typed")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)
    params = authorize_params(client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE)

    page = await async_client.post(
        "/oauth/authorize/sign-in",
        data={**params, "email": "typed@example.com", "password": PASSWORD},
    )

    assert page.status_code == HTTPStatus.OK, page.text
    approved = await decide(async_client, ticket_from(page), "approve")
    assert approved.status_code == HTTPStatus.SEE_OTHER
    _address, query = redirect_query(approved)
    assert query["code"].startswith("ac_")


@pytest.mark.asyncio
async def test_a_refresh_keeps_the_audience_and_the_permissions(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ten minutes later Claude refreshes, and gets the same kind of token back."""
    headers, user_id = await signup(async_client, "refresher")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)
    tokens = await habit_tokens(async_client, headers, client_id)

    refreshed = await exchange(
        async_client,
        {
            "grant_type": "refresh_token",
            "refresh_token": tokens["refresh_token"],
            "client_id": client_id,
        },
    )

    assert refreshed.status_code == HTTPStatus.OK, refreshed.text
    claims = _claims(refreshed.json()["access_token"])
    assert claims["aud"] == HABIT_GOBLIN_RESOURCE
    assert claims["scope"] == HABIT_SCOPE


# --- off until switched on, and only for the listed --------------------------------------


@pytest.mark.asyncio
async def test_the_metadata_advertises_habit_permissions_only_when_configured(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A deployment that has not switched this on publishes exactly what it did before."""
    before = (await async_client.get(_METADATA)).json()["scopes_supported"]
    enable_habit_goblin(monkeypatch)
    after = (await async_client.get(_METADATA)).json()["scopes_supported"]

    assert "habits:read" not in before
    assert "habits:write" not in before
    assert [scope for scope in after if scope not in before] == ["habits:read", "habits:write"]


@pytest.mark.asyncio
async def test_habit_permissions_are_refused_while_the_address_is_off(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Switched off, the request goes back to the agent as a scope it may not ask for."""
    monkeypatch.delenv(HABIT_GOBLIN_RESOURCE_ENV_VAR, raising=False)
    headers, user_id = await signup(async_client, "early")
    monkeypatch.setenv(PILOT_USER_IDS_ENV_VAR, str(user_id))
    client_id = await register_agent(async_client)

    response = await async_client.get(
        _AUTHORIZE,
        params=authorize_params(client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE),
        headers=headers,
    )

    assert response.status_code == HTTPStatus.SEE_OTHER
    _address, query = redirect_query(response)
    assert query["error"] == "invalid_scope"
    assert await _code_count(db_session) == 0


@pytest.mark.asyncio
async def test_an_account_that_is_not_listed_is_refused_and_nothing_is_written(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Everyone else sees a plain page; no code, no grant, and the reason is logged by outcome."""
    _listed_headers, listed_id = await signup(async_client, "listed")
    headers, user_id = await signup(async_client, "unlisted")
    enable_habit_goblin(monkeypatch, listed_id)
    client_id = await register_agent(async_client)

    with caplog.at_level("WARNING"):
        page = await async_client.get(
            _AUTHORIZE,
            params=authorize_params(client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE),
            headers=headers,
        )

    assert page.status_code == HTTPStatus.BAD_REQUEST
    assert "is not open for this account yet" in page.text
    assert "Nothing was shared." in page.text
    assert await _code_count(db_session) == 0
    assert await _grants(db_session, user_id) == []
    refusals = [r for r in caplog.records if r.message == "oauth_habit_goblin_refused"]
    assert [getattr(r, "user_id", None) for r in refusals] == [user_id]


@pytest.mark.asyncio
async def test_an_account_removed_from_the_list_cannot_finish_or_refresh(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Taking an account off the list ends it at every later step, not only at sign-in."""
    headers, user_id = await signup(async_client, "removed")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)
    tokens = await habit_tokens(async_client, headers, client_id)
    pending = await approve(
        async_client, headers, client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE
    )
    page = await async_client.get(
        _AUTHORIZE,
        params=authorize_params(client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE),
        headers=headers,
    )

    monkeypatch.setenv(PILOT_USER_IDS_ENV_VAR, "")

    late_approval = await decide(async_client, ticket_from(page), "approve")
    assert late_approval.status_code == HTTPStatus.BAD_REQUEST
    late_exchange = await exchange(async_client, code_exchange_form(pending, client_id))
    assert late_exchange.json() == {"error": "invalid_grant"}
    late_refresh = await exchange(
        async_client, {"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]}
    )
    assert late_refresh.json() == {"error": "invalid_grant"}


# --- kept apart from the vault -----------------------------------------------------------


@pytest.mark.asyncio
async def test_one_agent_holds_a_vault_grant_and_a_habit_grant_side_by_side(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Claude presents one client id for every connector; the two approvals must not collide.

    Before ADR 0015 a grant was one row per account and client, so approving
    Habit Goblin would have overwritten the vault approval's audience, and
    revoking either would have ended both.
    """
    headers, user_id = await signup(async_client, "both")
    vault = await connect_vault(db_session, user_id, "both")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client, name="Claude")

    vault_code = await approve(
        async_client, headers, client_id, vault, scope="vault:read offline_access"
    )
    vault_tokens = (await exchange(async_client, code_exchange_form(vault_code, client_id))).json()
    goblin_tokens = await habit_tokens(async_client, headers, client_id)

    grants = await _grants(db_session, user_id)
    assert [(g.resource, g.grants) for g in grants] == [
        (vault, ["vault:read", "offline_access"]),
        (HABIT_GOBLIN_RESOURCE, ["habits:read", "habits:write", "offline_access"]),
    ]
    # Each refresh token still buys a token for its own address.
    for tokens, audience in ((vault_tokens, vault), (goblin_tokens, HABIT_GOBLIN_RESOURCE)):
        refreshed = await exchange(
            async_client, {"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]}
        )
        assert refreshed.status_code == HTTPStatus.OK, refreshed.text
        assert _claims(refreshed.json()["access_token"])["aud"] == audience


@pytest.mark.asyncio
async def test_revoking_habit_goblin_leaves_the_vault_agent_connected(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Settings' Revoke on the Habit Goblin row ends that row and nothing else."""
    headers, user_id = await signup(async_client, "revoker")
    vault = await connect_vault(db_session, user_id, "revoker")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client, name="Claude")
    vault_code = await approve(
        async_client, headers, client_id, vault, scope="vault:read offline_access"
    )
    vault_tokens = (await exchange(async_client, code_exchange_form(vault_code, client_id))).json()
    goblin_tokens = await habit_tokens(async_client, headers, client_id)
    listed = (await async_client.get("/vault/agents", headers=headers)).json()
    goblin_row = next(row for row in listed if "habits:read" in row["grants"])

    revoked = await async_client.delete(f"/vault/agents/{goblin_row['id']}", headers=headers)

    assert revoked.status_code == HTTPStatus.NO_CONTENT, revoked.text
    goblin_refresh = await exchange(
        async_client,
        {"grant_type": "refresh_token", "refresh_token": goblin_tokens["refresh_token"]},
    )
    assert goblin_refresh.json() == {"error": "invalid_grant"}
    vault_refresh = await exchange(
        async_client,
        {"grant_type": "refresh_token", "refresh_token": vault_tokens["refresh_token"]},
    )
    assert vault_refresh.status_code == HTTPStatus.OK, vault_refresh.text


@pytest.mark.asyncio
async def test_a_habit_goblin_token_is_never_active_at_a_vault(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The vault's per-call status lookup answers for vault grants only."""
    headers, user_id = await signup(async_client, "statusless")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)
    tokens = await habit_tokens(async_client, headers, client_id)
    claims = _claims(tokens["access_token"])

    active = await agent_token_active(
        db_session,
        AgentTokenClaims(
            subject=str(claims["sub"]),
            client_id=client_id,
            issued_at=datetime.fromtimestamp(float(str(claims["iat"])), UTC),
        ),
        secret=session_signing_secret(),
        now=datetime.now(UTC),
    )

    assert active is False


@pytest.mark.asyncio
async def test_an_account_with_a_managed_vault_still_gets_an_opaque_habit_subject(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A managed vault's consumer identity is that vault's business and stays out of this token."""
    headers, user_id = await signup(async_client, "managed")
    await connect_managed_vault(db_session, user_id, "managed")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)

    tokens = await habit_tokens(async_client, headers, client_id)

    subject = _claims(tokens["access_token"])["sub"]
    assert subject == derived_subject(user_id, session_signing_secret())
    assert subject != "consumer-managed"


@pytest.mark.asyncio
async def test_a_habit_goblin_code_cannot_be_exchanged_for_another_audience(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A resent ``resource`` must be the one the person approved."""
    headers, user_id = await signup(async_client, "swapper")
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client)
    code = await approve(async_client, headers, client_id, HABIT_GOBLIN_RESOURCE, scope=HABIT_SCOPE)

    response = await exchange(
        async_client,
        code_exchange_form(code, client_id, resource="https://v-swapper.vaults.example/mcp"),
    )

    assert response.json() == {"error": "invalid_target"}
