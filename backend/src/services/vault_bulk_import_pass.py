"""Whether a bulk upload's vault pass has ended, and whether it settled, read durably (#3867).

The bulk-import driver once waited on a process's in-memory map of the pass's
continuation. When the pass belonged to another worker, was resumed by
recovery, or was joined to a classification already going, that map was
empty: the wait returned at once, the sort started into a busy vault, and the
run read ``completed`` -- which the app said as "settled" while the dashboard
showed a stage that had not finished. No process holds a pass in memory any
more (#3994).

So both questions are answered from ``vaultpipelinerun``, which every worker
reads alike:

**Has the pass ended?** Nothing for the account is queued or awaiting its
answer (:func:`~services.creek_vault_pipeline_join.pipeline_pass_in_flight`),
and no step still holds a live claim. A step that lands a rung queues the
next one before it releases its claim, so a pass between rungs is always a
row in flight. A claim that stopped beating is a worker that died; the tick
takes back what it left in flight.

**Did it settle?** The pass's own rows are the ``bulk_import`` rows above its
*floor*: the newest row the account had when the pass was handed on, or, when
a rung was already going then, the row just below the oldest such rung, since
the pass folds into that rung and takes it over. The pass settled only when
the newest of its rows for every stage of the ladder completed -- every stage
but a gated one its vault never ran: a vault that does not offer the voice pass
records no voice row (#3816), and that is not a rung left undone. A rung that
was deferred, incomplete, failed or ambiguous, or never recorded, is a pass
that did not settle; the vault dashboard is where that is shown and acted on.

**How long is it waited for?** At most :data:`MAX_PASS_WAIT` from when the
pass was handed on (#3914). A stage that never resolves would otherwise hold
the run, and every run queued behind it on the account, for ever. Past the
bound the wait gives up and names the stages still open.

Reads only, ids and outcomes only, and each committed before it returns so no
pooled connection outlives the answer.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Final

from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.vault_pipeline_run import LIVE_STAGES, VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline import VAULT_PIPELINE_UNOWNED_GRACE, pipeline_pass_in_flight
from services.creek_vault_pipeline_scope import (
    CAPABILITY_GATED_RUNGS,
    LADDER,
    VaultPipelineTrigger,
)

#: How long the driver waits between reads of a pass it does not hold, in
#: seconds. A pass is minutes on a cold vault, and the driver's own heartbeat
#: is refreshed on every read, well inside its stale horizon.
PASS_POLL_SECONDS: Final[float] = 15.0

#: The longest a run waits for its pass to end, counted from its hand-on (#3914).
#: Thirty hours: a pass over a whole upload is four rungs, each of which the
#: tick follows for up to six hours before recording it ``ambiguous``, and a
#: linker may first wait out a pass the vault reports going for as long again.
#: A pass still going past that has lost track of itself, and holding the
#: account's queue for it helps nobody. Stated on its own rather than derived
#: from any of those ceilings, so tuning how long a job is read for does not
#: silently move how long a run waits.
MAX_PASS_WAIT: Final[timedelta] = timedelta(hours=30)

#: The outcomes that mean a rung is still to be answered.
_IN_FLIGHT: Final[tuple[str, ...]] = (
    VaultPipelineOutcome.QUEUED.value,
    VaultPipelineOutcome.ATTEMPTED.value,
)

#: How the driver pauses between reads; replaced in tests, which never sleep.
_pause: Callable[[float], Awaitable[None]] = asyncio.sleep

#: The wait's clock; replaced in tests, which move it by hand.
_clock: Callable[[], datetime] = partial(datetime.now, UTC)


def read_clock() -> datetime:
    """The time on the wait's clock."""
    return _clock()


async def pass_floor(session: AsyncSession, user_id: int) -> int:
    """The id at and below which no row belongs to a pass handed on now; ``0`` for none.

    Read just before the pass is handed on. A rung already going is one the
    pass may fold into, so the floor sits just below the oldest such rung.
    """
    oldest_going = await session.scalar(
        select(func.min(col(VaultPipelineRun.id))).where(
            col(VaultPipelineRun.user_id) == user_id,
            col(VaultPipelineRun.stage).in_(LIVE_STAGES),
            col(VaultPipelineRun.outcome).in_(_IN_FLIGHT),
        )
    )
    newest = await session.scalar(
        select(func.max(col(VaultPipelineRun.id))).where(col(VaultPipelineRun.user_id) == user_id)
    )
    await session.commit()
    if oldest_going is not None:
        return int(oldest_going) - 1
    return 0 if newest is None else int(newest)


async def _claim_still_beating(session: AsyncSession, user_id: int, now: datetime) -> bool:
    """Whether a chain still holds any of this account's rows under a live claim."""
    found = await session.scalar(
        select(col(VaultPipelineRun.id))
        .where(
            col(VaultPipelineRun.user_id) == user_id,
            col(VaultPipelineRun.resume_claim_id).is_not(None),
            col(VaultPipelineRun.resume_claimed_at) > now - VAULT_PIPELINE_UNOWNED_GRACE,
        )
        .limit(1)
    )
    await session.commit()
    return found is not None


async def pass_has_ended(session: AsyncSession, user_id: int, *, now: datetime) -> bool:
    """Whether nothing of this account's ladder is going, on any worker, as of ``now``."""
    if await pipeline_pass_in_flight(session, user_id):
        return False
    return not await _claim_still_beating(session, user_id, now)


async def pass_settled(session: AsyncSession, user_id: int, floor: int) -> bool:
    """Whether the newest row of every stage of the pass above ``floor`` completed."""
    newest_per_stage = (
        select(func.max(col(VaultPipelineRun.id)))
        .where(
            col(VaultPipelineRun.user_id) == user_id,
            col(VaultPipelineRun.id) > floor,
            col(VaultPipelineRun.trigger) == VaultPipelineTrigger.BULK_IMPORT.value,
        )
        .group_by(col(VaultPipelineRun.stage))
    )
    result = await session.execute(
        select(VaultPipelineRun).where(col(VaultPipelineRun.id).in_(newest_per_stage))
    )
    outcomes = {run.stage: run.outcome for run in result.scalars().all()}
    await session.commit()
    return all(
        outcomes.get(stage.value) == VaultPipelineOutcome.COMPLETED.value
        for stage in LADDER
        if stage not in CAPABILITY_GATED_RUNGS or stage.value in outcomes
    )


async def open_stages(session: AsyncSession, user_id: int, *, now: datetime) -> list[str]:
    """The ladder stages of this account still queued, awaiting an answer, or claimed."""
    result = await session.execute(
        select(col(VaultPipelineRun.stage))
        .where(
            col(VaultPipelineRun.user_id) == user_id,
            col(VaultPipelineRun.stage).in_(LIVE_STAGES),
            col(VaultPipelineRun.outcome).in_(_IN_FLIGHT)
            | (
                col(VaultPipelineRun.resume_claim_id).is_not(None)
                & (col(VaultPipelineRun.resume_claimed_at) > now - VAULT_PIPELINE_UNOWNED_GRACE)
            ),
        )
        .distinct()
        .order_by(col(VaultPipelineRun.stage))
    )
    stages = list(result.scalars().all())
    await session.commit()
    return stages


async def wait_for_pass_end(
    session: AsyncSession,
    user_id: int,
    *,
    still_held: Callable[[], Awaitable[None]],
    deadline: datetime,
) -> bool:
    """Whether this account's pass ended by ``deadline``, proving the run still held between reads.

    ``still_held`` refreshes the driver's own lease and raises once it is lost,
    which ends the wait with it: another driver has the run. ``False`` once the
    clock reaches ``deadline`` with the pass still going.
    """
    while not await pass_has_ended(session, user_id, now=read_clock()):
        if read_clock() >= deadline:
            return False
        await still_held()
        await _pause(PASS_POLL_SECONDS)
    return True
