"""A finished Return sit counts as a practice wherever practice is counted (#4157).

While a Return runs the Practice tab plays the metta sit in place of the
person's own practice, so the sit has to fill the weekly four, the stage's
practice and the Rhythm wave. The sit keeps its own record; nothing is copied
into ``PracticeSession``, so the person's own practice Story is untouched.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import today_in_tz
from domain.practice_insights import WEEKLY_TARGET_SESSIONS, monday_of
from models.course_stage import CourseStage
from models.metta_return_arc import MettaReturnArc
from models.metta_return_sit import MettaReturnSit
from models.practice import Practice
from models.practice_session import PracticeSession
from models.stage_progress import StageProgress
from models.user_practice import UserPractice
from services.invitations import _gather_active_days
from tests.routers.test_metta_return import _get_user, _seed_active_arc, _seed_progress, _signup

_STAGE = 5
_SIT_MINUTES = 20
_NOON = timedelta(hours=12)


async def _sitter(
    client: AsyncClient, session: AsyncSession, name: str
) -> tuple[dict[str, str], int]:
    """A signed-up caller at stage five with a running arc."""
    headers = await _signup(client, name)
    user = await _get_user(session, f"{name}@example.com")
    assert user.id is not None
    await _seed_progress(session, user.id, current_stage=_STAGE)
    await _seed_active_arc(session, user.id, started_at=datetime.now(UTC) - timedelta(days=20))
    return headers, user.id


async def _arc(session: AsyncSession, user_id: int) -> MettaReturnArc:
    result = await session.execute(
        select(MettaReturnArc).where(col(MettaReturnArc.user_id) == user_id)
    )
    return result.scalars().one()


async def _add_sit(
    session: AsyncSession, user_id: int, ended: datetime, *, minutes: int = _SIT_MINUTES
) -> None:
    """File one finished sit directly, on the UTC day it ended."""
    arc = await _arc(session, user_id)
    assert arc.id is not None
    session.add(
        MettaReturnSit(
            user_id=user_id,
            arc_id=arc.id,
            sat_on=ended.date(),
            started_at=ended - timedelta(minutes=minutes),
            ended_at=ended,
            minutes=minutes,
        )
    )
    await session.commit()


def _this_week_at_noon() -> list[datetime]:
    """Noon UTC on the first four days of the current week, whatever today is."""
    monday = datetime.combine(monday_of(today_in_tz("UTC")), datetime.min.time(), tzinfo=UTC)
    return [monday + timedelta(days=day) + _NOON for day in range(WEEKLY_TARGET_SESSIONS)]


async def _set_stage_started(session: AsyncSession, user_id: int, moment: datetime) -> None:
    result = await session.execute(
        select(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    progress = result.scalars().one()
    progress.stage_started_at = moment
    session.add(progress)
    await session.commit()


async def _set_program_started(session: AsyncSession, user_id: int, moment: datetime) -> None:
    result = await session.execute(
        select(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    progress = result.scalars().one()
    progress.program_started_at = moment
    session.add(progress)
    await session.commit()


@pytest.mark.asyncio
async def test_four_sits_make_a_full_week(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Four sits in one week read as four of four, with their minutes and their run."""
    headers, user_id = await _sitter(async_client, db_session, "fullweek")
    for ended in _this_week_at_noon():
        await _add_sit(db_session, user_id, ended)

    insights = (await async_client.get("/practice-sessions/insights", headers=headers)).json()
    count = (await async_client.get("/practice-sessions/week-count", headers=headers)).json()

    assert insights["weekly_counts"][-1]["count"] == WEEKLY_TARGET_SESSIONS
    assert insights["streak_weeks"] == 1
    assert count["count"] == WEEKLY_TARGET_SESSIONS


@pytest.mark.asyncio
async def test_a_sit_filed_through_the_route_is_counted_beside_an_ordinary_session(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The week adds both kinds of sitting, and no session row is written for the metta."""
    headers, user_id = await _sitter(async_client, db_session, "bothkinds")
    ended = datetime.now(UTC)
    sat = await async_client.post(
        "/metta-return/arc/sit",
        json={
            "started_at": (ended - timedelta(minutes=_SIT_MINUTES)).isoformat(),
            "ended_at": ended.isoformat(),
        },
        headers=headers,
    )
    assert sat.status_code == HTTPStatus.OK, sat.text
    own = await _select_practice(db_session, user_id, _STAGE)
    db_session.add(
        PracticeSession(user_id=user_id, user_practice_id=own, duration_minutes=5, timestamp=ended)
    )
    await db_session.commit()

    insights = (await async_client.get("/practice-sessions/insights", headers=headers)).json()
    story = (
        await async_client.get(f"/practice-sessions/story?user_practice_id={own}", headers=headers)
    ).json()

    assert insights["weekly_counts"][-1]["count"] == 2
    assert insights["total_minutes_30d"] == _SIT_MINUTES + 5
    assert story["total_sessions"] == 1


async def _select_practice(session: AsyncSession, user_id: int, stage: int) -> int:
    """Give the caller an open practice at ``stage``; returns the selection's id."""
    practice = Practice(
        stage_number=stage,
        name="Breath counting",
        description="Count the breath.",
        instructions="Sit and count.",
        default_duration_minutes=10,
        approved=True,
    )
    session.add(practice)
    await session.flush()
    assert practice.id is not None
    selection = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=stage,
        start_date=datetime.now(UTC).date(),
    )
    session.add(selection)
    await session.commit()
    assert selection.id is not None
    return selection.id


@pytest.mark.asyncio
async def test_a_sit_from_an_arc_since_left_still_counts_and_a_strangers_never_does(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Leaving the Return takes nothing back; another account's sit is not this one's."""
    headers, user_id = await _sitter(async_client, db_session, "leaver")
    stranger_headers, _stranger = await _sitter(async_client, db_session, "stranger")
    await _add_sit(db_session, user_id, datetime.now(UTC))
    left = await async_client.post("/metta-return/arc/leave", headers=headers)
    assert left.status_code == HTTPStatus.OK

    mine = (await async_client.get("/practice-sessions/week-count", headers=headers)).json()
    theirs = await async_client.get("/practice-sessions/week-count", headers=stranger_headers)

    assert mine["count"] == 1
    assert theirs.json()["count"] == 0


@pytest.mark.asyncio
async def test_a_sit_under_a_minute_moves_no_count(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The weekly rule already skips a zero-length sitting; metta is held to the same one."""
    headers, user_id = await _sitter(async_client, db_session, "blink")
    await _add_sit(db_session, user_id, datetime.now(UTC), minutes=0)

    insights = (await async_client.get("/practice-sessions/insights", headers=headers)).json()
    count = (await async_client.get("/practice-sessions/week-count", headers=headers)).json()

    assert insights["weekly_counts"][-1]["count"] == 0
    assert count["count"] == 0


async def _seed_course_stages(session: AsyncSession) -> None:
    """The catalogue rows the stage reads require, for the two stages under test."""
    session.add_all(
        CourseStage(
            title=f"Stage {number}",
            subtitle="Subtitle",
            stage_number=number,
            overview_url="https://example.com/stage",
            category="test",
            aspect="test-aspect",
            spiral_dynamics_color="blue",
            growing_up_stage="mythic",
            divine_gender_polarity="masculine",
            relationship_to_free_will="active",
            free_will_description="Active Yes-And-Ness",
        )
        for number in (_STAGE - 1, _STAGE)
    )
    await session.commit()


async def _stage(client: AsyncClient, headers: dict[str, str], stage: int) -> dict[str, float]:
    """One stage's progress from its own read, checked against the list's headline number."""
    single = (await client.get(f"/stages/{stage}/progress", headers=headers)).json()
    listed = (await client.get("/stages", headers=headers, follow_redirects=True)).json()
    row = next(item for item in listed if item["stage_number"] == stage)
    assert row["progress"] == single["overall_progress"]
    return dict(single)


@pytest.mark.asyncio
async def test_a_sit_meets_the_current_stages_practice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The practice part of the stage reads as met by a sit made since the stage began."""
    headers, user_id = await _sitter(async_client, db_session, "stagesitter")
    await _seed_course_stages(db_session)
    await _select_practice(db_session, user_id, _STAGE)
    before = await _stage(async_client, headers, _STAGE)
    await _set_stage_started(db_session, user_id, datetime.now(UTC) - timedelta(days=3))
    await _add_sit(db_session, user_id, datetime.now(UTC) - timedelta(minutes=1))

    after = await _stage(async_client, headers, _STAGE)

    assert before["practice_sessions_completed"] == 0
    assert after["practice_sessions_completed"] == 1
    assert after["overall_progress"] > before["overall_progress"]


@pytest.mark.asyncio
async def test_an_earlier_sit_stays_with_the_stage_whose_weeks_held_it(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Moving on does not carry a sit into the next stage, nor lose it from its own."""
    headers, user_id = await _sitter(async_client, db_session, "movedon")
    await _seed_course_stages(db_session)
    now = datetime.now(UTC)
    # Stages one to four fill the first 84 days, so day 80 of the program is stage four.
    await _set_program_started(db_session, user_id, now - timedelta(days=90))
    await _set_stage_started(db_session, user_id, now - timedelta(days=6))
    await _add_sit(db_session, user_id, now - timedelta(days=10))
    # Before the program began: an earlier pass's sit belongs to no stage of this one.
    await _add_sit(db_session, user_id, now - timedelta(days=100))

    current = await _stage(async_client, headers, _STAGE)
    previous = await _stage(async_client, headers, _STAGE - 1)

    assert current["practice_sessions_completed"] == 0
    assert previous["practice_sessions_completed"] == 1


@pytest.mark.asyncio
async def test_the_rhythm_wave_and_active_days_see_the_sit(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A day of metta is a day practised, and a day the person was here."""
    headers, user_id = await _sitter(async_client, db_session, "rhythm")
    await _set_program_started(db_session, user_id, datetime.now(UTC) - timedelta(days=5))
    empty = await _gather_active_days(db_session, user_id, "UTC")
    await _add_sit(db_session, user_id, datetime.now(UTC))

    overview = (await async_client.get("/progress/overview", headers=headers)).json()

    assert overview["rhythm"]["days"][-1]["daily_met"] == 1
    assert await _gather_active_days(db_session, user_id, "UTC") == empty + 1
