"""The habit API Habit Goblin calls on a person's behalf (ADR 0015 D6, #4027).

Each test signs in the way Claude does, through the real consent page and token
endpoint, and then calls the API with the token Habit Goblin would forward. The
completions it records are read back through the app's own ``GET /habits``, so
"it shows in the app" is asserted against the records the app reads.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus
from zoneinfo import ZoneInfo

import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, func, select, update

from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.user import User
from routers.agent_habits import READ_RATE_LIMIT
from services import oauth_signing_keys
from services.habit_goblin_agents import PILOT_USER_IDS_ENV_VAR
from services.oauth_authorization import HABIT_GOBLIN_RESOURCE_ENV_VAR, OAUTH_ISSUER_ENV_VAR
from services.oauth_signing_keys import SIGNING_ALGORITHM
from services.oauth_tokens import ACCESS_JWT_TYPE
from tests.helpers.oauth import (
    ISSUER,
    agent_bearer,
    approve,
    code_exchange_form,
    connect_vault,
    enable_habit_goblin,
    exchange,
    generate_signing_key,
    habit_tokens,
    install_signing_keys,
    register_agent,
    signup,
)

_SESSION = "/agents/habits/session"
_TODAY = "/agents/habits/today"
_LOS_ANGELES = "America/Los_Angeles"
_KEY = {"Idempotency-Key": "op-0001"}
_READ_BUDGET = int(READ_RATE_LIMIT.split("/", 1)[0])


def _completions(habit_id: int) -> str:
    return f"/agents/habits/{habit_id}/completions"


@pytest.fixture(autouse=True)
def _issuer_and_keys(monkeypatch: pytest.MonkeyPatch) -> object:
    """Every test runs against one configured issuer and one signing key."""
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, ISSUER)
    install_signing_keys(monkeypatch)
    yield
    oauth_signing_keys.reset_cache()


async def _habit(
    db_session: AsyncSession, user_id: int, **changes: object
) -> tuple[int, dict[str, int]]:
    """Store a listed habit with the app's three tiers; return its id and goal ids by tier.

    ``changes`` replace any column, so a test names only what makes its habit unusual.
    """
    columns: dict[str, object] = {
        "user_id": user_id,
        "name": "Morning walk",
        "icon": "walk",
        "start_date": date(2026, 1, 1),
        "energy_cost": 1,
        "energy_return": 2,
        "stage": "beige",
        "revealed": True,
    }
    habit = Habit(**(columns | changes))
    db_session.add(habit)
    await db_session.flush()
    assert habit.id is not None
    goals = {}
    for tier, target in (("low", 1.0), ("clear", 2.0), ("stretch", 3.0)):
        goal = Goal(
            habit_id=habit.id,
            title=tier.title(),
            tier=tier,
            target=target,
            target_unit="km",
            frequency=1,
            frequency_unit="per_day",
        )
        db_session.add(goal)
        await db_session.flush()
        assert goal.id is not None
        goals[tier] = goal.id
    await db_session.commit()
    return habit.id, goals


async def _set_timezone(db_session: AsyncSession, user_id: int, timezone: str) -> None:
    await db_session.execute(update(User).where(col(User.id) == user_id).values(timezone=timezone))
    await db_session.commit()


async def _connected(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    *,
    scope: str = "habits:read habits:write offline_access",
) -> tuple[dict[str, str], dict[str, str], int]:
    """A listed account that approved Habit Goblin: its agent header, app header and id."""
    headers, user_id = await signup(async_client, name)
    enable_habit_goblin(monkeypatch, user_id)
    client_id = await register_agent(async_client, name="Claude")
    tokens = await habit_tokens(async_client, headers, client_id, scope=scope)
    return agent_bearer(tokens), headers, user_id


async def _completion_rows(db_session: AsyncSession, user_id: int) -> int:
    result = await db_session.execute(
        select(func.count()).select_from(GoalCompletion).where(GoalCompletion.user_id == user_id)
    )
    return int(result.scalar_one())


# --- the tracer: today's habits, record a completion, see it in the app -------------------


@pytest.mark.asyncio
async def test_a_completion_recorded_through_habit_goblin_shows_in_the_app(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The whole point: one habit list, and what the agent logs lands in it."""
    agent, app, user_id = await _connected(async_client, monkeypatch, "geoff")
    habit_id, goals = await _habit(db_session, user_id)

    today = await async_client.get(_TODAY, headers=agent)
    assert today.status_code == HTTPStatus.OK, today.text
    listed = today.json()["habits"]
    assert [(h["habit_id"], h["name"], h["streak"], h["day_units"]) for h in listed] == [
        (habit_id, "Morning walk", 0, 0.0)
    ]

    recorded = await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})

    assert recorded.status_code == HTTPStatus.OK, recorded.text
    body = recorded.json()
    assert body["habit_id"] == habit_id
    # Adepthood chooses the goal: the clear tier stands for the habit.
    assert body["goal_id"] == goals["clear"]
    assert body["streak"] == 1
    assert body["day_units"] == pytest.approx(2.0)
    assert body["reason_code"] == "streak_incremented"
    # The app's own list reads the same record, streak included.
    in_app = (await async_client.get("/habits/", headers=app)).json()
    assert [(h["id"], h["streak"]) for h in in_app] == [(habit_id, 1)]
    logged = {
        goal["id"]: [c["completed_units"] for c in goal.get("completions", [])]
        for goal in in_app[0]["goals"]
    }
    assert logged == {goals["low"]: [], goals["clear"]: [2.0], goals["stretch"]: []}
    after = (await async_client.get(_TODAY, headers=agent)).json()["habits"][0]
    assert (after["streak"], after["day_units"]) == (1, pytest.approx(2.0))


@pytest.mark.asyncio
async def test_today_describes_each_habit_in_adepthoods_own_terms(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stage, brought-along habits and the three tiers reach the agent unflattened."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "terms")
    await _set_timezone(db_session, user_id, _LOS_ANGELES)
    habit_id, goals = await _habit(db_session, user_id, name="Stretch", is_carryover=True)

    response = await async_client.get(_TODAY, headers=agent)

    body = response.json()
    assert body["timezone"] == _LOS_ANGELES
    assert body["local_date"] == datetime.now(ZoneInfo(_LOS_ANGELES)).date().isoformat()
    (habit,) = body["habits"]
    assert habit["habit_id"] == habit_id
    assert habit["stage"] == "beige"
    assert habit["is_carryover"] is True
    assert [(g["goal_id"], g["tier"], g["target"]) for g in habit["goals"]] == [
        (goals["low"], "low", 1.0),
        (goals["clear"], "clear", 2.0),
        (goals["stretch"], "stretch", 3.0),
    ]
    assert habit["goals"][0]["target_unit"] == "km"
    assert habit["goals"][0]["frequency_unit"] == "per_day"
    assert habit["goals"][0]["is_additive"] is True


@pytest.mark.asyncio
async def test_today_leaves_out_locked_and_let_go_habits(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An agent sees the list the person sees, and reading it unlocks nothing."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "curated")
    shown, _ = await _habit(db_session, user_id, name="Shown")
    locked, _ = await _habit(db_session, user_id, name="Locked", revealed=False)
    await _habit(db_session, user_id, name="Let go", archived_at=datetime.now(UTC))

    response = await async_client.get(_TODAY, headers=agent)

    assert [h["habit_id"] for h in response.json()["habits"]] == [shown]
    still_locked = await db_session.get(Habit, locked, populate_existing=True)
    assert still_locked is not None
    assert still_locked.revealed is False
    assert still_locked.auto_revealed_at is None


@pytest.mark.asyncio
async def test_the_session_route_says_what_the_token_may_do(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Habit Goblin asks once per request which tools to offer."""
    agent, _app, _id = await _connected(async_client, monkeypatch, "scoped", scope="habits:read")

    response = await async_client.get(_SESSION, headers=agent)

    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json() == {"scopes": ["habits:read"]}


# --- recording --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_repeating_a_recording_changes_nothing(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A retry after a lost answer must not double the day."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "retry")
    habit_id, _ = await _habit(db_session, user_id)

    first = await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})
    again = await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})

    assert first.json()["streak"] == again.json()["streak"] == 1
    assert again.json()["reason_code"] == "already_logged_today"
    assert again.json()["day_units"] == pytest.approx(2.0)
    assert await _completion_rows(db_session, user_id) == 1


@pytest.mark.asyncio
async def test_repeating_an_amount_with_the_same_key_adds_it_once(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An explicit amount adds to the day, so the key is what makes a retry safe."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "amounts")
    habit_id, _ = await _habit(db_session, user_id)
    amount = {"completed_units": 1.5}

    first = await async_client.post(_completions(habit_id), json=amount, headers={**agent, **_KEY})
    retry = await async_client.post(_completions(habit_id), json=amount, headers={**agent, **_KEY})
    more = await async_client.post(
        _completions(habit_id), json=amount, headers={**agent, "Idempotency-Key": "op-0002"}
    )

    assert first.status_code == HTTPStatus.OK, first.text
    assert first.json()["day_units"] == pytest.approx(1.5)
    assert retry.json()["day_units"] == pytest.approx(1.5)
    assert more.json()["day_units"] == pytest.approx(3.0)


@pytest.mark.asyncio
async def test_a_recording_without_a_key_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every write names its operation, so no client can forget to be retry-safe."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "keyless")
    habit_id, _ = await _habit(db_session, user_id)

    response = await async_client.post(_completions(habit_id), json={}, headers=agent)

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _completion_rows(db_session, user_id) == 0


@pytest.mark.asyncio
async def test_a_named_day_is_the_day_the_completion_lands_on(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Said at 11:58 PM and delivered after midnight, it still belongs to the day it was said."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "latenight")
    await _set_timezone(db_session, user_id, _LOS_ANGELES)
    habit_id, _ = await _habit(db_session, user_id)
    yesterday = datetime.now(ZoneInfo(_LOS_ANGELES)).date() - timedelta(days=1)

    response = await async_client.post(
        _completions(habit_id),
        json={"completed_on": yesterday.isoformat()},
        headers={**agent, **_KEY},
    )

    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json()["local_day"] == yesterday.isoformat()
    stored = (
        await db_session.execute(
            select(col(GoalCompletion.local_day)).where(col(GoalCompletion.user_id) == user_id)
        )
    ).scalar_one()
    assert stored == yesterday


@pytest.mark.asyncio
async def test_a_day_that_has_not_happened_yet_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The account's own time zone decides what today is."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "future")
    await _set_timezone(db_session, user_id, _LOS_ANGELES)
    habit_id, _ = await _habit(db_session, user_id)
    day_after_tomorrow = datetime.now(ZoneInfo(_LOS_ANGELES)).date() + timedelta(days=2)

    response = await async_client.post(
        _completions(habit_id),
        json={"completed_on": day_after_tomorrow.isoformat()},
        headers={**agent, **_KEY},
    )

    assert response.status_code == HTTPStatus.BAD_REQUEST
    assert await _completion_rows(db_session, user_id) == 0


@pytest.mark.parametrize(
    "body",
    [
        {"completed_units": 0},
        {"completed_units": -1},
        {"did_complete": False},
        {"goal_id": 1},
        {"note": "felt great"},
    ],
)
@pytest.mark.asyncio
async def test_a_recording_takes_a_day_and_an_amount_and_nothing_else(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    body: dict[str, object],
) -> None:
    """No goal to pick, no miss, no correction, no note: those are later, deliberate tools."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "strict")
    habit_id, _ = await _habit(db_session, user_id)

    response = await async_client.post(_completions(habit_id), json=body, headers={**agent, **_KEY})

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _completion_rows(db_session, user_id) == 0


@pytest.mark.parametrize(
    "unlisted", [{"revealed": False}, {"archived_at": datetime(2026, 12, 1, tzinfo=UTC)}]
)
@pytest.mark.asyncio
async def test_a_habit_the_list_does_not_show_cannot_be_recorded_against(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    unlisted: dict[str, object],
) -> None:
    """A locked or let-go habit is not on today's list, so it is not there to log."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "hidden")
    habit_id, _ = await _habit(db_session, user_id, **unlisted)

    response = await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})

    assert response.status_code == HTTPStatus.NOT_FOUND
    assert await _completion_rows(db_session, user_id) == 0


# --- who is let in ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_read_only_token_cannot_record(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The person unchecked logging on the consent page; the API holds them to it."""
    agent, _app, user_id = await _connected(
        async_client, monkeypatch, "readonly", scope="habits:read"
    )
    habit_id, _ = await _habit(db_session, user_id)

    response = await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})

    assert response.status_code == HTTPStatus.FORBIDDEN
    assert response.json() == {"detail": "insufficient_scope"}
    assert await _completion_rows(db_session, user_id) == 0


@pytest.mark.asyncio
async def test_a_write_only_token_cannot_read(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each permission is its own."""
    agent, _app, _id = await _connected(
        async_client, monkeypatch, "writeonly", scope="habits:write"
    )

    response = await async_client.get(_TODAY, headers=agent)

    assert response.status_code == HTTPStatus.FORBIDDEN
    assert response.json() == {"detail": "insufficient_scope"}


@pytest.mark.asyncio
async def test_the_api_does_not_exist_while_the_address_is_off(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Switched off, even a token that was once good finds nothing here."""
    agent, _app, _id = await _connected(async_client, monkeypatch, "switchedoff")
    monkeypatch.delenv(HABIT_GOBLIN_RESOURCE_ENV_VAR)

    for path in (_SESSION, _TODAY):
        response = await async_client.get(path, headers=agent)
        assert response.status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_no_token_and_a_malformed_token_are_the_same_plain_refusal(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Nothing in the answer says which check failed."""
    enable_habit_goblin(monkeypatch)

    for headers in ({}, {"Authorization": "Bearer not-a-token"}, {"Authorization": "Basic abc"}):
        response = await async_client.get(_TODAY, headers=headers)
        assert response.status_code == HTTPStatus.UNAUTHORIZED
        assert response.json() == {"detail": "unauthorized"}
        assert response.headers["www-authenticate"] == "Bearer"


@pytest.mark.asyncio
async def test_the_apps_own_session_token_is_not_an_agent_token(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A person's app session must never work here, nor an agent token in the app."""
    agent, app, _id = await _connected(async_client, monkeypatch, "crossed")

    as_agent = await async_client.get(_TODAY, headers=app)
    as_person = await async_client.get("/habits/", headers=agent)

    assert as_agent.status_code == HTTPStatus.UNAUTHORIZED
    assert as_person.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_token_for_a_vault_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Signed by this server for the same person, but for another audience."""
    headers, user_id = await signup(async_client, "vaultonly")
    enable_habit_goblin(monkeypatch, user_id)
    vault = await connect_vault(db_session, user_id, "vaultonly")
    client_id = await register_agent(async_client)
    code = await approve(async_client, headers, client_id, vault, scope="vault:read")
    vault_tokens = (await exchange(async_client, code_exchange_form(code, client_id))).json()

    response = await async_client.get(_TODAY, headers=agent_bearer(vault_tokens))

    assert response.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_token_signed_by_another_key_is_refused(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Right claims, right key id, wrong signature."""
    agent, _app, _id = await _connected(async_client, monkeypatch, "forged")
    genuine = agent["Authorization"].removeprefix("Bearer ")
    claims = jwt.decode(genuine, options={"verify_signature": False})
    header = jwt.get_unverified_header(genuine)
    forged = jwt.encode(
        claims,
        generate_signing_key(),
        algorithm=SIGNING_ALGORITHM,
        headers={"kid": header["kid"], "typ": ACCESS_JWT_TYPE},
    )

    response = await async_client.get(_TODAY, headers={"Authorization": f"Bearer {forged}"})

    assert response.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_revoking_in_settings_stops_the_very_next_call(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Unlinking does not wait for the token to run out."""
    agent, app, _id = await _connected(async_client, monkeypatch, "unlinker")
    assert (await async_client.get(_TODAY, headers=agent)).status_code == HTTPStatus.OK
    (row,) = (await async_client.get("/vault/agents", headers=app)).json()

    revoked = await async_client.delete(f"/vault/agents/{row['id']}", headers=app)

    assert revoked.status_code == HTTPStatus.NO_CONTENT
    assert (await async_client.get(_TODAY, headers=agent)).status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_taking_an_account_off_the_list_stops_the_very_next_call(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The list is asked on every call, so removal is immediate."""
    agent, _app, _id = await _connected(async_client, monkeypatch, "delisted")

    monkeypatch.setenv(PILOT_USER_IDS_ENV_VAR, "")

    assert (await async_client.get(_TODAY, headers=agent)).status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_disabled_account_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An account that may no longer sign in may not be reached through an agent either."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "disabled")
    await db_session.execute(update(User).where(col(User.id) == user_id).values(is_active=False))
    await db_session.commit()

    assert (await async_client.get(_TODAY, headers=agent)).status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_refusals_are_logged_by_outcome_and_never_with_the_token(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Whoever reads the log learns why, and nothing they could replay."""
    enable_habit_goblin(monkeypatch)

    with caplog.at_level("INFO"):
        await async_client.get(_TODAY, headers={"Authorization": "Bearer not-a-token"})

    refusals = [r for r in caplog.records if r.message == "agent_habits_token_refused"]
    assert [getattr(r, "outcome", None) for r in refusals] == ["malformed"]
    assert "not-a-token" not in caplog.text


@pytest.mark.asyncio
async def test_a_recording_is_logged_without_the_habits_name(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Outcomes and ids, never what the habit is called."""
    agent, _app, user_id = await _connected(async_client, monkeypatch, "quietlog")
    habit_id, _ = await _habit(db_session, user_id, name="Quit smoking")

    with caplog.at_level("INFO"):
        await async_client.post(_completions(habit_id), json={}, headers={**agent, **_KEY})

    events = [r for r in caplog.records if r.message == "agent_habit_completion_recorded"]
    assert [(getattr(r, "user_id", None), getattr(r, "habit_id", None)) for r in events] == [
        (user_id, habit_id)
    ]
    assert "Quit smoking" not in caplog.text
    assert agent["Authorization"].removeprefix("Bearer ") not in caplog.text


@pytest.mark.asyncio
async def test_reads_are_limited_per_account_not_per_address(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every Habit Goblin user arrives from one address, so the budget follows the account."""
    busy, _app, busy_id = await _connected(async_client, monkeypatch, "busy")
    quiet_headers, quiet_id = await signup(async_client, "quiet")
    enable_habit_goblin(monkeypatch, busy_id, quiet_id)
    client_id = await register_agent(async_client, name="Other agent")
    quiet = agent_bearer(await habit_tokens(async_client, quiet_headers, client_id))

    statuses = [
        (await async_client.get(_SESSION, headers=busy)).status_code
        for _ in range(_READ_BUDGET + 1)
    ]

    assert statuses[:-1] == [HTTPStatus.OK] * _READ_BUDGET
    assert statuses[-1] == HTTPStatus.TOO_MANY_REQUESTS
    assert (await async_client.get(_SESSION, headers=quiet)).status_code == HTTPStatus.OK
