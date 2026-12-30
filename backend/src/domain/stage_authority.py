"""One rule for two answers: the calendar offers, the record remembers.

Two things in this codebase can answer "what stage is this person in" --
:func:`domain.program_calendar.calendar_stage`, which walks
``STAGE_DURATIONS_DAYS`` from the person's program anchor, and
``StageProgress.current_stage``, which persists a number. Until this module
existed there was no rule saying which of them wins and nothing that moved the
persisted one: the only code that could advance it sat behind a client-driven
``PUT`` no client ever called, so in the shipped app nobody left stage 1.

**The calendar is the authority for what is offered.** ``NORTH-STAR.md`` line 34
states the progression model outright -- one 36-week cadence, eight stages of
three weeks then two of six -- and says that cadence is what "governs when
prompts shift, when a new habit is offered, when the practice steps up, and how
the reading drips". That is a schedule, not an achievement and not a button, and
:data:`domain.constants.STAGE_DURATIONS_DAYS` is that sentence transcribed. Ten
positions, non-uniform: reasoning "36 weeks over 3 weeks each" yields twelve and
is the known wrong turn.

**The record is the authority for what has been entered.** It is not a cache of
the calendar and it is not refreshed on read. Someone who ignores the app for two
months has not *lived* stages 3 and 4 because the calendar passed them, and
saying otherwise would let the history, the wheel and the Return read back a
participation that never happened. So the record moves when the person shows up
inside a window the calendar has already opened -- :func:`record_stage_entry`,
called by the read paths that mean someone is present -- and not otherwise. No
client asks for it and no client may assert it.

**The person owns the anchor; nobody asserts the record.** Until issue #3097 the
server stamped ``program_started_at`` on first need and no client could touch
it. The owner decided on 2026-10-07 that the person picks their start date, so
``PUT /stages/program-calendar`` now takes a calendar date -- within the range
:mod:`domain.program_start` defines -- and :func:`reanchor_program` writes it.
That is the one piece of calendar state a client may assert, and it is the
*input* to the calendar, not either of its answers: the stage offered is still
derived from it, and the stage entered is still derived from the offer. A
request carries a date and nothing else, so there is still no payload that names
a stage. Both program-calendar responses offer that range as
``program_start_window`` (null after begin-again), so a client picker is clamped
to exactly the dates the PUT accepts.

**Nothing gates on the gap, and that is the load-bearing constraint.**
``NORTH-STAR.md`` line 18 -- nothing is gated behind anything else. A record that
lags the calendar must never withhold what the calendar has already opened, so
every access decision runs through :func:`open_through`, the *union* of the two
answers, never the record alone. The union also runs the other way: a row that
advancement left ahead of its window keeps what it was granted, because time may
widen access and may never revoke it.

**Both answers reset together or they diverge for good.** The begin-again loop
(``routers.stages.begin_again``) re-anchors ``program_started_at`` at the same
moment it returns the record to stage 1; move one without the other and the
second lap is over before it starts -- the next read would re-record entry into
stage 10 from the stale anchor. The OUTGOING cycle's anchor is not discarded by
that reset, only displaced: it is retained on
``StageProgress.past_cycle_anchors`` in the same commit (issue #2894), so a
review written during that lap keeps the calendar it was written about. Nothing
above changes -- every access decision here still asks where the user is NOW,
which by construction is the current cycle.

A picked start date is the same kind of deliberate re-anchor, so
:func:`reanchor_program` moves the record to the new anchor's window in the same
write, in either direction: a person who corrects a mistaken early pick is
brought back to their real schedule rather than pinned ahead of it for good.
That is not time revoking access -- the person chose the date -- and it leaves
the lifetime ``highest_stage_reached`` and every habit invitation already
consumed exactly where they were. It is offered within the first cycle only,
because a later cycle's anchor is also its predecessor's recorded end.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from domain.dates import ensure_aware, to_user_date
from domain.program_calendar import calendar_stage, effective_anchor

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from models.stage_progress import StageProgress

__all__ = [
    "FIRST_STAGE",
    "StageStanding",
    "course_mark",
    "open_through",
    "reanchor_program",
    "record_stage_entry",
    "stage_standing",
]

#: Where a person with no progress row at all stands. Not "nowhere": the
#: program's first stage is open to everyone from the first screen.
FIRST_STAGE = 1

#: ``highest_drip_day`` for a mark the record just rose to: nothing held, the live drip paces it.
_NOTHING_HELD = 0


@dataclass(frozen=True)
class StageStanding:
    """The two answers, side by side and still distinguishable.

    ``offered`` is the stage the calendar has opened; ``entered`` is the stage
    the record says the person has actually stepped into. They are kept apart
    rather than collapsed because every consumer wants a different one of them:
    pacing wants the offer, history and the Return want the entry, and access
    wants :func:`open_through`'s union of both.
    """

    offered: int
    entered: int

    @property
    def is_lagging(self) -> bool:
        """Whether the calendar has moved on without the person.

        False when the two agree *and* when the record runs ahead: a row past
        its window is not behind anything.
        """
        return self.entered < self.offered


def stage_standing(
    progress: StageProgress,
    now: datetime | None = None,
    *,
    tz: str | None = None,
) -> StageStanding:
    """Read both answers for ``progress`` as of ``now``.

    The offer is computed in ``tz`` (UTC when None) so the server counts the
    same local midnights the client does and never reports a window shut that
    the user can see is open. The calendar counts from
    :func:`domain.program_calendar.effective_anchor`, so while a pass is pending
    the one still running keeps making the offer (issue #3725).
    """
    moment = now if now is not None else datetime.now(UTC)
    anchor = effective_anchor(progress, to_user_date(tz, ensure_aware(moment)), tz=tz)
    return StageStanding(
        offered=calendar_stage(anchor, moment, tz=tz),
        entered=progress.current_stage,
    )


def open_through(
    progress: StageProgress | None,
    now: datetime | None = None,
    *,
    tz: str | None = None,
) -> int:
    """The highest stage open to this person -- the union of both answers.

    The only expression of "nothing gates on the gap" that access decisions may
    use. A row is open through whichever of the calendar and the record reaches
    further, so a lagging record withholds nothing and an early record loses
    nothing. Someone with no row yet stands at :data:`FIRST_STAGE`.
    """
    if progress is None:
        return FIRST_STAGE
    standing = stage_standing(progress, now, tz=tz)
    return max(standing.offered, standing.entered)


def course_mark(progress: StageProgress) -> int:
    """The highest stage the Course keeps open for this person, whatever the live pass says.

    The further of two marks (issue #3753): ``highest_stage_reached``, the
    highest stage they ever ENTERED, and ``course_held_through``, the highest
    the Course had OPEN when a reset last held it -- further when the calendar
    had moved on while they were away. ``highest_drip_day`` describes this
    stage. Only Course access reads it; what a person has lived -- Return
    eligibility, the contraction invitation -- stays with the entered mark.
    """
    return max(progress.highest_stage_reached, progress.course_held_through)


def _enter(progress: StageProgress, stage_number: int, entered_at: datetime) -> None:
    """Move the record into ``stage_number`` as of ``entered_at``.

    ``completed_stages`` is filled to ``{1..stage_number-1}`` because the row's
    structural invariant is contiguity -- ``domain.stage_progress.completed_stage_gap``
    and the admin repair endpoint both enforce it -- not because the person is
    being credited with having engaged those stages. What they actually did
    inside a stage is measured by ``compute_stage_progress``, which reads
    habits, practice and course rows and knows nothing of this column.

    Entering past :func:`course_mark` clears ``highest_drip_day``, which only
    ever describes that mark's own stage. Entering a stage the Course already
    held open raises the entered mark and keeps the day held.
    """
    if stage_number > course_mark(progress):
        # The mark moves onto a stage the record now stands on, so the live
        # drip paces it and nothing is held there yet (issue #3744).
        progress.highest_drip_day = _NOTHING_HELD
    progress.current_stage = stage_number
    progress.completed_stages = list(range(FIRST_STAGE, stage_number))
    progress.highest_stage_reached = max(progress.highest_stage_reached, stage_number)
    progress.stage_started_at = entered_at


async def record_stage_entry(
    session: AsyncSession,
    progress: StageProgress,
    now: datetime | None = None,
    *,
    tz: str | None = None,
) -> StageProgress:
    """Record entry into the window the caller is standing in, and commit.

    The server-side derivation the app never had: called from the read paths
    that mean a person is present, it advances the record to the calendar's
    current stage without any client asking and without any client able to ask
    for more. The record can therefore never run past the schedule -- there is
    no payload to skip with.

    Idempotent within a window: a second read in the same stage re-records
    nothing, so ``stage_started_at`` keeps the moment the threshold was actually
    crossed. A row already at or beyond the calendar returns untouched, which is
    the ordinary case and costs one comparison and no write.

    When a write is due the row is re-read under ``FOR UPDATE`` and the standing
    recomputed against the locked copy, so a concurrent begin-again cannot have
    its reset overwritten from this caller's stale anchor.

    That commit is the whole session's, not this row's, so callers must not hold
    uncommitted writes across this call -- the same contract
    :func:`domain.stage_progress.ensure_user_progress` states, and for the same
    reason: the locked re-read has to see committed state. Every call site today
    is the first statement of its endpoint, which is what keeps that free.
    """
    if not stage_standing(progress, now, tz=tz).is_lagging:
        return progress
    await session.refresh(progress, with_for_update=True)
    standing = stage_standing(progress, now, tz=tz)
    if not standing.is_lagging:
        return progress
    _enter(progress, standing.offered, now if now is not None else datetime.now(UTC))
    session.add(progress)
    await session.commit()
    await session.refresh(progress)
    return progress


def reanchor_program(
    progress: StageProgress,
    anchor: datetime,
    now: datetime | None = None,
    *,
    tz: str | None = None,
) -> None:
    """Move ``progress`` to the person's chosen ``anchor``, with the record alongside.

    Mutates in place and does not commit: the caller holds the ``FOR UPDATE``
    lock and owns the transaction. The record is set to the window the new
    anchor opens as of ``now`` -- forward when the date moved earlier, back when
    it moved later -- so the two answers agree the moment the write lands.

    A re-pick that lands in the stage the record already holds rewrites only the
    anchor: ``stage_started_at`` is the moment that threshold was crossed, and
    nudging the date within a window crosses none.

    An anchor still ahead (issue #3725) is the exception: the program has not
    begun, so stage 1 is entered AT the anchor. Leaving the old entry moment
    would let the drip's "how long has the person sat on this stage" count days
    before the program began, opening chapters on the very first day.
    """
    moment = now if now is not None else datetime.now(UTC)
    progress.program_started_at = anchor
    if ensure_aware(anchor) > moment:
        _enter(progress, FIRST_STAGE, ensure_aware(anchor))
        return
    offered = calendar_stage(anchor, moment, tz=tz)
    if offered != progress.current_stage:
        _enter(progress, offered, moment)
