"""Whether an account's Seed run is still sending documents to its vault (#3855).

On 2026-11-29 an owner pressed "Try to fix now" and a whole-corpus LLM
classification started on a 1 GB, shared-CPU managed vault. Five minutes later
a 122-document Seed run started beside it, and the two together starved the
vault of CPU and then ran it out of memory. A whole-corpus pass and a Seed run
should not fight over one small vault, so the press waits until the run has
settled (:mod:`services.vault_pipeline_run_now`).

**Read from what a run already leaves behind.** Every settled document of a run
writes an upload receipt (:mod:`services.upload_receipts`), and a run that
drains presses ``POST /corpus/import/complete``, which records a bulk import
run. So a run is *sending* while its newest receipt is recent and no bulk run
has started since. That reading needs no new table and no migration, and it
holds across uvicorn workers and machines, because it is the database's answer
rather than one process's memory.

**The quiet window is long on purpose.** The two waits a run takes (a busy
vault, and an unresponsive one that the run backs off from for minutes at a
time) write no receipt. So a run that is backing off from a struggling vault
can go quiet for a while and still be going. Mistaking such a run for a
finished one is what the window has to prevent, because that would admit the
pass into the very vault the run is easing off. The cost of a long window is
small: a press up to a quarter of an hour after a run that never drained (a
closed tab) is answered "once your documents have settled" rather than
started.

Content-free: the query reads two timestamps for the caller's own account and
names no document.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Final

from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.dates import ensure_aware
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import VaultBulkImportRun

#: How long after its newest receipt a run that has not drained still counts as
#: sending. Longer than the run's longest back-off from an unresponsive vault,
#: during which it writes nothing.
SEED_RUN_QUIET_WINDOW: Final = timedelta(minutes=15)


async def _newest_receipt_at(session: AsyncSession, user_id: int) -> datetime | None:
    """When this account's newest upload receipt was written, or ``None``."""
    result = await session.execute(
        select(func.max(col(UploadReceipt.created_at))).where(col(UploadReceipt.user_id) == user_id)
    )
    newest = result.scalar_one_or_none()
    return None if newest is None else ensure_aware(newest)


async def _newest_drain_at(session: AsyncSession, user_id: int) -> datetime | None:
    """When this account's newest bulk import run (a drained run's press) started."""
    result = await session.execute(
        select(func.max(col(VaultBulkImportRun.started_at))).where(
            col(VaultBulkImportRun.user_id) == user_id
        )
    )
    newest = result.scalar_one_or_none()
    return None if newest is None else ensure_aware(newest)


async def seed_run_sending(
    session: AsyncSession, user_id: int, *, now: datetime | None = None
) -> bool:
    """Whether ``user_id``'s Seed run is still sending, as its own rows say.

    True while the account's newest upload receipt is within
    :data:`SEED_RUN_QUIET_WINDOW` and no bulk import run has started since it.
    That bulk run is the drained run's own press. Committed before it returns,
    so no pooled connection outlives the answer.
    """
    receipt_at = await _newest_receipt_at(session, user_id)
    drained_at = await _newest_drain_at(session, user_id)
    await session.commit()
    if receipt_at is None:
        return False
    if receipt_at < (now or datetime.now(UTC)) - SEED_RUN_QUIET_WINDOW:
        return False
    return drained_at is None or drained_at < receipt_at
