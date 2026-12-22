"""One-shot reconciliation of habits whose program invitation has arrived."""

from __future__ import annotations

from datetime import UTC, date, datetime

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import to_user_date
from domain.frequencies import frequency_for_color
from domain.habit_unlock_log import LockChange, record_lock_changes
from domain.pass_rescaffold import pending_pass_due, settle_pending_pass
from domain.program_calendar import days_until_start
from domain.stage_authority import open_through
from domain.stage_progress import ensure_user_progress, get_user_progress
from models.habit import Habit
from models.habit_unlock_event import UnlockSource
from models.metta_return_habit_release import MettaReturnHabitRelease
from models.stage_progress import StageProgress

#: The open stage of a program that has not begun: below stage 1, so no ring opens.
_NOTHING_OPEN = 0


def _stage_number(colour: str) -> int | None:
    """Return the canonical 1-based stage number for a habit colour."""
    frequency = frequency_for_color(colour)
    return None if frequency is None else int(frequency.value.removeprefix("F"))


def _is_open(habit: Habit, *, local_today: date, open_stage: int) -> bool:
    """Whether the program's invitation has reached ``habit``.

    The two signals are not two independent invitations that either may issue
    (issue #2765). They answer for **different habits**. A habit whose ``stage``
    names one of the ten rings has a rung on the ladder, and the ladder is the
    only authority for when that rung opens: ``open_through`` already unions the
    calendar's offer with the record's entry, so a stage inside it *is* "the
    schedule has arrived here". A habit whose ``stage`` names no ring -- the
    column's own default is the empty string, and a user may write anything into
    it -- has no rung to wait for, and its start date is the only schedule it
    has.

    Reading them as alternatives let the date clause speak for laddered habits
    too, and on an established account every habit's ``start_date`` lies in the
    past, so every ring opened at once and graduated unlock stopped tracking the
    user's level. Requiring the stage gate for laddered habits is the issue's
    suggested default: ``stage <= open_stage and (start_date <= today or stage
    is open)`` reduces to ``stage <= open_stage``, because the right-hand
    disjunction is already implied. Scoping the date clause to habits off the
    ladder is its alternative suggestion, and the two compose rather than
    compete.

    Forward scheduling is untouched: a laddered habit still opens the day its
    ring does, whether the date is ahead of that day or behind it, and an
    unladdered habit still opens on its start date and not before.
    """
    stage = _stage_number(habit.stage)
    if stage is None:
        return habit.start_date <= local_today
    return stage <= open_stage


def _waits_for_pending_pass(habit: Habit, pending_on: date | None) -> bool:
    """Whether ``habit`` was laid for the pass still pending, not the one running.

    An Energy Scaffolding save for a future day dates its program habits from
    that day on. The open stage belongs to the pass still running, so it cannot
    invite them: they stay locked until their own pass begins, and so keep
    moving with it when it is rescheduled (issues #3762, #3767). Once the day
    comes the pass is settled, nothing is pending, and the ladder decides again.
    A habit off the ladder already waits for its own start date.
    """
    return pending_on is not None and habit.start_date >= pending_on


async def _unconsumed_candidates(session: AsyncSession, user_id: int) -> list[Habit]:
    """Read regular habits whose automatic invitation is still unconsumed."""
    result = await session.execute(
        select(Habit)
        .where(
            Habit.user_id == user_id,
            col(Habit.is_carryover).is_(False),
            col(Habit.auto_revealed_at).is_(None),
            # A let-go habit (#3953) never comes back on the schedule.
            col(Habit.archived_at).is_(None),
        )
        .order_by(col(Habit.id))
    )
    return list(result.scalars().all())


def _has_laddered(candidates: list[Habit]) -> bool:
    """Whether any candidate waits on a ring of the program ladder."""
    return any(_stage_number(habit.stage) is not None for habit in candidates)


async def _locked_candidates(
    session: AsyncSession, user_id: int, habit_ids: list[int]
) -> list[Habit]:
    """Re-read only prospective writes under a row lock."""
    if not habit_ids:
        return []
    result = await session.execute(
        select(Habit)
        .where(
            Habit.user_id == user_id,
            col(Habit.id).in_(habit_ids),
            col(Habit.is_carryover).is_(False),
            col(Habit.auto_revealed_at).is_(None),
            # A let-go habit (#3953) never comes back on the schedule.
            col(Habit.archived_at).is_(None),
        )
        .order_by(col(Habit.id))
        .with_for_update()
    )
    return list(result.scalars().all())


async def _live_release_ids(session: AsyncSession, user_id: int, habit_ids: list[int]) -> set[int]:
    """Return candidate ids held by an unrecommitted Metta Return release."""
    result = await session.execute(
        select(MettaReturnHabitRelease.habit_id).where(
            MettaReturnHabitRelease.user_id == user_id,
            col(MettaReturnHabitRelease.recommitted_at).is_(None),
            col(MettaReturnHabitRelease.habit_id).in_(habit_ids),
        )
    )
    return set(result.scalars().all())


def _newly_open(
    candidates: list[Habit],
    released_ids: set[int],
    *,
    local_today: date,
    open_stage: int,
    pending_on: date | None,
) -> list[Habit]:
    """Filter locked candidates to invitations that may be consumed now."""
    return [
        habit
        for habit in candidates
        if habit.id not in released_ids
        and not _waits_for_pending_pass(habit, pending_on)
        and _is_open(habit, local_today=local_today, open_stage=open_stage)
    ]


async def _persist_reveals(
    session: AsyncSession, user_id: int, habits: list[Habit], moment: datetime, user_tz: str
) -> int:
    """Stamp and commit ``habits``; leave an empty read transaction untouched.

    Only a habit that was still locked is a lock-state change, so only those
    are logged (#3724); stamping one already unlocked consumes its invitation
    and nothing more.
    """
    if not habits:
        return 0
    opened = [habit for habit in habits if not habit.revealed]
    for habit in habits:
        habit.revealed = True
        habit.auto_revealed_at = moment
    session.add_all(habits)
    await record_lock_changes(
        session, user_id, opened, LockChange(UnlockSource.AUTO_REVEAL, moment, user_tz)
    )
    await session.commit()
    return len(habits)


def _open_stage(progress: StageProgress | None, moment: datetime, user_tz: str) -> int:
    """The highest ring the program has opened as of ``moment``.

    :func:`open_through` -- except before the program begins (its start is
    still ahead in the person's zone, issue #3725), when no ring is open yet:
    the calendar floors that wait at stage 1, and reading it as "stage 1 is
    open" would unlock the first ring the moment a future start was saved.
    """
    if progress is not None and days_until_start(
        progress, to_user_date(user_tz, moment), tz=user_tz
    ):
        return _NOTHING_OPEN
    return open_through(progress, moment, tz=user_tz)


async def _settled_candidates(
    session: AsyncSession, user_id: int, user_tz: str, moment: datetime
) -> list[Habit]:
    """Read the anchored candidates, opening a pending pass whose day has come first.

    Otherwise a reveal -- and the unlock log entry tagged with the running
    pass -- would be written against the pass that has just ended (issue
    #3725). With no candidate there is nothing to reveal, so nothing is read.
    Settling commits, so the candidates are read again after it, as
    :func:`_anchored_candidates` does after provisioning.
    """
    candidates = await _anchored_candidates(session, user_id)
    if not candidates:
        return candidates
    progress = await get_user_progress(session, user_id)
    if progress is None or not pending_pass_due(progress, to_user_date(user_tz, moment)):
        return candidates
    await settle_pending_pass(session, progress, tz=user_tz, now=moment)
    return await _unconsumed_candidates(session, user_id)


async def _open_candidates(
    session: AsyncSession,
    user_id: int,
    user_tz: str,
    candidates: list[Habit],
    moment: datetime,
) -> list[Habit]:
    """Resolve calendar standing and Return releases for locked candidates."""
    if not candidates:
        return []
    progress = await get_user_progress(session, user_id)
    open_stage = _open_stage(progress, moment, user_tz)
    candidate_ids = [habit.id for habit in candidates if habit.id is not None]
    released_ids = await _live_release_ids(session, user_id, candidate_ids)
    return _newly_open(
        candidates,
        released_ids,
        local_today=to_user_date(user_tz, moment),
        open_stage=open_stage,
        pending_on=None if progress is None else progress.pending_pass_starts_on,
    )


async def _anchored_candidates(session: AsyncSession, user_id: int) -> list[Habit]:
    """Read unconsumed candidates, giving the calendar an anchor if one awaits it.

    The habits are a depth a person may take without the course (NORTH-STAR:18),
    so this read gives the calendar its anchor when nothing else has (#3071).
    Without a progress row ``open_through`` answers stage 1 forever, and for an
    account that never opened the course every ring after Beige stayed shut.
    The row is provisioned only on behalf of a laddered habit whose invitation is
    still pending: a habit off the ladder has no ring to wait for, and an empty
    or fully consumed list has nothing for an anchor to open. It is the same
    provisioner, with the same anchor semantics, the course router uses. The
    ``now`` it stamps is a default, not a verdict: the person may pick or move
    the date with ``PUT /stages/program-calendar`` (#3097), and this pass reads
    whatever anchor that left -- an invitation it already stamped stays stamped.

    Provisioning commits, so the candidates are read again after it rather than
    reused: that keeps the result sound whatever the session factory's
    ``expire_on_commit`` says. The re-read costs one query, once per account.
    """
    candidates = await _unconsumed_candidates(session, user_id)
    if not _has_laddered(candidates) or await get_user_progress(session, user_id) is not None:
        return candidates
    await ensure_user_progress(session, user_id)
    return await _unconsumed_candidates(session, user_id)


async def reconcile_habit_auto_reveals(
    session: AsyncSession,
    user_id: int,
    user_tz: str,
    *,
    now: datetime | None = None,
) -> int:
    """Persist every newly eligible habit reveal for ``user_id`` exactly once.

    Eligibility is checked without a lock first; only the rows that might be
    written are re-read under a lock and revalidated. This keeps the common
    no-op list read free of row locks while concurrent reads still cannot
    consume the same invitation twice. A live Metta Return release is an
    explicit pause and wins over eligibility until the user recommits.
    Already-revealed eligible rows are stamped too: the marker
    records that their automatic invitation has been consumed, allowing a
    future manual re-lock to remain locked. Only Energy Scaffolding laying a
    habit again clears the marker (``offer_again``, issue #4079).

    The first read may provision the calendar anchor (see
    :func:`_anchored_candidates`) or open a pending pass whose day has come
    (:func:`_settled_candidates`), both of which commit: callers must hold no
    uncommitted writes across this call, and ``list_habits`` calls it before
    anything else.
    """
    moment = now or datetime.now(UTC)
    candidates = await _settled_candidates(session, user_id, user_tz, moment)
    prospective = await _open_candidates(session, user_id, user_tz, candidates, moment)
    prospective_ids = [habit.id for habit in prospective if habit.id is not None]
    if not prospective_ids:
        return 0
    locked = await _locked_candidates(session, user_id, prospective_ids)
    opened = await _open_candidates(session, user_id, user_tz, locked, moment)
    return await _persist_reveals(session, user_id, opened, moment, user_tz)
