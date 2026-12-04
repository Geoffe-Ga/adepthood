"""The Return's habit triage endpoints (/metta-return, #3953).

Entering the Return asks once what each unlocked habit should do while the
person rests:

* **lock** -- rest it now. This is the existing release (``revealed`` off, a
  release row the Return can offer back, an unlock-log event); after the
  relaunch the normal stage schedule unlocks it again.
* **let go** -- soft-archive it (:attr:`models.habit.Habit.archived_at`). Its
  goals and completions stay for Stats and export, but it leaves the list, the
  schedule never reveals it again, and its name is free.
* **re-score on resume** -- change nothing now; mark it so the client opens the
  energy re-score and re-order for just these habits once the Return ends.
* **keep** -- the default for any habit named in no bucket.

The answer, or a "not now", is stamped on the arc so no device asks the same
arc twice. Every habit id goes through :func:`resolve_owned_habits`, so a
stranger's id is audited and skipped exactly like one that names nothing.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from database import get_session
from dependencies.ownership import resolve_owned_habits
from dependencies.timezone import current_user_timezone
from domain.habit_unlock_log import LockChange, record_lock_changes
from domain.return_arc_lock import active_arc_for_update
from error_responses import build_router
from errors import not_found
from models.habit import Habit
from models.habit_unlock_event import UnlockSource
from models.metta_return_habit_rescore import MettaReturnHabitRescore
from routers.auth import get_current_user
from routers.metta_return import (
    current_state,
    record_releases,
    releasable_habits,
    settle_before_logging,
)
from schemas.metta_return import (
    MettaReturnStateResponse,
    ReleaseHabitsRequest,
    TriageHabitsRequest,
)

logger = logging.getLogger(__name__)

router = build_router(prefix="/metta-return", tags=["metta-return"])


async def _live_owned(session: AsyncSession, habit_ids: list[int], user_id: int) -> list[Habit]:
    """The caller's habits among ``habit_ids`` that are not already let go."""
    owned = await resolve_owned_habits(session, habit_ids, user_id)
    return [habit for habit in owned if habit.archived_at is None]


async def _let_go(
    session: AsyncSession,
    user_id: int,
    habit_ids: list[int],
    change: LockChange,
) -> int:
    """Soft-archive the caller's live habits among ``habit_ids``; return how many.

    An archived habit is also locked, so every surface that reads ``revealed``
    drops it, and a habit that was unlocked logs that flip like any re-lock.
    Nothing is deleted.
    """
    live = await _live_owned(session, habit_ids, user_id)
    flipped = [habit for habit in live if habit.revealed]
    for habit in live:
        habit.archived_at = change.moment
        habit.revealed = False
        session.add(habit)
    await record_lock_changes(session, user_id, flipped, change)
    return len(live)


async def _rescore_marks(
    session: AsyncSession, arc_id: int, habit_ids: list[int]
) -> dict[int, MettaReturnHabitRescore]:
    """This arc's existing re-score marks for ``habit_ids``, keyed by habit id."""
    result = await session.execute(
        select(MettaReturnHabitRescore).where(
            col(MettaReturnHabitRescore.arc_id) == arc_id,
            col(MettaReturnHabitRescore.habit_id).in_(habit_ids),
        ),
    )
    return {row.habit_id: row for row in result.scalars().all()}


def _armed_mark(
    existing: MettaReturnHabitRescore | None,
    *,
    user_id: int,
    arc_id: int,
    habit_id: int,
    now: datetime,
) -> MettaReturnHabitRescore:
    """``existing`` re-armed, or a fresh mark when the habit has none on this arc."""
    row = existing or MettaReturnHabitRescore(
        user_id=user_id, arc_id=arc_id, habit_id=habit_id, marked_at=now
    )
    row.settled_at = None
    return row


async def _mark_rescore(
    session: AsyncSession,
    user_id: int,
    arc_id: int,
    habit_ids: list[int],
    now: datetime,
) -> int:
    """Mark the caller's live habits among ``habit_ids`` for re-score; return how many.

    One mark per habit per arc: a repeat answer re-arms a settled mark rather
    than inserting a second row, so the ``(arc_id, habit_id)`` constraint is
    never provoked under the arc lock the caller holds.
    """
    live = [h.id for h in await _live_owned(session, habit_ids, user_id) if h.id is not None]
    if not live:
        return 0
    existing = await _rescore_marks(session, arc_id, live)
    for habit_id in live:
        mark = _armed_mark(
            existing.get(habit_id), user_id=user_id, arc_id=arc_id, habit_id=habit_id, now=now
        )
        session.add(mark)
    return len(live)


@router.post("/arc/triage", response_model=MettaReturnStateResponse)
async def answer_triage(
    request: TriageHabitsRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> MettaReturnStateResponse:
    """Carry out the caller's habit triage for their running arc and record the answer.

    Raises 404 when the caller has no running arc. Locks the arc first, the
    order every Return writer keeps. Lock, let go and re-score each skip an id
    the caller does not own; a habit named in no bucket is kept as it is. The
    whole answer commits at once and returns the Return state.
    """
    await settle_before_logging(session, user_id, user_tz)
    arc = await active_arc_for_update(session, user_id)
    if arc is None or arc.id is None:
        raise not_found("return_arc")
    arc_id = arc.id
    now = datetime.now(UTC)
    change = LockChange(UnlockSource.METTA_RETURN, now, user_tz)
    locked = await releasable_habits(session, user_id, request.lock)
    await record_releases(session, user_id, arc_id, locked, change)
    let_go = await _let_go(session, user_id, request.let_go, change)
    rescore = await _mark_rescore(session, user_id, arc_id, request.rescore, now)
    arc.triage_answered_at = now
    session.add(arc)
    await session.commit()
    logger.info(
        "metta_return_triaged",
        extra={"user_id": user_id, "locked": len(locked), "let_go": let_go, "rescore": rescore},
    )
    return await current_state(session, user_id)


@router.post("/arc/triage/defer", response_model=MettaReturnStateResponse)
async def defer_triage(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MettaReturnStateResponse:
    """Record "not now" for the running arc's triage; idempotent, changes no habit.

    Raises 404 when the caller has no running arc. The first "not now" is the
    one kept, and an answered triage stays answered.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None:
        raise not_found("return_arc")
    if arc.triage_deferred_at is None:
        arc.triage_deferred_at = datetime.now(UTC)
        session.add(arc)
        await session.commit()
    return await current_state(session, user_id)


@router.post("/rescore/settle", response_model=MettaReturnStateResponse)
async def settle_rescore(
    request: ReleaseHabitsRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MettaReturnStateResponse:
    """Clear the re-score marks of the caller's habits the re-score has now covered.

    Needs no arc: the re-score runs once the Return has ended. Ids the caller
    does not own are audited and skipped; marks on other habits are untouched.
    """
    owned = await resolve_owned_habits(session, request.habit_ids, user_id)
    ids = [habit.id for habit in owned if habit.id is not None]
    if ids:
        result = await session.execute(
            select(MettaReturnHabitRescore).where(
                col(MettaReturnHabitRescore.user_id) == user_id,
                col(MettaReturnHabitRescore.habit_id).in_(ids),
                col(MettaReturnHabitRescore.settled_at).is_(None),
            ),
        )
        now = datetime.now(UTC)
        for row in result.scalars().all():
            row.settled_at = now
            session.add(row)
        await session.commit()
    return await current_state(session, user_id)
