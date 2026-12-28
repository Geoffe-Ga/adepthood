"""A linked person's habits, as Habit Goblin reads and records them (ADR 0017).

Every test signs somebody up, links their Workshop account and turns the switch
on through the real routes, then calls the API with a note signed the way the
account service signs one. What it records is read back through the app's own
``GET /habits``, so "it shows in the app" is asserted against what the app reads.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from datetime import UTC, date, datetime, time, timedelta
from http import HTTPStatus
from zoneinfo import ZoneInfo

import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, func, select, update

from domain.dates import today_in_tz
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.user import User
from services import clerk_sessions
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR
from services.workshop_assertions import WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR
from tests.helpers.oauth import signup
from tests.support.account_service_stand_in import AccountServiceStandIn, running_account_service
from tests.support.clerk_stand_in import ClerkStandIn, running_stand_in

ACCESS = "/agents/habits/access"
TODAY = "/agents/habits/today"
DAYS = "/agents/habits/days"
LINK = "/auth/workshop-link"
SWITCH = "/auth/workshop-link/habits"
ADA = "user_2workshopAda"
BEA = "user_2workshopBea"
LOS_ANGELES = "America/Los_Angeles"

Headers = dict[str, str]


@pytest.fixture(autouse=True)
def _off(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Start every test with the feature off and no remembered keys."""
    monkeypatch.setenv("ENV", "development")
    monkeypatch.delenv(CLERK_ISSUER_URL_ENV_VAR, raising=False)
    monkeypatch.delenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, raising=False)
    clerk_sessions.forget_signing_keys()
    yield
    clerk_sessions.forget_signing_keys()


@pytest.fixture
def clerk(monkeypatch: pytest.MonkeyPatch) -> Iterator[ClerkStandIn]:
    """Workshop accounts on."""
    with running_stand_in() as running:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, running.issuer)
        yield running


@pytest.fixture
def service(
    clerk: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> Iterator[AccountServiceStandIn]:
    """Habit Goblin on as well."""
    with running_account_service(clerk.issuer) as running:
        monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, running.issuer)
        yield running


def _bearer(token: str) -> Headers:
    return {"Authorization": f"Bearer {token}"}


async def _linked(
    client: AsyncClient, clerk: ClerkStandIn, name: str, workshop_user: str
) -> tuple[Headers, int]:
    """Sign up and link. Nothing is allowed yet."""
    headers, user_id = await signup(client, name)
    linked = await client.post(
        LINK, json={"session_token": clerk.session_token(workshop_user)}, headers=headers
    )
    assert linked.status_code == HTTPStatus.NO_CONTENT, linked.text
    return headers, user_id


async def _allowed(
    client: AsyncClient, clerk: ClerkStandIn, name: str = "ada", workshop_user: str = ADA
) -> tuple[Headers, int]:
    """Sign up, link and turn the switch on."""
    headers, user_id = await _linked(client, clerk, name, workshop_user)
    assert (await client.put(SWITCH, headers=headers)).status_code == HTTPStatus.NO_CONTENT
    return headers, user_id


async def _habit(
    session: AsyncSession, user_id: int, *, goal: dict[str, object] | None = None, **changes: object
) -> int:
    """Store a listed habit with the app's three tiers: 1, 2 and 3 km."""
    columns: dict[str, object] = {
        "user_id": user_id,
        "name": "Evening walk",
        "icon": "walk",
        "start_date": date(2026, 1, 1),
        "energy_cost": 1,
        "energy_return": 2,
        "stage": "Beige",
        "revealed": True,
    }
    habit = Habit(**(columns | changes))
    session.add(habit)
    await session.flush()
    assert habit.id is not None
    for tier, target in (("low", 1.0), ("clear", 2.0), ("stretch", 3.0)):
        fields: dict[str, object] = {
            "habit_id": habit.id,
            "title": tier.title(),
            "tier": tier,
            "target": target,
            "target_unit": "km",
            "frequency": 1,
            "frequency_unit": "per_day",
        }
        session.add(Goal(**(fields | (goal or {}))))
    await session.commit()
    return habit.id


async def _zone(session: AsyncSession, user_id: int, zone: str) -> None:
    await session.execute(update(User).where(col(User.id) == user_id).values(timezone=zone))
    await session.commit()


async def _record(
    client: AsyncClient, note: str, habit_id: int, *, key: str = "press-1", **body: object
) -> Response:
    sent = {"occurred_at": datetime.now(UTC).isoformat()} | body
    return await client.post(
        f"/agents/habits/{habit_id}/completions",
        json=sent,
        headers=_bearer(note) | {"Idempotency-Key": key},
    )


async def _today(client: AsyncClient, note: str, **params: str) -> dict[str, dict[str, object]]:
    """Today's habits by name."""
    answer = await client.get(TODAY, headers=_bearer(note), params=params)
    assert answer.status_code == HTTPStatus.OK, answer.text
    return {habit["name"]: habit for habit in answer.json()["habits"]}


async def _rows(session: AsyncSession) -> int:
    return int(
        (await session.execute(select(func.count()).select_from(GoalCompletion))).scalar_one()
    )


def _refusal(answer: Response) -> tuple[int, object]:
    return answer.status_code, answer.json()["detail"]


# --- the whole point ----------------------------------------------------------


@pytest.mark.asyncio
async def test_a_habit_checked_off_in_habit_goblin_is_checked_off_in_the_app(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """One list: it is open, it is checked off, and the app shows it with its streak."""
    headers, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)

    before = (await _today(async_client, note))["Evening walk"]
    assert (before["status"], before["streak"], before["day_units"]) == ("open", 0, 0.0)

    recorded = (await _record(async_client, note, habit_id)).json()
    assert (recorded["status"], recorded["streak"], recorded["day_units"]) == ("done", 1, 2.0)

    after = (await _today(async_client, note))["Evening walk"]
    assert (after["status"], after["streak"]) == ("done", 1)
    in_app = await async_client.get(f"/habits/{habit_id}", headers=headers)
    assert in_app.json()["streak"] == 1


# --- permission ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_linking_allows_nothing_until_the_switch_is_on(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """Not linked, linked, on, off, on, unlinked, linked again: only "on" is let in."""
    note = _bearer(service.note(ADA))
    assert _refusal(await async_client.get(ACCESS, headers=note)) == (403, "not_linked")

    headers, _ = await _linked(async_client, clerk, "ada", ADA)
    status = (await async_client.get(LINK, headers=headers)).json()
    assert status["habits"] == {"available": True, "allowed": False}
    for path in (ACCESS, TODAY, f"{DAYS}?from=2026-01-01&to=2026-01-02"):
        assert _refusal(await async_client.get(path, headers=note)) == (403, "not_allowed")

    assert (await async_client.put(SWITCH, headers=headers)).status_code == HTTPStatus.NO_CONTENT
    assert (await async_client.get(LINK, headers=headers)).json()["habits"]["allowed"] is True
    assert (await async_client.get(ACCESS, headers=note)).json() == {
        "timezone": "UTC",
        "scopes": ["habit:read", "habit:write"],
    }

    for _ in range(2):
        gone = await async_client.delete(SWITCH, headers=headers)
        assert gone.status_code == HTTPStatus.NO_CONTENT
    assert _refusal(await async_client.get(ACCESS, headers=note)) == (403, "not_allowed")

    await async_client.put(SWITCH, headers=headers)
    await async_client.delete(LINK, headers=headers)
    assert _refusal(await async_client.get(ACCESS, headers=note)) == (403, "not_linked")

    again = {"session_token": clerk.session_token(ADA)}
    await async_client.post(LINK, json=again, headers=headers)
    assert (await async_client.get(LINK, headers=headers)).json()["habits"]["allowed"] is False
    assert _refusal(await async_client.get(ACCESS, headers=note)) == (403, "not_allowed")


@pytest.mark.asyncio
async def test_the_switch_takes_adepthoods_own_sign_in_and_a_link(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """Nothing that signs in through the Workshop, Habit Goblin least of all, can turn it on."""
    headers, _ = await signup(async_client, "ada")
    assert _refusal(await async_client.put(SWITCH, headers=headers)) == (
        409,
        "workshop_account_not_linked",
    )
    proof = {"session_token": clerk.session_token(ADA)}
    await async_client.post(LINK, json=proof, headers=headers)
    for token in (clerk.session_token(ADA), service.note(ADA)):
        refused = await async_client.put(SWITCH, headers=_bearer(token))
        assert refused.status_code == HTTPStatus.UNAUTHORIZED
    assert (await async_client.get(LINK, headers=headers)).json()["habits"]["allowed"] is False


@pytest.mark.asyncio
async def test_one_persons_yes_is_not_anothers(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """Bea linked and said nothing. Ada's yes, and Ada's no, change nothing for her."""
    ada, _ = await _allowed(async_client, clerk)
    bea, _ = await _linked(async_client, clerk, "bea", BEA)
    beas = _bearer(service.note(BEA))
    assert _refusal(await async_client.get(ACCESS, headers=beas)) == (403, "not_allowed")
    await async_client.put(SWITCH, headers=bea)
    await async_client.delete(SWITCH, headers=ada)
    assert (await async_client.get(ACCESS, headers=beas)).status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_switched_off_here_means_not_there(
    async_client: AsyncClient, clerk: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without the account service there is no API and no switch, but a no is still taken."""
    headers, _ = await _linked(async_client, clerk, "ada", ADA)
    with running_account_service(clerk.issuer) as running:
        note = _bearer(running.note(ADA))
    for path in (ACCESS, TODAY):
        refused = await async_client.get(path, headers=note)
        assert _refusal(refused) == (404, "agent_habits_not_found")
    status = (await async_client.get(LINK, headers=headers)).json()
    assert status["habits"] == {"available": False, "allowed": False}
    assert (await async_client.put(SWITCH, headers=headers)).status_code == HTTPStatus.NOT_FOUND
    gone = await async_client.delete(SWITCH, headers=headers)
    assert gone.status_code == HTTPStatus.NO_CONTENT
    del monkeypatch


# --- who gets in --------------------------------------------------------------


@pytest.mark.asyncio
async def test_no_other_token_opens_these_routes_and_a_note_opens_no_other(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """The app's session and a Workshop session are refused here; the note is refused there."""
    headers, _ = await _allowed(async_client, clerk)
    for wrong in (headers, _bearer(clerk.session_token(ADA)), {}, {"Authorization": "Basic x"}):
        refused = await async_client.get(TODAY, headers=wrong)
        assert _refusal(refused) == (401, "unauthorized")
    for path in ("/habits/", LINK, "/journal/"):
        refused = await async_client.get(path, headers=_bearer(service.note(ADA)))
        assert refused.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_a_note_that_may_only_look_cannot_record(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The dashboard page and the widgets are given such notes."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    looking = service.note(ADA, scope="habit:read")
    assert "Evening walk" in await _today(async_client, looking)
    assert _refusal(await _record(async_client, looking, habit_id)) == (403, "insufficient_scope")
    assert await _rows(db_session) == 0


@pytest.mark.asyncio
async def test_a_disabled_account_is_not_served(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Whatever the switch says."""
    _, user_id = await _allowed(async_client, clerk)
    await db_session.execute(update(User).where(col(User.id) == user_id).values(is_active=False))
    await db_session.commit()
    refused = await async_client.get(ACCESS, headers=_bearer(service.note(ADA)))
    assert _refusal(refused) == (403, "not_linked")


@pytest.mark.asyncio
async def test_unreadable_keys_say_try_later(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """A 503, so Habit Goblin does not take it for a no and show the other list."""
    await _allowed(async_client, clerk)
    service.broken = True
    refused = await async_client.get(ACCESS, headers=_bearer(service.note(ADA)))
    assert _refusal(refused) == (503, "workshop_keys_unavailable")


# --- where a habit stands -----------------------------------------------------


@pytest.mark.asyncio
async def test_the_list_is_the_one_the_app_shows(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Locked and let-go habits are left out, and neither can be recorded against."""
    _, user_id = await _allowed(async_client, clerk)
    await _habit(db_session, user_id, name="Second", sort_order=2)
    await _habit(db_session, user_id, name="First", sort_order=1, is_carryover=True)
    locked = await _habit(db_session, user_id, name="Locked", revealed=False)
    gone = await _habit(db_session, user_id, name="Let go", archived_at=datetime.now(UTC))
    note = service.note(ADA)
    listed = await _today(async_client, note)
    assert list(listed) == ["First", "Second"]
    assert (listed["First"]["is_carryover"], listed["First"]["stage"]) == (True, "Beige")
    assert "user_id" not in listed["First"]
    for habit_id in (locked, gone, 999_999):
        assert _refusal(await _record(async_client, note, habit_id)) == (404, "habit_not_found")
    assert await _rows(db_session) == 0


@pytest.mark.asyncio
async def test_a_day_counts_from_the_low_grit_goal(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Half the lowest goal is partly; reaching it is done, as the app's streak has it."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    half = await _record(async_client, note, habit_id, key="a", completed_units=0.5)
    assert (half.json()["status"], half.json()["day_units"]) == ("partly", 0.5)
    rest = await _record(async_client, note, habit_id, key="b", completed_units=0.5)
    assert (rest.json()["status"], rest.json()["day_units"]) == ("done", 1.0)


@pytest.mark.asyncio
async def test_a_met_week_is_no_longer_due(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Once a week at 1 km: done on the day it is logged, not due on the days after."""
    _, user_id = await _allowed(async_client, clerk)
    weekly = {"frequency_unit": "per_week", "target": 1.0}
    habit_id = await _habit(db_session, user_id, goal=weekly)
    note = service.note(ADA)
    today = today_in_tz("UTC")
    monday = today - timedelta(days=today.weekday() + 7)
    logged = datetime.combine(monday, datetime.min.time(), tzinfo=UTC) + timedelta(hours=9)
    answer = await _record(async_client, note, habit_id, occurred_at=logged.isoformat())
    assert answer.json()["local_day"] == monday.isoformat()

    async def _on(day: date) -> object:
        return (await _today(async_client, note, on=day.isoformat()))["Evening walk"]["status"]

    assert await _on(monday) == "done"
    assert await _on(monday + timedelta(days=1)) == "not_due"
    assert await _on(monday - timedelta(days=1)) == "open"


@pytest.mark.asyncio
async def test_a_day_the_person_did_not_choose_is_not_due(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Whether the weekday was set on the habit or on its goal, and before it began."""
    _, user_id = await _allowed(async_client, clerk)
    today = today_in_tz("UTC")
    other = (today + timedelta(days=1)).strftime("%a")
    await _habit(db_session, user_id, name="By habit", notification_days=[other])
    await _habit(db_session, user_id, name="By goal", goal={"days_of_week": [other]})
    await _habit(db_session, user_id, name="Later", start_date=today + timedelta(days=3))
    await _habit(db_session, user_id, name="Any day")
    standing = {n: h["status"] for n, h in (await _today(async_client, service.note(ADA))).items()}
    assert standing == {
        "By habit": "not_due",
        "By goal": "not_due",
        "Later": "not_due",
        "Any day": "open",
    }


@pytest.mark.asyncio
async def test_a_limit_is_never_something_to_check_off(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Less coffee: a bare "done" would log a cup, so it is refused. An amount is taken."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id, name="Coffee", goal={"is_additive": False})
    note = service.note(ADA)
    assert (await _today(async_client, note))["Coffee"]["status"] == "limit"
    assert _refusal(await _record(async_client, note, habit_id)) == (400, "amount_required")
    assert await _rows(db_session) == 0
    logged = await _record(async_client, note, habit_id, completed_units=1)
    assert (logged.json()["status"], logged.json()["day_units"]) == ("limit", 1.0)


# --- never twice, and on the right day ----------------------------------------


@pytest.mark.asyncio
async def test_saying_it_again_never_counts_twice(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The same press retried, a second press, and one after the app already has it."""
    headers, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    for key in ("press-1", "press-1", "press-2"):
        answer = (await _record(async_client, note, habit_id, key=key)).json()
        assert (answer["day_units"], answer["streak"]) == (2.0, 1)
    assert await _rows(db_session) == 1

    other = await _habit(db_session, user_id, name="Reading")
    low = (
        await db_session.execute(select(Goal.id).where(Goal.habit_id == other, Goal.tier == "low"))
    ).scalar_one()
    await async_client.post("/goal_completions/", json={"goal_id": low}, headers=headers)
    answer = (await _record(async_client, note, other, key="press-3")).json()
    assert (answer["status"], answer["day_units"]) == ("done", 1.0)


@pytest.mark.asyncio
async def test_checking_off_finishes_a_day_that_was_partly_logged(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """Half a kilometre is there already: "done" adds what is missing, and only once."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    await _record(async_client, note, habit_id, key="a", completed_units=0.5)
    for key in ("b", "b", "c"):
        answer = (await _record(async_client, note, habit_id, key=key)).json()
        assert (answer["status"], answer["day_units"], answer["streak"]) == ("done", 2.0, 1)


@pytest.mark.asyncio
async def test_a_day_undone_in_the_app_can_be_checked_off_again(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The app's undo leaves an empty row for the day. It must not stand in the way."""
    headers, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    await _record(async_client, note, habit_id, key="a")
    clear = (
        await db_session.execute(
            select(Goal.id).where(Goal.habit_id == habit_id, Goal.tier == "clear")
        )
    ).scalar_one()
    undone = await async_client.post(
        "/goal_completions/", json={"goal_id": clear, "completed_units": -2}, headers=headers
    )
    assert undone.json()["day_units"] == 0.0
    assert (await _today(async_client, note))["Evening walk"]["status"] == "open"

    again = (await _record(async_client, note, habit_id, key="b")).json()
    assert (again["status"], again["day_units"], again["streak"]) == ("done", 2.0, 1)


@pytest.mark.asyncio
async def test_an_amount_is_added_once_for_each_key(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """A retried amount is not added again; a new one is. The key is not optional."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    at = datetime.now(UTC).isoformat()
    for key, total in (("a", 1.0), ("a", 1.0), ("b", 2.0)):
        answer = await _record(
            async_client, note, habit_id, key=key, completed_units=1, occurred_at=at
        )
        assert answer.json()["day_units"] == total
    bare = await async_client.post(
        f"/agents/habits/{habit_id}/completions", json={"occurred_at": at}, headers=_bearer(note)
    )
    assert bare.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_the_day_is_the_persons_own(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The card sends UTC. Two minutes either side of midnight in Los Angeles land right."""
    _, user_id = await _allowed(async_client, clerk)
    await _zone(db_session, user_id, LOS_ANGELES)
    habit_id = await _habit(db_session, user_id)
    days = []
    for at, back in ((time(23, 58), 2), (time(0, 2), 1)):
        day = today_in_tz(LOS_ANGELES) - timedelta(days=back)
        local = datetime.combine(day, at, tzinfo=ZoneInfo(LOS_ANGELES)).astimezone(UTC)
        sent = local.isoformat().replace("+00:00", "Z")
        answer = await _record(
            async_client, service.note(ADA), habit_id, key=f"d{back}", occurred_at=sent
        )
        assert answer.json()["local_day"] == day.isoformat()
        days.append(day)
    stored = await db_session.execute(select(col(GoalCompletion.local_day)))
    assert sorted(stored.scalars()) == days


@pytest.mark.asyncio
async def test_a_moment_out_of_range_or_with_no_offset_is_refused(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The app's own window, by the app's own codes."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id)
    note = service.note(ADA)
    now = datetime.now(UTC)
    ahead = await _record(
        async_client, note, habit_id, occurred_at=(now + timedelta(days=2)).isoformat()
    )
    assert _refusal(ahead) == (400, "completion_date_in_future")
    old = await _record(
        async_client, note, habit_id, occurred_at=(now - timedelta(days=60)).isoformat()
    )
    assert _refusal(old) == (400, "completion_date_too_old")
    floating = await _record(async_client, note, habit_id, occurred_at="2026-12-27T09:00:00")
    assert floating.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _rows(db_session) == 0


# --- what was logged ----------------------------------------------------------


@pytest.mark.asyncio
async def test_logged_days_come_oldest_first_and_only_where_something_was_logged(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """The history the card draws, for the whole list or one habit on it."""
    _, user_id = await _allowed(async_client, clerk)
    walk = await _habit(db_session, user_id)
    await _habit(db_session, user_id, name="Coffee", goal={"is_additive": False})
    note = service.note(ADA)
    today = today_in_tz("UTC")
    for back, units in ((0, 0.5), (3, 2)):
        at = (datetime.now(UTC) - timedelta(days=back)).isoformat()
        await _record(
            async_client, note, walk, key=f"d{back}", completed_units=units, occurred_at=at
        )
    year = {"from": (today - timedelta(days=365)).isoformat(), "to": today.isoformat()}
    answer = (await async_client.get(DAYS, headers=_bearer(note), params=year)).json()
    assert (answer["from"], answer["to"]) == (year["from"], year["to"])
    assert [(h["name"], h["is_limit"], len(h["days"])) for h in answer["habits"]] == [
        ("Evening walk", False, 2),
        ("Coffee", True, 0),
    ]
    assert answer["habits"][0]["days"] == [
        {"local_day": (today - timedelta(days=3)).isoformat(), "units": 2.0, "done": True},
        {"local_day": today.isoformat(), "units": 0.5, "done": False},
    ]
    one = await async_client.get(DAYS, headers=_bearer(note), params=year | {"habit_id": walk})
    assert [h["habit_id"] for h in one.json()["habits"]] == [walk]


@pytest.mark.asyncio
async def test_a_stretch_that_makes_no_sense_is_refused(
    async_client: AsyncClient,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
) -> None:
    """In the future, backwards, or longer than a year."""
    await _allowed(async_client, clerk)
    today = today_in_tz("UTC")
    note = _bearer(service.note(ADA))
    for first, last, code in (
        (0, 1, "date_in_future"),
        (-1, -2, "dates_out_of_order"),
        (-366, 0, "dates_too_far_apart"),
    ):
        ends = {
            "from": (today + timedelta(days=first)).isoformat(),
            "to": (today + timedelta(days=last)).isoformat(),
        }
        assert _refusal(await async_client.get(DAYS, headers=note, params=ends)) == (400, code)
    tomorrow = {"on": (today + timedelta(days=1)).isoformat()}
    ahead = await async_client.get(TODAY, headers=note, params=tomorrow)
    assert _refusal(ahead) == (400, "date_in_future")


# --- what the log holds -------------------------------------------------------


@pytest.mark.asyncio
async def test_the_log_holds_outcomes_and_nothing_personal(
    async_client: AsyncClient,
    db_session: AsyncSession,
    clerk: ClerkStandIn,
    service: AccountServiceStandIn,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """No habit name, no amount, no note and no Workshop id (#4034)."""
    _, user_id = await _allowed(async_client, clerk)
    habit_id = await _habit(db_session, user_id, name="Unmistakable habit")
    note = service.note(ADA)
    with caplog.at_level(logging.INFO):
        await _today(async_client, note)
        await _record(async_client, note, habit_id, completed_units=1.2345)
    messages = [record.message for record in caplog.records]
    assert "agent_habits_read" in messages
    assert "agent_habit_recorded" in messages
    everything = " ".join(str(record.__dict__) for record in caplog.records)
    for private in ("Unmistakable habit", "1.2345", note, ADA):
        assert private not in everything


@pytest.mark.asyncio
async def test_one_persons_calls_do_not_use_up_anothers(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """Everybody's calls come from Habit Goblin's one address, so the budget is the account's."""
    await _allowed(async_client, clerk)
    await _allowed(async_client, clerk, "bea", BEA)
    adas, beas = service.note(ADA), service.note(BEA)
    refused = [(await _record(async_client, adas, 1, key=f"k{n}")).status_code for n in range(31)]
    assert refused == [HTTPStatus.NOT_FOUND] * 30 + [HTTPStatus.TOO_MANY_REQUESTS]
    assert (await _record(async_client, beas, 1)).status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_many_people_at_once_do_not_meet_the_floor_of_one_address(
    async_client: AsyncClient, clerk: ClerkStandIn, service: AccountServiceStandIn
) -> None:
    """Every tool call asks for access from one address: far more than sixty a minute pass."""
    await _allowed(async_client, clerk)
    await _allowed(async_client, clerk, "bea", BEA)
    notes = [_bearer(service.note(who)) for who in (ADA, BEA)]
    answers = [
        (await async_client.get(ACCESS, headers=notes[n % 2])).status_code for n in range(200)
    ]
    assert set(answers) == {HTTPStatus.OK}
