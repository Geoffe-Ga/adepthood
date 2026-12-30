"""Finishing the Return relaunches the course at Beige of this checkpoint (#3952).

``POST /metta-return/arc/relaunch`` is the explicit accept on the completion
card. Owner decisions (sheet 2026-12-03-return-mode, recorded on #3952): it
happens on completion and only on accept, and it stays in the SAME cycle: the
person lands on stage 1 of the cycle they are in (cycle 2 reads "Stage 11"),
never a new cycle. The running pass closes and a ``metta_return`` pass opens
today, the lifetime and Course high-water marks hold, the arc is left, and no
engagement data moves. The progress and arc rows are both locked, so a second
accept finds no arc and changes nothing.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import ensure_aware, to_user_date
from domain.metta_return import RETURN_TOTAL_DAYS
from domain.stage_progress import ensure_user_progress
from models.habit import Habit
from models.metta_return_arc import MettaReturnArc
from models.program_pass import PassOrigin, ProgramPass
from models.stage_progress import StageProgress

_RELAUNCH_URL = "/metta-return/arc/relaunch"
_TZ = "Pacific/Kiritimati"
_CYCLE = 2
# Day 150 of the pass falls in stage 8, the furthest stage the account has
# reached, so its Course chapters are dripping live when the relaunch lands.
_CURRENT_STAGE = 8
_HIGHEST = 8
_PASS_DAYS = 150
_COMPLETE_ARC_DAYS = RETURN_TOTAL_DAYS + 1
_UNFINISHED_ARC_DAYS = 10
# A scheduled re-run whose day came this many days ago, unsettled by any read.
_PENDING_DAYS_AGO = 3


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Create an account in ``_TZ`` and return ``(auth headers, user_id)``."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
            "timezone": _TZ,
        },
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, data["user_id"]


async def _passes(session: AsyncSession, user_id: int) -> list[ProgramPass]:
    """Every pass ``user_id`` has, oldest first, read fresh."""
    session.expire_all()
    result = await session.execute(
        select(ProgramPass)
        .where(col(ProgramPass.user_id) == user_id)
        .order_by(col(ProgramPass.pass_number))
    )
    return list(result.scalars().all())


async def _progress(session: AsyncSession, user_id: int) -> StageProgress:
    """The caller's progress row, read fresh."""
    session.expire_all()
    result = await session.execute(
        select(StageProgress).where(col(StageProgress.user_id) == user_id)
    )
    return result.scalar_one()


async def _mid_second_cycle(session: AsyncSession, user_id: int) -> StageProgress:
    """Put the account mid-stage-8 of its second cycle, with a live pass that began then."""
    await ensure_user_progress(session, user_id)
    progress = await _progress(session, user_id)
    (live,) = await _passes(session, user_id)
    anchor = datetime.now(UTC) - timedelta(days=_PASS_DAYS)
    progress.program_started_at = anchor
    progress.stage_started_at = anchor
    progress.cycle_number = _CYCLE
    progress.past_cycle_anchors = [(anchor - timedelta(days=300)).isoformat()]
    progress.current_stage = _CURRENT_STAGE
    progress.completed_stages = list(range(1, _CURRENT_STAGE))
    progress.highest_stage_reached = _HIGHEST
    live.pass_number = _CYCLE
    live.started_on = to_user_date(_TZ, anchor)
    session.add_all([progress, live])
    await session.commit()
    return await _progress(session, user_id)


async def _arc(session: AsyncSession, user_id: int, *, days_ago: int) -> MettaReturnArc:
    """An active arc begun ``days_ago`` days back."""
    arc = MettaReturnArc(user_id=user_id, started_at=datetime.now(UTC) - timedelta(days=days_ago))
    session.add(arc)
    await session.commit()
    await session.refresh(arc)
    return arc


def _today() -> date:
    return to_user_date(_TZ, datetime.now(UTC))


@pytest.mark.asyncio
async def test_relaunch_lands_on_beige_of_the_same_cycle(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 1, same cycle, fresh calendar from today; the marks hold."""
    headers, user_id = await _signup(async_client, "relaunch_beige")
    before = await _mid_second_cycle(db_session, user_id)
    held_anchors = list(before.past_cycle_anchors or [])
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)
    started = datetime.now(UTC)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    after = await _progress(db_session, user_id)
    assert after.current_stage == 1
    assert after.completed_stages == []
    assert after.cycle_number == _CYCLE
    assert after.highest_stage_reached == _HIGHEST
    assert after.past_cycle_anchors == held_anchors
    assert after.program_started_at is not None
    assert ensure_aware(after.program_started_at) >= started
    assert after.stage_started_at == after.program_started_at
    assert after.pending_pass_starts_on is None


@pytest.mark.asyncio
async def test_relaunch_over_an_arrived_pending_pass_keeps_the_cycle(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A re-run whose day came before any read settled it never loops the cycle.

    The relaunch is the first write to see the scheduled pass, so it records
    that pass as the one that ran -- but the cycle and its retained anchors are
    the relaunch's own to keep (ADR 0013): cycle 2 still reads "Stage 11".
    """
    headers, user_id = await _signup(async_client, "relaunch_pending")
    before = await _mid_second_cycle(db_session, user_id)
    held_anchors = list(before.past_cycle_anchors or [])
    before.pending_pass_starts_on = _today() - timedelta(days=_PENDING_DAYS_AGO)
    db_session.add(before)
    await db_session.commit()
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    after = await _progress(db_session, user_id)
    assert after.cycle_number == _CYCLE
    assert after.past_cycle_anchors == held_anchors
    assert after.current_stage == 1
    assert after.pending_pass_starts_on is None
    # Held twice -- by the arrival's loop, then by the relaunch -- and never lowered.
    assert (after.highest_drip_day or 0) > 0
    original, arrived, relaunched = await _passes(db_session, user_id)
    assert original.ended_on == _today() - timedelta(days=_PENDING_DAYS_AGO + 1)
    assert arrived.origin == PassOrigin.RESCAFFOLD
    assert arrived.started_on == _today() - timedelta(days=_PENDING_DAYS_AGO)
    assert arrived.ended_on == _today() - timedelta(days=1)
    assert relaunched.origin == PassOrigin.METTA_RETURN
    assert relaunched.started_on == _today()


@pytest.mark.asyncio
async def test_relaunch_holds_the_course_high_water_mark(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Readings already opened stay open: the drip mark is held before the reset."""
    headers, user_id = await _signup(async_client, "relaunch_course")
    before = await _mid_second_cycle(db_session, user_id)
    assert (before.highest_drip_day or 0) == 0
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert ((await _progress(db_session, user_id)).highest_drip_day or 0) > 0


@pytest.mark.asyncio
async def test_relaunch_closes_the_pass_and_opens_a_metta_return_pass_today(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The running pass ends yesterday with how far it got; the next opens today."""
    headers, user_id = await _signup(async_client, "relaunch_pass")
    await _mid_second_cycle(db_session, user_id)
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    outgoing, incoming = await _passes(db_session, user_id)
    assert outgoing.ended_on == _today() - timedelta(days=1)
    assert outgoing.reached_stage == _CURRENT_STAGE
    assert outgoing.completed is False
    assert incoming.pass_number == outgoing.pass_number + 1
    assert incoming.origin == PassOrigin.METTA_RETURN
    assert incoming.started_on == _today()
    assert incoming.ended_on is None


@pytest.mark.asyncio
async def test_relaunch_leaves_the_arc_and_answers_with_the_state(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The arc is stamped left, and the response is the Return state with no arc."""
    headers, user_id = await _signup(async_client, "relaunch_arc")
    await _mid_second_cycle(db_session, user_id)
    arc_id = (await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)).id

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["arc"] is None
    assert body["eligible"] is True
    assert "user_id" not in body
    db_session.expire_all()
    refreshed = await db_session.get(MettaReturnArc, arc_id)
    assert refreshed is not None
    assert refreshed.left_at is not None


@pytest.mark.asyncio
async def test_relaunch_before_the_return_completes_is_refused_and_changes_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """409 while weeks remain: no stage, pass or arc moves."""
    headers, user_id = await _signup(async_client, "relaunch_early")
    await _mid_second_cycle(db_session, user_id)
    arc_id = (await _arc(db_session, user_id, days_ago=_UNFINISHED_ARC_DAYS)).id

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "return_not_complete"
    assert (await _progress(db_session, user_id)).current_stage == _CURRENT_STAGE
    assert len(await _passes(db_session, user_id)) == 1
    refreshed = await db_session.get(MettaReturnArc, arc_id)
    assert refreshed is not None
    assert refreshed.left_at is None


@pytest.mark.asyncio
async def test_relaunch_without_an_arc_is_404(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """There is nothing to relaunch from."""
    headers, user_id = await _signup(async_client, "relaunch_none")
    await _mid_second_cycle(db_session, user_id)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert (await _progress(db_session, user_id)).current_stage == _CURRENT_STAGE


@pytest.mark.asyncio
async def test_a_second_accept_relaunches_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The arc is left by the first accept, so the second finds none and moves nothing."""
    headers, user_id = await _signup(async_client, "relaunch_twice")
    await _mid_second_cycle(db_session, user_id)
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)

    first = await async_client.post(_RELAUNCH_URL, headers=headers)
    passes_after_first = await _passes(db_session, user_id)
    anchor_after_first = (await _progress(db_session, user_id)).program_started_at
    second = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert first.status_code == HTTPStatus.OK
    assert second.status_code == HTTPStatus.NOT_FOUND
    assert len(await _passes(db_session, user_id)) == len(passes_after_first)
    assert (await _progress(db_session, user_id)).program_started_at == anchor_after_first


@pytest.mark.asyncio
async def test_relaunch_leaves_habits_untouched(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Engagement data does not move: a habit keeps its start, energy and reveal."""
    headers, user_id = await _signup(async_client, "relaunch_habits")
    await _mid_second_cycle(db_session, user_id)
    habit = Habit(
        name="Sit",
        icon="🕯️",
        start_date=date(2026, 6, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
        revealed=True,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    habit_id = habit.id
    await _arc(db_session, user_id, days_ago=_COMPLETE_ARC_DAYS)

    resp = await async_client.post(_RELAUNCH_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    db_session.expire_all()
    kept = await db_session.get(Habit, habit_id)
    assert kept is not None
    assert (kept.start_date, kept.energy_cost, kept.energy_return, kept.revealed) == (
        date(2026, 6, 1),
        1,
        2,
        True,
    )


@pytest.mark.asyncio
async def test_relaunch_requires_auth(async_client: AsyncClient) -> None:
    """Unauthenticated callers are refused."""
    resp = await async_client.post(_RELAUNCH_URL)
    assert resp.status_code == HTTPStatus.UNAUTHORIZED
