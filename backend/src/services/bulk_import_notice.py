"""The notice a finished upload run leaves for its writer (#3878).

A large upload takes the Corpus until tomorrow to work through, and the app
tells the writer they can close it. So the server says when the work is done:
:func:`services.vault_bulk_import_run._finish` sets ``notice_at`` in the same
lease-guarded write that ends the run, so each run leaves exactly one notice,
whichever worker or recovery pass ends it. This module reads those notices for
the Prompts screen and records the writer setting them aside.

Every read and write is scoped by the caller's account alone, and nothing is
named by id: the writer sets aside what they were shown, up to an instant, so
there is no handle by which one account could reach another's notice. A notice carries the batch,
how it ended, the count the client reported and two instants: nothing a
document said.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import ensure_aware
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun

#: The most notices one read returns, newest first: a writer with more waiting
#: than this has set none aside in a long while, and the oldest can wait.
MAX_NOTICES: Final[int] = 20


class BulkImportNoticeOutcome(enum.StrEnum):
    """How a run's notice reads: the whole pass done, or stopped short of it."""

    #: Every stage of the run's pass completed.
    DONE = "done"
    #: The pass ended with a stage unfinished, or the run stopped or failed.
    STOPPED = "stopped"


@dataclass(frozen=True, slots=True)
class BulkImportNotice:
    """One waiting notice: the batch, how it ended, its count and two instants."""

    batch_id: str
    outcome: BulkImportNoticeOutcome
    landed: int
    sent_at: datetime
    finished_at: datetime


def _outcome(run: VaultBulkImportRun) -> BulkImportNoticeOutcome:
    """Done only for a completed run whose pass settled; stopped for anything else."""
    settled = run.state == BulkImportRunState.COMPLETED.value and run.pass_settled is True
    return BulkImportNoticeOutcome.DONE if settled else BulkImportNoticeOutcome.STOPPED


def _notice(run: VaultBulkImportRun) -> BulkImportNotice:
    """Project a run that left a notice onto it."""
    # The write that ends a run sets both instants, so ``finished_at`` is always
    # there; the fallbacks only keep the projection total for the type checker.
    finished = run.finished_at or run.notice_at or run.started_at
    return BulkImportNotice(
        batch_id=run.batch_id,
        outcome=_outcome(run),
        landed=run.landed,
        sent_at=ensure_aware(run.started_at),
        finished_at=ensure_aware(finished),
    )


async def waiting_notices(session: AsyncSession, user_id: int) -> list[BulkImportNotice]:
    """The caller's notices not yet set aside, newest first."""
    result = await session.execute(
        select(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.user_id) == user_id,
            col(VaultBulkImportRun.notice_at).is_not(None),
            col(VaultBulkImportRun.notice_dismissed_at).is_(None),
        )
        .order_by(col(VaultBulkImportRun.notice_at).desc(), col(VaultBulkImportRun.id).desc())
        .limit(MAX_NOTICES)
    )
    return [_notice(run) for run in result.scalars().all()]


async def dismiss_notices(session: AsyncSession, user_id: int, through: datetime) -> None:
    """Set aside the caller's waiting notices left at or before ``through``.

    ``through`` is the newest ``finished_at`` the writer was shown, so a notice
    that arrived after the screen read its list is never set aside unseen. A
    notice already set aside keeps its first instant. Scoped to the caller's
    account alone: there is no id to name another account's notice by.
    """
    await session.execute(
        update(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.user_id) == user_id,
            col(VaultBulkImportRun.notice_at).is_not(None),
            col(VaultBulkImportRun.notice_at) <= through,
            col(VaultBulkImportRun.notice_dismissed_at).is_(None),
        )
        .values(notice_dismissed_at=datetime.now(UTC))
        .execution_options(synchronize_session=False)
    )
