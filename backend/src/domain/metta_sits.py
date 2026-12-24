"""A finished Return sit, read as the practice it is (#4157).

While a Return runs, the Practice tab plays this week's metta in place of the
person's own practice (#3973), so that sit is their practice for the day: it
fills the weekly four, the current stage's practice and the Rhythm wave (owner
decision, 2026-12-24).

The ``MettaReturnSit`` row stays the only record. Nothing is copied into
``PracticeSession``, because that row would have to name one of the person's own
practices and would then tell that practice's Story about sits it never held.
Every reader that counts practice reads both tables instead, which is also why
sits noted before this rule existed count without a backfill.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import ensure_aware
from domain.practice_modes import PracticeMode
from domain.program_calendar import calendar_stage
from models.metta_return_sit import MettaReturnSit
from models.stage_progress import StageProgress


@dataclass(frozen=True, slots=True)
class MettaSit:
    """One metta sit with the fields a practice rollup reads.

    Satisfies :class:`domain.practice_insights.PracticeSit`, so a rollup takes
    a list of these beside its ``PracticeSession`` rows.
    """

    timestamp: datetime
    duration_minutes: float
    mode: str = PracticeMode.MEDITATION_TIMER.value
    insight: str | None = None


async def counted_metta_sits(
    session: AsyncSession, user_id: int, *, since: datetime | None = None
) -> list[MettaSit]:
    """The caller's finished sits, across every arc, running or since left.

    ``since`` bounds the read to sits that ended at or after it. A sit shorter
    than a whole minute is kept on its arc but is not a practice: every weekly
    rule already skips a zero-length sitting.
    """
    query = select(MettaReturnSit.ended_at, MettaReturnSit.minutes).where(
        col(MettaReturnSit.user_id) == user_id, col(MettaReturnSit.minutes) > 0
    )
    if since is not None:
        query = query.where(col(MettaReturnSit.ended_at) >= since)
    result = await session.execute(query)
    return [
        MettaSit(timestamp=ended_at, duration_minutes=float(minutes))
        for ended_at, minutes in result.all()
    ]


def _stage_of(progress: StageProgress, ended_at: datetime) -> int | None:
    """The stage a sit belongs to, or ``None`` when this pass never held it.

    A sit names no stage, so its day does: the current stage from the moment
    that stage began, otherwise the stage whose program weeks the day fell in.
    A sit from before the program's start belongs to an earlier pass.
    """
    if ended_at >= ensure_aware(progress.stage_started_at):
        return progress.current_stage
    if progress.program_started_at is None or ended_at < ensure_aware(progress.program_started_at):
        return None
    return calendar_stage(progress.program_started_at, ended_at)


async def metta_sits_by_stage(session: AsyncSession, user_id: int) -> Counter[int]:
    """How many of the caller's sits each stage of the running pass holds, in one query."""
    result = await session.execute(
        select(StageProgress, MettaReturnSit.ended_at)
        .join(MettaReturnSit, col(MettaReturnSit.user_id) == col(StageProgress.user_id))
        .where(col(StageProgress.user_id) == user_id, col(MettaReturnSit.minutes) > 0)
    )
    stages = (_stage_of(progress, ensure_aware(ended_at)) for progress, ended_at in result.all())
    return Counter(stage for stage in stages if stage is not None)
