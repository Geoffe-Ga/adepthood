"""Content-free durable ownership for a vault pipeline continuation.

A UUID grants one poller/climber the chain, independently of process-local task
maps. Callers supply the existing stale/heartbeat policy explicitly. This leaf
knows only account/run targets, enum state, timestamps and opaque tokens; it
never imports the pipeline orchestrator or accepts provider credentials.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from sqlalchemy import and_, or_, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import col, select

from models.vault_pipeline_run import LIVE_STAGES, VaultPipelineOutcome, VaultPipelineRun

_LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class LeaseTarget:
    """One exact account/run pair a continuation may own."""

    user_id: int
    run_id: int


@dataclass(frozen=True)
class ResumeWindow:
    """Which persisted rows one recovery scan may take, fixed at one instant.

    A claim heartbeated before ``stale_before`` belongs to a chain that is no
    longer beating. A row nobody claimed is a chain whose task already let go --
    or a foreground request still driving it, which never takes a claim. So an
    unclaimed row is taken only once it was started before ``unowned_before``:
    a process scanning on a timer must not adopt a pass a live request in
    another worker is in the middle of.
    """

    now: datetime
    stale_before: datetime
    unowned_before: datetime

    @classmethod
    def at(cls, now: datetime, stale_after: timedelta, unowned_grace: timedelta) -> ResumeWindow:
        """The window a scan at ``now`` reads under the given horizons."""
        return cls(now=now, stale_before=now - stale_after, unowned_before=now - unowned_grace)


class ContinuationOwnershipLostError(Exception):
    """Another recovery worker owns this continuation's durable chain."""


@dataclass(frozen=True)
class ContinuationLease:
    """Content-free ownership of the current row in one background chain."""

    user_id: int
    run_id: int
    claim_id: str


_CONTINUATION_LEASE: ContextVar[ContinuationLease | None] = ContextVar(
    "creek_vault_pipeline_continuation_lease", default=None
)


def ensure_owned_run(run: VaultPipelineRun) -> None:
    """A copied ORM row cannot grant or restore background ownership."""
    owned = _CONTINUATION_LEASE.get()
    if owned is not None and (
        run.user_id != owned.user_id or run.resume_claim_id != owned.claim_id
    ):
        raise ContinuationOwnershipLostError


async def refresh_owned_run(session: AsyncSession, run: VaultPipelineRun) -> None:
    """Inspect fresh persisted ownership before changing retry metadata."""
    await session.refresh(run)
    ensure_owned_run(run)


def track_owned_run(run: VaultPipelineRun) -> None:
    """Move the already-owned chain's anchor to a newly recorded rung."""
    owned = _CONTINUATION_LEASE.get()
    if owned is not None and run.id is not None:
        _CONTINUATION_LEASE.set(replace(owned, run_id=run.id))


async def verify_continuation_lease(session: AsyncSession) -> bool:
    """Release the ownership read before a dial, or stand down on a lost lease."""
    owned = _CONTINUATION_LEASE.get()
    if owned is None:
        return True
    found = await session.scalar(
        select(col(VaultPipelineRun.id)).where(
            col(VaultPipelineRun.id) == owned.run_id,
            col(VaultPipelineRun.user_id) == owned.user_id,
            col(VaultPipelineRun.resume_claim_id) == owned.claim_id,
        )
    )
    await session.commit()
    if found is None:
        raise ContinuationOwnershipLostError
    return True


async def release_resume_claim(
    factory: async_sessionmaker[AsyncSession],
    claim_id: str,
) -> None:
    """Best-effort release of every row in one owned recovery chain."""
    try:
        async with factory() as session:
            await session.execute(
                update(VaultPipelineRun)
                .where(col(VaultPipelineRun.resume_claim_id) == claim_id)
                .values(resume_claim_id=None, resume_claimed_at=None)
            )
            await session.commit()
    except (OSError, SQLAlchemyError):
        # Left in place, the claim stops being heartbeated and goes stale, so
        # the recovery loop still takes the pass back after the bounded horizon.
        _LOGGER.warning("creek vault pipeline could not release its startup claim")


async def heartbeat_resume_claim(
    factory: async_sessionmaker[AsyncSession],
    claim_id: str,
    interval: float,
) -> None:
    """Keep every row in a live recovery chain newer than the stale horizon."""
    while True:
        await asyncio.sleep(interval)
        try:
            async with factory() as session:
                await session.execute(
                    update(VaultPipelineRun)
                    .where(col(VaultPipelineRun.resume_claim_id) == claim_id)
                    .values(resume_claimed_at=datetime.now(UTC))
                )
                await session.commit()
        except SQLAlchemyError:
            _LOGGER.warning("creek vault pipeline could not renew its startup claim")


def _lease_available(stale_before: datetime) -> ColumnElement[bool]:
    """The bounded lease policy a normal handoff claims one exact row under."""
    return or_(
        col(VaultPipelineRun.resume_claimed_at).is_(None),
        col(VaultPipelineRun.resume_claimed_at) <= stale_before,
    )


def _later_unfinished_anchor(user_id: int, run_id: int) -> ColumnElement[bool]:
    """A delayed terminal snapshot must not bypass a later active owner or attempt."""
    return (
        select(col(VaultPipelineRun.id))
        .where(
            col(VaultPipelineRun.user_id) == user_id,
            col(VaultPipelineRun.id) > run_id,
            col(VaultPipelineRun.outcome).in_(
                (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
            ),
            or_(
                col(VaultPipelineRun.outcome) == VaultPipelineOutcome.ATTEMPTED.value,
                col(VaultPipelineRun.resume_claim_id).is_not(None),
            ),
        )
        .correlate(None)
        .exists()
    )


def _continuation_claim_available(
    user_id: int, run_id: int, claim_id: str, stale_before: datetime
) -> ColumnElement[bool]:
    """Only active rows can be reclaimed; terminal history grants no stale token."""
    return or_(
        col(VaultPipelineRun.resume_claim_id) == claim_id,
        and_(
            col(VaultPipelineRun.outcome).in_(
                (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
            ),
            _lease_available(stale_before),
        ),
        and_(
            col(VaultPipelineRun.resume_claim_id).is_(None),
            ~_later_unfinished_anchor(user_id, run_id),
        ),
    )


async def claim_continuation_run(
    session: AsyncSession, target: LeaseTarget, claim_id: str, stale_after: timedelta
) -> bool:
    """CAS one exact owned-account row, including a terminal pending continuation."""
    now = datetime.now(UTC)
    result = await session.execute(
        update(VaultPipelineRun)
        .where(
            col(VaultPipelineRun.id) == target.run_id,
            col(VaultPipelineRun.user_id) == target.user_id,
            _continuation_claim_available(
                target.user_id, target.run_id, claim_id, now - stale_after
            ),
        )
        .values(resume_claim_id=claim_id, resume_claimed_at=now)
        .returning(col(VaultPipelineRun.id))
    )
    claimed = result.scalar_one_or_none() is not None
    await session.commit()
    return claimed


async def continuation_lease_present(
    session: AsyncSession, target: LeaseTarget, claim_id: str | None
) -> bool:
    """Validate a token already granted by a startup or handoff CAS."""
    if claim_id is None:
        return False
    run_id = await session.scalar(
        select(col(VaultPipelineRun.id)).where(
            col(VaultPipelineRun.id) == target.run_id,
            col(VaultPipelineRun.user_id) == target.user_id,
            col(VaultPipelineRun.resume_claim_id) == claim_id,
        )
    )
    await session.commit()
    return run_id is not None


async def claim_one_resumable_run(
    session: AsyncSession, window: ResumeWindow
) -> VaultPipelineRun | None:
    """Atomically lease the oldest abandoned persisted run the window admits."""
    claim_id = str(uuid4())
    candidate = (
        select(col(VaultPipelineRun.id))
        .where(*_resumable_run_conditions(window))
        .order_by(col(VaultPipelineRun.id))
        .limit(1)
        .scalar_subquery()
    )
    result = await session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == candidate)
        .where(*_resumable_run_conditions(window))
        .values(resume_claim_id=claim_id, resume_claimed_at=window.now)
        .returning(VaultPipelineRun)
    )
    run = result.scalars().one_or_none()
    await session.commit()
    return run


def _abandoned(window: ResumeWindow) -> ColumnElement[bool]:
    """A claim that stopped beating, or no claim on a row older than a request could be."""
    return or_(
        and_(
            col(VaultPipelineRun.resume_claimed_at).is_(None),
            col(VaultPipelineRun.ran_at) <= window.unowned_before,
        ),
        col(VaultPipelineRun.resume_claimed_at) <= window.stale_before,
    )


def _resumable_run_conditions(window: ResumeWindow) -> tuple[ColumnElement[bool], ...]:
    """Return the eligibility predicate shared by the candidate read and CAS."""
    return (
        col(VaultPipelineRun.outcome).in_(
            (
                VaultPipelineOutcome.QUEUED.value,
                VaultPipelineOutcome.ATTEMPTED.value,
            )
        ),
        col(VaultPipelineRun.trigger).is_not(None),
        # A rung the ladder no longer has (``temporal``, #3817) is never
        # resumed: there is no stage to send it as.
        col(VaultPipelineRun.stage).in_(LIVE_STAGES),
        _abandoned(window),
    )


async def resumable_run_exists(session: AsyncSession, window: ResumeWindow) -> bool:
    """Distinguish an empty queue from losing one compare-and-swap race."""
    result = await session.execute(
        select(col(VaultPipelineRun.id)).where(*_resumable_run_conditions(window)).limit(1)
    )
    exists = result.scalar_one_or_none() is not None
    await session.commit()
    return exists


async def hand_orphans_to_tick(session: AsyncSession, window: ResumeWindow) -> int:
    """Make every abandoned active row due now, for the vault pass tick to advance (#3879).

    One statement, idempotent across workers: two scans racing each write the
    same instant. A row the tick has already been handed carries its own
    ``next_check_at`` -- a cooldown it is waiting out, say -- and is left alone,
    so the recovery loop never shortens a wait the tick chose. A row whose last
    admission was never answered is marked so, exactly as a resumed run used to
    begin its reconciliation: the vault may have landed it. The stale claim of
    a dead owner, if there is one, is left for the tick's lease to take over.
    """
    result = await session.execute(
        update(VaultPipelineRun)
        .where(*_resumable_run_conditions(window))
        .where(col(VaultPipelineRun.next_check_at).is_(None))
        .values(
            next_check_at=window.now,
            admission_unanswered=or_(
                col(VaultPipelineRun.admission_unanswered),
                and_(
                    col(VaultPipelineRun.outcome) == VaultPipelineOutcome.ATTEMPTED.value,
                    col(VaultPipelineRun.job_id).is_(None),
                ),
            ),
        )
        .returning(col(VaultPipelineRun.id))
    )
    handed = len(result.scalars().all())
    await session.commit()
    return handed


@dataclass(frozen=True)
class DueWindow:
    """Which rows one vault pass tick may claim, fixed at one instant (#3879).

    A row is due when its ``next_check_at`` has come. It is free when nobody
    holds it or its holder stopped beating before ``stale_before``: a live
    in-process continuation heartbeats its claim, so the tick never touches a
    row such an owner is driving.
    """

    now: datetime
    stale_before: datetime

    @classmethod
    def at(cls, now: datetime, stale_after: timedelta) -> DueWindow:
        """The window a tick at ``now`` reads under the given stale horizon."""
        return cls(now=now, stale_before=now - stale_after)


def _due_run_conditions(window: DueWindow) -> tuple[ColumnElement[bool], ...]:
    """The predicate shared by the tick's candidate read and its compare-and-set."""
    return (
        col(VaultPipelineRun.outcome).in_(
            (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
        ),
        col(VaultPipelineRun.trigger).is_not(None),
        col(VaultPipelineRun.stage).in_(LIVE_STAGES),
        col(VaultPipelineRun.next_check_at).is_not(None),
        col(VaultPipelineRun.next_check_at) <= window.now,
        _lease_available(window.stale_before),
    )


async def claim_one_due_run(
    session: AsyncSession, window: DueWindow, hold_until: datetime
) -> VaultPipelineRun | None:
    """Lease the longest-due free row, pushing its check to ``hold_until`` in the same CAS.

    The push is the claim's own safety net: a step that dies or errs without
    choosing the row's next check leaves it due again at ``hold_until`` rather
    than at once, and the same tick cannot pick it up twice. Each claim is a
    fresh token, so the step releases exactly the rows it took.
    """
    candidate = (
        select(col(VaultPipelineRun.id))
        .where(*_due_run_conditions(window))
        .order_by(col(VaultPipelineRun.next_check_at), col(VaultPipelineRun.id))
        .limit(1)
        .scalar_subquery()
    )
    result = await session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.id) == candidate)
        .where(*_due_run_conditions(window))
        .values(
            resume_claim_id=str(uuid4()),
            resume_claimed_at=window.now,
            next_check_at=hold_until,
        )
        .returning(VaultPipelineRun)
    )
    run = result.scalars().one_or_none()
    await session.commit()
    return run


async def due_run_exists(session: AsyncSession, window: DueWindow) -> bool:
    """Distinguish nothing due from losing one compare-and-set to a peer."""
    result = await session.execute(
        select(col(VaultPipelineRun.id)).where(*_due_run_conditions(window)).limit(1)
    )
    exists = result.scalar_one_or_none() is not None
    await session.commit()
    return exists


def current_continuation_lease() -> ContinuationLease | None:
    """Return only the token already granted to the current background chain."""
    return _CONTINUATION_LEASE.get()


def move_owned_anchor(run_id: int) -> None:
    """Advance the same owned token to an adopted successor."""
    owned = _CONTINUATION_LEASE.get()
    if owned is not None:
        _CONTINUATION_LEASE.set(replace(owned, run_id=run_id))


@contextmanager
def owning_continuation(lease: ContinuationLease) -> Iterator[None]:
    """Install an already-granted token only for this background chain's lifetime."""
    token = _CONTINUATION_LEASE.set(lease)
    try:
        yield
    finally:
        _CONTINUATION_LEASE.reset(token)
