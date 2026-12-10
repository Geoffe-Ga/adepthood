"""Tests for the Return's daily Metta sit record (POST /metta-return/arc/sit, #3951).

A finished sit is filed under the local day it ended in the caller's own time
zone, at most once per arc per day, and the arc reports the latest such day as
``last_sat_on``. Nothing here is a streak: a missed day writes nothing, and no
stage progress is touched. A caller with no active arc gets the same 404 the
other lifecycle handlers raise.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.metta_return import METTA_SIT_DEFAULT_MINUTES, METTA_SIT_MAX_MINUTES
from models.metta_return_sit import MettaReturnSit
from models.stage_progress import StageProgress
from tests.routers.test_metta_return import _get_user, _seed_active_arc, _seed_progress, _signup

_SIT_URL = "/metta-return/arc/sit"
_STATE_URL = "/metta-return"
_ELIGIBLE_STAGE = 5


def _sit(minutes: int, *, ended: datetime | None = None) -> dict[str, str]:
    """A finished sit of ``minutes`` ending at ``ended`` (default: just now)."""
    end = ended if ended is not None else datetime.now(UTC) - timedelta(seconds=1)
    return {
        "started_at": (end - timedelta(minutes=minutes)).isoformat(),
        "ended_at": end.isoformat(),
    }


async def _sitter(
    client: AsyncClient, session: AsyncSession, name: str
) -> tuple[dict[str, str], int]:
    """An eligible caller with an active arc started a day ago."""
    headers = await _signup(client, name)
    user = await _get_user(session, f"{name}@example.com")
    assert user.id is not None
    await _seed_progress(session, user.id, current_stage=_ELIGIBLE_STAGE)
    await _seed_active_arc(session, user.id, started_at=datetime.now(UTC) - timedelta(days=1))
    return headers, user.id


async def _sit_rows(session: AsyncSession, user_id: int) -> int:
    result = await session.execute(
        select(func.count())
        .select_from(MettaReturnSit)
        .where(col(MettaReturnSit.user_id) == user_id)
    )
    return int(result.scalar_one())


@pytest.mark.asyncio
async def test_a_finished_sit_marks_today_as_sat(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A finished 20-minute sit files one row and reports today as the last sat day."""
    headers, user_id = await _sitter(async_client, db_session, "sitter")
    before = (await async_client.get(_STATE_URL, headers=headers)).json()
    assert before["arc"]["last_sat_on"] is None

    resp = await async_client.post(_SIT_URL, json=_sit(METTA_SIT_DEFAULT_MINUTES), headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    today = datetime.now(UTC).date().isoformat()
    assert resp.json()["last_sat_on"] == today
    assert "user_id" not in resp.json()
    after = (await async_client.get(_STATE_URL, headers=headers)).json()
    assert after["arc"]["last_sat_on"] == today
    rows = (
        (
            await db_session.execute(
                select(MettaReturnSit).where(col(MettaReturnSit.user_id) == user_id)
            )
        )
        .scalars()
        .all()
    )
    assert [row.minutes for row in rows] == [METTA_SIT_DEFAULT_MINUTES]


@pytest.mark.asyncio
async def test_a_second_sit_the_same_day_keeps_one_row(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Sitting twice in one day is welcome, and still one day sat — nothing is counted."""
    headers, user_id = await _sitter(async_client, db_session, "twicesitter")
    first = await async_client.post(_SIT_URL, json=_sit(METTA_SIT_DEFAULT_MINUTES), headers=headers)
    second = await async_client.post(_SIT_URL, json=_sit(5), headers=headers)

    assert first.status_code == HTTPStatus.OK
    assert second.status_code == HTTPStatus.OK
    assert await _sit_rows(db_session, user_id) == 1


@pytest.mark.asyncio
async def test_the_sit_lands_on_the_callers_own_local_day(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A sit ending at 03:00 UTC is still 'yesterday' for someone in Los Angeles."""
    headers, _user_id = await _sitter(async_client, db_session, "lasitter")
    user = await _get_user(db_session, "lasitter@example.com")
    user.timezone = "America/Los_Angeles"
    db_session.add(user)
    await db_session.commit()
    today = datetime.now(UTC).date()
    ended = datetime(today.year, today.month, today.day, 3, 0, tzinfo=UTC)
    if ended > datetime.now(UTC):
        ended -= timedelta(days=1)

    resp = await async_client.post(_SIT_URL, json=_sit(20, ended=ended), headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["last_sat_on"] == (ended.date() - timedelta(days=1)).isoformat()


@pytest.mark.asyncio
async def test_no_active_arc_is_a_404_and_writes_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Without a running arc there is no sit to file."""
    headers = await _signup(async_client, "noarcsitter")
    user = await _get_user(db_session, "noarcsitter@example.com")
    assert user.id is not None

    resp = await async_client.post(_SIT_URL, json=_sit(20), headers=headers)

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert await _sit_rows(db_session, user.id) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("make_payload", "reason"),
    [
        (
            lambda: {
                "started_at": "2026-12-01T10:20:00+00:00",
                "ended_at": "2026-12-01T10:00:00+00:00",
            },
            "return_sit_ends_before_start",
        ),
        (
            lambda: _sit(20, ended=datetime.now(UTC) + timedelta(hours=1)),
            "return_sit_in_future",
        ),
        (lambda: _sit(METTA_SIT_MAX_MINUTES + 1), "return_sit_too_long"),
    ],
)
async def test_an_impossible_sit_is_refused(
    async_client: AsyncClient,
    db_session: AsyncSession,
    make_payload: Callable[[], dict[str, str]],
    reason: str,
) -> None:
    """A sit that ends before it starts, ends in the future, or never ended is refused.

    Each payload is built when the case runs, not at collection: a long suite
    would otherwise age the "an hour from now" end into the past (#3956).
    """
    headers, user_id = await _sitter(async_client, db_session, f"bad{reason[-8:]}")

    resp = await async_client.post(_SIT_URL, json=make_payload(), headers=headers)

    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert reason in resp.text
    assert await _sit_rows(db_session, user_id) == 0


@pytest.mark.asyncio
async def test_naive_instants_and_extra_fields_are_refused(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Instants must carry a zone, and a client-sent duration is not accepted."""
    headers, user_id = await _sitter(async_client, db_session, "naivesitter")
    naive = await async_client.post(
        _SIT_URL,
        json={"started_at": "2026-12-01T10:00:00", "ended_at": "2026-12-01T10:20:00"},
        headers=headers,
    )
    extra = await async_client.post(_SIT_URL, json={**_sit(20), "minutes": 20}, headers=headers)

    assert naive.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert extra.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert await _sit_rows(db_session, user_id) == 0


@pytest.mark.asyncio
async def test_a_sit_never_touches_stage_progress(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Sitting is practice, not progress: the stage row is left exactly as it was."""
    headers, user_id = await _sitter(async_client, db_session, "stagesitter")
    before = (
        (
            await db_session.execute(
                select(StageProgress).where(col(StageProgress.user_id) == user_id)
            )
        )
        .scalars()
        .one()
    )
    snapshot = (before.current_stage, list(before.completed_stages), before.cycle_number)

    assert (await async_client.post(_SIT_URL, json=_sit(20), headers=headers)).status_code == 200

    await db_session.refresh(before)
    assert (before.current_stage, list(before.completed_stages), before.cycle_number) == snapshot


@pytest.mark.asyncio
async def test_lifecycle_responses_keep_reporting_the_sat_day(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Pausing and resuming after a sit still reports the day, so the client's arc stays true."""
    headers, _ = await _sitter(async_client, db_session, "pausesitter")
    await async_client.post(_SIT_URL, json=_sit(20), headers=headers)
    today = datetime.now(UTC).date().isoformat()

    paused = await async_client.post("/metta-return/arc/pause", headers=headers)
    resumed = await async_client.post("/metta-return/arc/resume", headers=headers)

    assert paused.json()["last_sat_on"] == today
    assert resumed.json()["last_sat_on"] == today


def test_sit_defaults_are_twenty_minutes_and_bounded() -> None:
    """The default sit is twenty minutes, comfortably inside the refusal ceiling."""
    assert METTA_SIT_DEFAULT_MINUTES == 20
    assert METTA_SIT_DEFAULT_MINUTES < METTA_SIT_MAX_MINUTES
