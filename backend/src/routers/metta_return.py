"""The Return arc lifecycle endpoints (/metta-return).

The Return is a declinable five-week Metta arc, offered only once Blue stage has
been passed (see :func:`domain.metta_return.is_return_eligible`). Accepting it
starts a guided arc the caller can pause, resume, or leave at any time with no
penalty. Every action is scoped to the caller resolved from the JWT — no
``user_id`` is ever accepted from the body or path, nor returned — and only one
lifecycle action mutates :class:`StageProgress`: accepting the relaunch a
finished arc offers (``POST /arc/relaunch``, #3952), which begins the current
cycle again at Beige.

``GET`` is read-only: it reads (never provisions) stage progress to report
eligibility and projects the caller's active arc, if any. The write handlers
select the caller's active arc ``FOR UPDATE`` so concurrent lifecycle calls
serialize, and an arc the caller does not own is indistinguishable from a
missing one — both raise the same 404.
"""

from __future__ import annotations

import logging
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING, Annotated

from fastapi import Depends, status
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from database import get_session
from dependencies.ownership import resolve_owned_habits
from dependencies.timezone import current_user_timezone
from domain.dates import ensure_aware, to_user_date
from domain.habit_unlock_log import LockChange, record_lock_changes
from domain.metta_return import (
    METTA_SIT_MAX_MINUTES,
    RETURN_SEQUENCE,
    active_return_week,
    current_offer_episode,
    is_return_complete,
    is_return_eligible,
    offer_episode_identity,
    resumed_start,
)
from domain.pass_rescaffold import relaunch_in_cycle, settle_pending_pass
from domain.return_arc_lock import active_arc_for_update
from domain.stage_progress import get_user_progress, get_user_progress_for_update
from error_responses import build_router
from errors import conflict, not_found, unprocessable
from models.habit import Habit
from models.habit_unlock_event import UnlockSource
from models.metta_return_arc import MettaReturnArc
from models.metta_return_habit_release import MettaReturnHabitRelease
from models.metta_return_habit_rescore import MettaReturnHabitRescore
from models.metta_return_offer_dismissal import MettaReturnOfferDismissal
from models.metta_return_sit import MettaReturnSit
from models.program_pass import PassOrigin
from routers.auth import get_current_user
from schemas.metta_return import (
    DismissReturnOfferRequest,
    MettaReturnStateResponse,
    RecordSitRequest,
    ReleasedHabitResponse,
    ReleaseHabitsRequest,
    ReturnArcResponse,
    ReturnWeekResponse,
    TriageStatus,
)

if TYPE_CHECKING:
    from models.stage_progress import StageProgress

# A finished sit may report an end a little ahead of the server's clock (device
# skew); anything further ahead is not a sit that has happened.
_SIT_CLOCK_SKEW = timedelta(minutes=5)
_SECONDS_PER_MINUTE = 60

logger = logging.getLogger(__name__)

router = build_router(
    prefix="/metta-return", tags=["metta-return"], extra_statuses=(status.HTTP_409_CONFLICT,)
)


def _week_focus(week: int) -> str:
    """Return the focus string for a 1-based Return week."""
    return RETURN_SEQUENCE[week - 1].focus.value


def _triage_status(arc: MettaReturnArc) -> TriageStatus:
    """Where the arc's habit triage stands (#3953): an answer outranks a "not now"."""
    if arc.triage_answered_at is not None:
        return "answered"
    if arc.triage_deferred_at is not None:
        return "deferred"
    return "pending"


def _to_arc_response(
    arc: MettaReturnArc, now: datetime, last_sat_on: date | None = None
) -> ReturnArcResponse:
    """Project an arc row onto its owner-key-free DTO with the current week."""
    week = active_return_week(arc.started_at, arc.paused_at, now)
    return ReturnArcResponse(
        started_at=arc.started_at,
        paused=arc.paused_at is not None,
        week=week,
        focus=_week_focus(week),
        complete=is_return_complete(arc.started_at, arc.paused_at, now),
        last_sat_on=last_sat_on,
        triage=_triage_status(arc),
    )


async def _last_sat_on(session: AsyncSession, arc_id: int | None) -> date | None:
    """Return the local day of the arc's latest finished sit, or None; no row lock."""
    if arc_id is None:
        return None
    result = await session.execute(
        select(func.max(col(MettaReturnSit.sat_on))).where(col(MettaReturnSit.arc_id) == arc_id),
    )
    return result.scalar_one_or_none()


async def _arc_response(
    session: AsyncSession, arc: MettaReturnArc, now: datetime
) -> ReturnArcResponse:
    """Project an arc with the day of its latest finished sit (#3951)."""
    return _to_arc_response(arc, now, await _last_sat_on(session, arc.id))


def _sequence_response() -> list[ReturnWeekResponse]:
    """Project the whole Return sequence onto its DTO list, in week order."""
    return [
        ReturnWeekResponse(
            week_number=week.week_number,
            focus=week.focus.value,
            title=week.title,
            framing=week.framing,
        )
        for week in RETURN_SEQUENCE
    ]


async def _active_arc(session: AsyncSession, user_id: int) -> MettaReturnArc | None:
    """Return the caller's active (``left_at IS NULL``) arc, or None — no row lock.

    Used by the read-only ``GET`` handler, which never writes: it must not take
    the exclusive ``FOR UPDATE`` lock the write handlers use, or concurrent GETs
    from one caller would serialize on that caller's arc row for no reason.
    Selecting by owner *and* active-ness means another user's arc is invisible
    here, mirroring :func:`active_arc_for_update`.
    """
    result = await session.execute(
        select(MettaReturnArc).where(
            col(MettaReturnArc.user_id) == user_id,
            col(MettaReturnArc.left_at).is_(None),
        ),
    )
    return result.scalars().first()


async def _released_habits(session: AsyncSession, user_id: int) -> list[ReleasedHabitResponse]:
    """Project every habit the caller has released, across all their arcs, in a stable order.

    A single join query (never N+1) fetches every release row the caller owns
    with its habit's name, icon, and live ``revealed`` flag, ordered by
    ``released_at`` then ``habit_id`` so the list is deterministic. A habit
    released in more than one arc collapses to its latest release, so no habit is
    ever offered twice.

    The projection spans arcs rather than one arc, because a release is a soft
    pause on a *habit*, not a fact about an arc. Scoping it to the active arc
    made every habit released in an arc the caller then left vanish from the
    surface that paused it, which turned a soft pause into a one-way door.

    ``recommitted`` is derived from *both* the release row and the habit itself —
    ``recommitted_at`` being stamped OR the habit currently being ``revealed`` —
    because ``Habit.revealed`` is also directly writable through
    ``PUT /habits/{id}`` (the Habit Settings toggle / bulk-reveal flow), so a
    habit re-enabled outside the Return must not keep reading as resting. This
    keeps ``recommitted`` a faithful projection of the single source of truth
    (``Habit.revealed``) rather than drifting from it. No owner key or surrogate
    row id is projected.
    """
    result = await session.execute(
        select(MettaReturnHabitRelease, Habit)
        .join(Habit, col(Habit.id) == col(MettaReturnHabitRelease.habit_id))
        .where(
            col(MettaReturnHabitRelease.user_id) == user_id,
            col(Habit.archived_at).is_(None),
        )
        .order_by(
            col(MettaReturnHabitRelease.released_at),
            col(MettaReturnHabitRelease.habit_id),
        ),
    )
    latest: dict[int, ReleasedHabitResponse] = {}
    for release, habit in result.all():
        latest[release.habit_id] = ReleasedHabitResponse(
            habit_id=release.habit_id,
            name=habit.name,
            icon=habit.icon,
            recommitted=release.recommitted_at is not None or habit.revealed,
        )
    return list(latest.values())


async def releasable_habits(
    session: AsyncSession,
    user_id: int,
    habit_ids: list[int],
) -> list[Habit]:
    """Return the caller's still-unlocked habits among ``habit_ids``.

    Ownership of every id is decided by :func:`resolve_owned_habits`, which
    audits any id belonging to somebody else and drops it; what survives is
    filtered to habits that are still unlocked. An unowned, unknown, or
    already-locked id is therefore skipped silently, and an unowned id stays
    indistinguishable from a nonexistent one in the response.
    """
    owned = await resolve_owned_habits(session, habit_ids, user_id)
    return [habit for habit in owned if habit.revealed]


async def _existing_releases_by_habit(
    session: AsyncSession,
    arc_id: int,
    habit_ids: list[int],
) -> dict[int, MettaReturnHabitRelease]:
    """Return this arc's release rows for ``habit_ids``, keyed by habit id.

    Used to keep release idempotent and consistent: a habit already recorded for
    the arc is not inserted a second time (the ``(arc_id, habit_id)`` unique
    constraint is never provoked on the repeat-release path), and a row left
    re-committed is re-armed rather than duplicated when its habit is released
    again.
    """
    if not habit_ids:
        return {}
    result = await session.execute(
        select(MettaReturnHabitRelease).where(
            col(MettaReturnHabitRelease.arc_id) == arc_id,
            col(MettaReturnHabitRelease.habit_id).in_(habit_ids),
        ),
    )
    return {row.habit_id: row for row in result.scalars().all()}


async def _live_releases(
    session: AsyncSession,
    user_id: int,
    habit_ids: list[int],
) -> list[tuple[MettaReturnHabitRelease, Habit]]:
    """Return the caller's not-yet-recommitted releases among ``habit_ids``, with habits.

    One join query pairs each still-live release (``recommitted_at IS NULL``)
    with its habit, so an id the caller never released is absent and thus
    ignored, and no habit is loaded in a second round trip. Scoped to the caller
    rather than to one arc: a release left behind in an arc the caller has since
    walked away from is still theirs to take back up.
    """
    if not habit_ids:
        return []
    result = await session.execute(
        select(MettaReturnHabitRelease, Habit)
        .join(Habit, col(Habit.id) == col(MettaReturnHabitRelease.habit_id))
        .where(
            col(MettaReturnHabitRelease.user_id) == user_id,
            col(MettaReturnHabitRelease.recommitted_at).is_(None),
            col(MettaReturnHabitRelease.habit_id).in_(habit_ids),
            # A let-go habit (#3953) is archived for good, not resting.
            col(Habit.archived_at).is_(None),
        ),
    )
    return [(release, habit) for release, habit in result.all()]


async def _caller_has_arc_for_update(session: AsyncSession, user_id: int) -> bool:
    """Lock every arc the caller owns, oldest first, and report whether any exist.

    Re-committing spans arcs, so it cannot serialize on the single active arc the
    other lifecycle handlers lock — after a ``leave`` there is no active arc to
    lock at all. Taking the caller's whole (short) arc list ``FOR UPDATE`` in a
    deterministic ``id`` order gives re-commit the same mutual exclusion against
    a concurrent release without opening a lock-ordering cycle between two
    callers. A caller who has never opened an arc can hold no release, and falls
    through to the same 404 the other handlers raise.
    """
    result = await session.execute(
        select(MettaReturnArc)
        .where(col(MettaReturnArc.user_id) == user_id)
        .order_by(col(MettaReturnArc.id))
        .with_for_update(),
    )
    return result.scalars().first() is not None


async def _offer_dismissed(session: AsyncSession, user_id: int, episode: str | None) -> bool:
    """Return whether the caller has dismissed the offer for this episode; no row lock.

    A ``None`` episode (ineligible or no progress) can never have been dismissed.
    Otherwise this is a lock-free existence check, mirroring :func:`_active_arc`'s
    plain ``select`` so the read path never serializes on a row.
    """
    if episode is None:
        return False
    result = await session.execute(
        select(MettaReturnOfferDismissal).where(
            col(MettaReturnOfferDismissal.user_id) == user_id,
            col(MettaReturnOfferDismissal.episode_key) == episode,
        ),
    )
    return result.scalars().first() is not None


async def _record_dismissal(session: AsyncSession, user_id: int, episode: str) -> None:
    """Idempotently persist a dismissal for (user, episode), tolerating races.

    A pre-check skips a redundant insert when the episode is already dismissed. A
    truly concurrent double-insert trips the unique index, whose ``IntegrityError``
    is caught and treated as success, since the row now exists either way.
    """
    if await _offer_dismissed(session, user_id, episode):
        return
    session.add(
        MettaReturnOfferDismissal(
            user_id=user_id,
            episode_key=episode,
            dismissed_at=datetime.now(UTC),
        ),
    )
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()


async def _pending_rescore_ids(session: AsyncSession, user_id: int) -> list[int]:
    """The caller's habits marked "re-score on resume" and not yet re-scored (#3953).

    Spans arcs, because a mark waits for the end of the Return and the arc has
    closed by then. A habit since let go is archived, so it is never offered.
    """
    result = await session.execute(
        select(col(MettaReturnHabitRescore.habit_id))
        .join(Habit, col(Habit.id) == col(MettaReturnHabitRescore.habit_id))
        .where(
            col(MettaReturnHabitRescore.user_id) == user_id,
            col(MettaReturnHabitRescore.settled_at).is_(None),
            col(Habit.archived_at).is_(None),
        )
        .distinct()
        .order_by(col(MettaReturnHabitRescore.habit_id)),
    )
    return list(result.scalars().all())


async def _build_state(
    session: AsyncSession,
    user_id: int,
    progress: StageProgress | None,
    arc: ReturnArcResponse | None,
    *,
    offer_dismissed: bool,
) -> MettaReturnStateResponse:
    """Project the caller's progress, arc and habit marks onto the full Return state DTO."""
    return MettaReturnStateResponse(
        eligible=is_return_eligible(progress),
        offer_episode=offer_episode_identity(progress),
        weeks=_sequence_response(),
        arc=arc,
        offer_dismissed=offer_dismissed,
        released_habits=await _released_habits(session, user_id),
        rescore_habit_ids=await _pending_rescore_ids(session, user_id),
    )


async def current_state(session: AsyncSession, user_id: int) -> MettaReturnStateResponse:
    """Read the caller's whole Return state without a row lock or provisioning."""
    progress = await get_user_progress(session, user_id)
    arc = await _active_arc(session, user_id)
    dismissed = await _offer_dismissed(session, user_id, current_offer_episode(progress))
    arc_response = await _arc_response(session, arc, datetime.now(UTC)) if arc is not None else None
    return await _build_state(session, user_id, progress, arc_response, offer_dismissed=dismissed)


@router.get("", response_model=MettaReturnStateResponse)
async def get_state(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MettaReturnStateResponse:
    """Return the caller's eligibility, week sequence, active arc, and offer state.

    Read-only: stage progress is fetched (never provisioned), so a brand-new
    user's row is not created as a side effect. ``arc`` is the caller's active
    arc projected to its current week, or ``None`` when there is none, and
    ``offer_dismissed`` reflects any dismissal of the current offer episode.
    """
    return await current_state(session, user_id)


@router.post("/arc", status_code=status.HTTP_201_CREATED, response_model=ReturnArcResponse)
async def start_arc(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ReturnArcResponse:
    """Start a Return arc for an eligible caller, landing on week 1 (focus self).

    Rejected with 409 when the caller has not passed Blue or already has an
    active arc, so a duplicate is never created. On success a fresh arc is
    inserted with ``started_at`` at the current UTC instant. Two truly
    concurrent starts both clear the pre-check (there is no row to lock yet), so
    the partial-unique active-arc index is the real guard: the loser's insert
    raises ``IntegrityError``, which is caught and collapsed to the same 409 the
    sequential path returns.
    """
    progress = await get_user_progress(session, user_id)
    if not is_return_eligible(progress):
        raise conflict("return_not_eligible")
    if await active_arc_for_update(session, user_id) is not None:
        raise conflict("return_arc_already_active")
    now = datetime.now(UTC)
    arc = MettaReturnArc(user_id=user_id, started_at=now)
    session.add(arc)
    try:
        await session.commit()
    except IntegrityError as exc:
        await session.rollback()
        raise conflict("return_arc_already_active") from exc
    await session.refresh(arc)
    return _to_arc_response(arc, now)


@router.post("/arc/pause", response_model=ReturnArcResponse)
async def pause_arc(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ReturnArcResponse:
    """Pause the caller's active arc, freezing its reported week; idempotent.

    Raises 404 when the caller has no active arc. Pausing an already-paused arc
    is a 200 no-op that keeps the original pause instant, so the frozen week
    does not drift.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None:
        raise not_found("return_arc")
    now = datetime.now(UTC)
    if arc.paused_at is None:
        arc.paused_at = now
        session.add(arc)
        await session.commit()
        await session.refresh(arc)
    return await _arc_response(session, arc, now)


@router.post("/arc/resume", response_model=ReturnArcResponse)
async def resume_arc(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ReturnArcResponse:
    """Resume the caller's paused arc so its week advances again; idempotent.

    Raises 404 when the caller has no active arc. Resuming shifts ``started_at``
    forward by the paused duration so no elapsed weeks are lost, then clears the
    pause. Resuming an arc that is not paused is a 200 no-op.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None:
        raise not_found("return_arc")
    now = datetime.now(UTC)
    if arc.paused_at is not None:
        arc.started_at = resumed_start(arc.started_at, arc.paused_at, now)
        arc.paused_at = None
        session.add(arc)
        await session.commit()
        await session.refresh(arc)
    return await _arc_response(session, arc, now)


@router.post("/arc/leave", response_model=ReturnArcResponse)
async def leave_arc(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ReturnArcResponse:
    """Leave the caller's active arc, returning its final projected state.

    Raises 404 when the caller has no active arc. Setting ``left_at`` frees the
    partial-unique slot, so the arc no longer counts as active and a fresh arc
    can be started afterward.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None:
        raise not_found("return_arc")
    now = datetime.now(UTC)
    arc.left_at = now
    session.add(arc)
    await session.commit()
    await session.refresh(arc)
    return await _arc_response(session, arc, now)


@router.post("/arc/relaunch", response_model=MettaReturnStateResponse)
async def relaunch_at_beige(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> MettaReturnStateResponse:
    """Accept a finished Return's relaunch: Beige of this cycle, as a new pass (#3952).

    Only on accept and only once the five weeks have closed (owner decision,
    sheet 2026-12-03-return-mode): 404 with no active arc, 409
    ``return_not_complete`` while weeks remain. The arc row and then the
    progress row are taken ``FOR UPDATE`` -- the same order every other arc
    writer uses -- and the relaunch stamps ``left_at`` in the same commit, so
    a second accept finds no active arc and relaunches nothing.

    The cycle is kept; see :func:`domain.pass_rescaffold.relaunch_in_cycle`
    for what moves and what holds. Answers with the Return state, which now
    has no arc.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None:
        raise not_found("return_arc")
    now = datetime.now(UTC)
    if not is_return_complete(arc.started_at, arc.paused_at, now):
        raise conflict("return_not_complete")
    progress = await get_user_progress_for_update(session, user_id)
    if progress is None:
        raise not_found("stage_progress")
    await relaunch_in_cycle(session, progress, origin=PassOrigin.METTA_RETURN, now=now, tz=user_tz)
    arc.left_at = now
    session.add_all([arc, progress])
    await session.commit()
    await session.refresh(progress)
    logger.info(
        "metta_return_relaunched",
        extra={"user_id": user_id, "cycle_number": progress.cycle_number},
    )
    dismissed = await _offer_dismissed(session, user_id, current_offer_episode(progress))
    return await _build_state(session, user_id, progress, None, offer_dismissed=dismissed)


def _apply_release(
    session: AsyncSession,
    user_id: int,
    arc_id: int,
    habit: Habit,
    existing: dict[int, MettaReturnHabitRelease],
) -> None:
    """Pause one habit and record or re-arm its release row for this arc.

    A habit with no row for this arc gets a fresh one; a habit whose prior row
    was re-committed is re-armed (its ``recommitted_at`` cleared) so a released
    habit is never projected as re-committed; a still-live row is left untouched.
    """
    habit.revealed = False
    session.add(habit)
    row = existing.get(habit.id) if habit.id is not None else None
    if row is None:
        session.add(
            MettaReturnHabitRelease(
                user_id=user_id,
                arc_id=arc_id,
                habit_id=habit.id,
                released_at=datetime.now(UTC),
            ),
        )
    elif row.recommitted_at is not None:
        row.recommitted_at = None
        session.add(row)


async def record_releases(
    session: AsyncSession,
    user_id: int,
    arc_id: int,
    habits: list[Habit],
    change: LockChange,
) -> None:
    """Pause each releasable habit, record (or re-arm) its release row, and log the flip.

    Every releasable habit is flipped to ``revealed=False`` (a soft pause that
    keeps its goals and completions), so repeat releases stay idempotent while a
    re-committed habit released again is re-armed rather than duplicated.
    Releasable habits are all still unlocked, so each one is a real flip, and
    each is logged to the unlock log (#3745) in the caller's transaction.
    """
    existing = await _existing_releases_by_habit(
        session,
        arc_id,
        [habit.id for habit in habits if habit.id is not None],
    )
    for habit in habits:
        _apply_release(session, user_id, arc_id, habit, existing)
    await record_lock_changes(session, user_id, habits, change)


async def settle_before_logging(session: AsyncSession, user_id: int, user_tz: str) -> None:
    """Open a pending pass whose day has come, before a release or recommit logs a flip.

    The unlock log tags each event with the live pass, so a flip on or after
    the pending day must close the old pass first or its event is stranded in
    a pass that has already ended -- the same order ``PUT /habits/{id}`` keeps.
    Settling commits, so it runs before the arc row is locked or anything is
    mutated. An account with no progress row is not provisioned one here.
    """
    progress = await get_user_progress(session, user_id)
    if progress is not None:
        await settle_pending_pass(session, progress, tz=user_tz)


@router.post("/arc/release", response_model=list[ReleasedHabitResponse])
async def release_habits(
    request: ReleaseHabitsRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> list[ReleasedHabitResponse]:
    """Release a batch of the caller's habits within their active Return arc.

    Raises 404 when the caller has no active arc. Each named habit that the
    caller owns and that is still unlocked is softly paused (``revealed`` flips
    to False, preserving its goals and completions) and recorded as released for
    the arc; ids that are unowned, unknown, or already locked are skipped
    silently. Returns the arc's full released list.

    The arc is locked ``FOR UPDATE`` (:func:`active_arc_for_update`) so two
    releases for the same arc fully serialize: the second waits on the arc row,
    and by the time it runs its ``_existing_releases_by_habit`` pre-check already
    sees the first's committed rows, so it never re-inserts. The
    ``(arc_id, habit_id)`` unique constraint is therefore never provoked here,
    and no ``IntegrityError`` catch is needed — one (which would abort the whole
    transaction, not a single item) would be dead code that misleadingly implies
    per-item recovery.

    Each flip is logged as a ``metta_return`` re-lock (#3745) in the same commit.
    """
    await settle_before_logging(session, user_id, user_tz)
    arc = await active_arc_for_update(session, user_id)
    if arc is None or arc.id is None:
        raise not_found("return_arc")
    arc_id = arc.id
    habits = await releasable_habits(session, user_id, request.habit_ids)
    change = LockChange(UnlockSource.METTA_RETURN, datetime.now(UTC), user_tz)
    await record_releases(session, user_id, arc_id, habits, change)
    await session.commit()
    return await _released_habits(session, user_id)


def _recommit(
    session: AsyncSession, release: MettaReturnHabitRelease, habit: Habit, now: datetime
) -> bool:
    """Stamp ``release`` re-committed and unlock its habit; whether the lock actually moved."""
    release.recommitted_at = now
    session.add(release)
    if habit.revealed:
        return False
    habit.revealed = True
    session.add(habit)
    return True


async def _recommit_owned(
    session: AsyncSession, user_id: int, habit_ids: list[int], now: datetime
) -> list[Habit]:
    """Re-commit the caller's live releases among ``habit_ids``; the habits whose lock opened.

    Ownership of every id is decided by :func:`resolve_owned_habits` first, so a
    cross-tenant id is audited and dropped before anything is written.
    """
    owned = await resolve_owned_habits(session, habit_ids, user_id)
    owned_ids = [habit.id for habit in owned if habit.id is not None]
    return [
        habit
        for release, habit in await _live_releases(session, user_id, owned_ids)
        if _recommit(session, release, habit, now)
    ]


@router.post("/arc/recommit", response_model=list[ReleasedHabitResponse])
async def recommit_habits(
    request: ReleaseHabitsRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> list[ReleasedHabitResponse]:
    """Re-commit a batch of the caller's habits released in any of their Return arcs.

    Raises 404 only when the caller has never opened an arc, since there is then
    nothing that could have been released. Each named habit the caller owns that
    was released and not yet re-committed is unlocked (``revealed`` flips back to
    True) and stamped with ``recommitted_at``; an id the caller never released is
    ignored, and re-committing an already-recommitted habit is a no-op, so the
    call is idempotent. Works while the arc is time-complete, paused, or already
    left. Returns the caller's full released list.

    The scope is the caller, not one arc. Releasing is a soft pause on a *habit*,
    and resolving the active arc stranded every habit released in an arc the
    caller subsequently left: ``left_at`` makes that arc unresolvable, so the
    endpoint 404'd and the only way back was an undiscoverable long-press.
    Spanning arcs means the invitation that paused a habit can always undo
    itself. Ownership of every id in the body is decided explicitly by
    :func:`resolve_owned_habits` before any write, so a cross-tenant id is
    audited and dropped rather than silently relied on the query filter.

    A habit whose lock actually opens is logged as a ``metta_return`` unlock
    (#3745) in the same commit; one already unlocked elsewhere is stamped but
    not logged, because its lock did not move.
    """
    await settle_before_logging(session, user_id, user_tz)
    if not await _caller_has_arc_for_update(session, user_id):
        raise not_found("return_arc")
    change = LockChange(UnlockSource.METTA_RETURN, datetime.now(UTC), user_tz)
    opened = await _recommit_owned(session, user_id, request.habit_ids, change.moment)
    await record_lock_changes(session, user_id, opened, change)
    await session.commit()
    return await _released_habits(session, user_id)


@router.post("/offer/dismiss", response_model=MettaReturnStateResponse)
async def dismiss_offer(
    body: DismissReturnOfferRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> MettaReturnStateResponse:
    """Dismiss the Return offer for the caller's current episode; idempotent.

    Requires the opaque identity observed on GET, returning 409 for a stale
    or other-account identity. An omitted identity fails request validation.
    An ineligible caller receives 409 because there is no episode to dismiss.
    Stage progress is read (never provisioned) and no arc is opened.
    A repeat dismiss of the same episode collapses to the same success backed by
    a single row, and any stage or cycle advance opens a fresh episode whose
    offer surfaces again.
    """
    progress = await get_user_progress(session, user_id)
    episode = current_offer_episode(progress)
    if episode is None:
        raise conflict("return_not_eligible")
    if body.expected_offer_episode != offer_episode_identity(progress):
        raise conflict("return_offer_changed")
    await _record_dismissal(session, user_id, episode)
    # ``_record_dismissal`` may roll back on a concurrent-insert IntegrityError,
    # which expires every ORM instance (including ``progress``). Re-materialize it
    # so the response projection never touches an expired attribute.
    progress = await get_user_progress(session, user_id)
    arc = await _active_arc(session, user_id)
    now = datetime.now(UTC)
    # Progress can advance around the dismissal commit. Report the episode in
    # this response, not unconditional success for the originally chosen one.
    dismissed = await _offer_dismissed(session, user_id, current_offer_episode(progress))
    arc_response = await _arc_response(session, arc, now) if arc is not None else None
    return await _build_state(session, user_id, progress, arc_response, offer_dismissed=dismissed)


def _sit_minutes(request: RecordSitRequest, now: datetime) -> int:
    """Validate a finished sit's instants and return its whole minutes.

    Refused with 422 when it ends before it starts, ends in the future beyond a
    small clock skew, or runs past :data:`METTA_SIT_MAX_MINUTES` (a timer left
    running, not a sit). A sit shorter than a minute still counts as zero
    minutes: the person chose when to stop, and nothing here grades it.
    """
    started, ended = ensure_aware(request.started_at), ensure_aware(request.ended_at)
    if ended <= started:
        raise unprocessable("return_sit_ends_before_start")
    if ended > now + _SIT_CLOCK_SKEW:
        raise unprocessable("return_sit_in_future")
    minutes = int((ended - started).total_seconds()) // _SECONDS_PER_MINUTE
    if minutes > METTA_SIT_MAX_MINUTES:
        raise unprocessable("return_sit_too_long")
    return minutes


@router.post("/arc/sit", response_model=ReturnArcResponse)
async def record_sit(
    request: RecordSitRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> ReturnArcResponse:
    """Record a finished daily Metta sit on the caller's active arc (#3951).

    Raises 404 when the caller has no active arc. The sit is filed under the
    local day it ended in the caller's own time zone; a second finished sit the
    same day is a 200 no-op that keeps the first, so the day reads as sat
    without counting anything. The response is the arc, carrying
    ``last_sat_on``. No stage progress is read or written.
    """
    arc = await active_arc_for_update(session, user_id)
    if arc is None or arc.id is None:
        raise not_found("return_arc")
    now = datetime.now(UTC)
    minutes = _sit_minutes(request, now)
    sat_on = to_user_date(user_tz, ensure_aware(request.ended_at))
    existing = await session.execute(
        select(col(MettaReturnSit.id)).where(
            col(MettaReturnSit.arc_id) == arc.id,
            col(MettaReturnSit.sat_on) == sat_on,
        ),
    )
    if existing.scalar_one_or_none() is None:
        session.add(
            MettaReturnSit(
                user_id=user_id,
                arc_id=arc.id,
                sat_on=sat_on,
                started_at=request.started_at,
                ended_at=request.ended_at,
                minutes=minutes,
            ),
        )
        await session.commit()
        await session.refresh(arc)
    return await _arc_response(session, arc, now)
