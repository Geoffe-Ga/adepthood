"""Finish an upload run the server stops hearing from (#3810).

A document sent as part of an upload run drives no vault pass of its own
(#3773): the run's one ``bulk_import`` pass is started by the client's press of
``POST /corpus/import/complete`` when its queue drains. A tab closed mid-run,
a phone that switched apps, a reload -- the press never comes, and the
documents that landed were never classified or linked.

So every receipt keeps the run its document came in
(``models.upload_receipt``), and :func:`finish_quiet_upload_runs`, on the
recovery loop beside :func:`services.vault_bulk_import_run.resume_bulk_import_runs`,
presses for each run that went quiet: one whose newest receipt is older than
:data:`UPLOAD_RUN_IDLE_WINDOW` and which has no ``vaultbulkimportrun`` row for
``(account, batch_id=upload_run)``. It calls the same
:func:`~services.vault_bulk_import_run.start_or_join` the route does, keyless,
with ``landed`` the run's accepted documents. The client's press stays the fast
path; this is the safety net.

**One pass per run.** The row is unique per ``(account, batch)``, so a late
press for a run the sweep started joins it, and a run already pressed is never
offered to the sweep. A run whose documents were all refused is never started:
there is nothing for a pass to weave in.

**Per account.** Runs are grouped by account as well as by id, and the row
looked for is the account's own, so an id another account minted is a
different run.

**Bounded.** Only receipts from the last :data:`UPLOAD_RUN_SWEEP_HORIZON` are
read, through a partial index over the receipts of runs, so the read on every
tick does not grow with an account's whole history. A run is swept within one
tick of going quiet, so the horizon only bounds how long a sweep that cannot
run (a vault that cannot be resolved, a database outage) keeps trying.

**Content-free.** Ids, counts and instants only: the run id is the client's
opaque UUID and is never logged.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Final

from sqlalchemy import and_, case, distinct, exists, func
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import CreekVaultClient, VaultUploadStatus
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import VaultBulkImportRun
from services.vault_bulk_import_run import BulkImportPress, VaultClientResolver, start_or_join
from telemetry_safety import exception_type_name

logger = logging.getLogger(__name__)

#: How long after a run's newest receipt the server stops waiting for its press.
#: A client still sending lands a document far more often than this, even
#: paced behind a busy vault, so a run this quiet has lost its client.
UPLOAD_RUN_IDLE_WINDOW: Final[timedelta] = timedelta(minutes=10)

#: How far back the sweep reads receipts. Longer than any run lasts at the
#: upload rate limit, so a run's every receipt falls inside it when it is swept.
UPLOAD_RUN_SWEEP_HORIZON: Final[timedelta] = timedelta(days=7)

#: The sweep started the pass of a run whose client went quiet.
STARTED_EVENT: Final[str] = "upload_run_sweep_started_quiet_run"
#: The sweep passed over an account whose vault client could not be resolved.
UNRESOLVED_EVENT: Final[str] = "upload_run_sweep_set_aside_unresolved"


@dataclass(frozen=True, slots=True)
class _QuietRun:
    """One account's upload run that went quiet unpressed, and what it landed."""

    user_id: int
    upload_run: str
    landed: int


async def _quiet_runs(session: AsyncSession, now: datetime) -> list[_QuietRun]:
    """Every run quiet by ``now`` with no bulk run row of its account's, and something landed."""
    run_id = col(UploadReceipt.upload_run)
    pressed = exists().where(
        and_(
            col(VaultBulkImportRun.user_id) == col(UploadReceipt.user_id),
            col(VaultBulkImportRun.batch_id) == run_id,
        )
    )
    # Only accepted documents count, each once however often it was sent;
    # any other status reads NULL here, which COUNT skips.
    accepted = func.count(
        distinct(
            case(
                (
                    col(UploadReceipt.vault_status) == VaultUploadStatus.ACCEPTED.value,
                    col(UploadReceipt.external_id),
                )
            )
        )
    )
    result = await session.execute(
        select(col(UploadReceipt.user_id), run_id, accepted)
        .where(
            run_id.is_not(None),
            col(UploadReceipt.created_at) > now - UPLOAD_RUN_SWEEP_HORIZON,
            ~pressed,
        )
        .group_by(col(UploadReceipt.user_id), run_id)
        .having(
            func.max(col(UploadReceipt.created_at)) <= now - UPLOAD_RUN_IDLE_WINDOW,
            accepted > 0,
        )
        .order_by(col(UploadReceipt.user_id), run_id)
    )
    runs = [
        _QuietRun(user_id=user_id, upload_run=upload_run, landed=landed)
        for user_id, upload_run, landed in result.all()
    ]
    await session.commit()
    return runs


class _UnresolvedError(Exception):
    """An account's vault client could not be resolved; carries the error's type only."""

    def __init__(self, error: str) -> None:
        """Keep the resolver's error class, never its message."""
        super().__init__(f"vault client could not be resolved ({error})")
        self.error = error


async def _resolve_or_raise(
    resolve_client: VaultClientResolver, session: AsyncSession, user_id: int
) -> CreekVaultClient:
    """The account's vault client; any failure is re-raised naming its type alone."""
    try:
        return await resolve_client(session, user_id)
    except Exception as failure:
        raise _UnresolvedError(exception_type_name(failure)) from failure


async def _resolve(
    resolve_client: VaultClientResolver, session: AsyncSession, user_id: int
) -> CreekVaultClient | None:
    """The account's vault client, or ``None`` after one ids-only line when it cannot be had.

    Contained per account, as the recovery loops' own resolution is (#3904).
    The resolver's message is never logged: it can quote the stored connection
    it could not read. The run keeps no row, so the next tick offers it again.
    """
    try:
        return await _resolve_or_raise(resolve_client, session, user_id)
    except _UnresolvedError as unresolved:
        await session.rollback()
        logger.warning(UNRESOLVED_EVENT, extra={"user_id": user_id, "error": unresolved.error})
        return None


async def _press(
    session: AsyncSession, resolve_client: VaultClientResolver, run: _QuietRun
) -> None:
    """Start the quiet run's pass, exactly as the client's press would have."""
    client = await _resolve(resolve_client, session, run.user_id)
    if client is None:
        return
    press = BulkImportPress(user_id=run.user_id, batch_id=run.upload_run, landed=run.landed)
    started = await start_or_join(session, press, client)
    logger.info(
        STARTED_EVENT,
        extra={"user_id": run.user_id, "run_id": started.id, "landed": run.landed},
    )


async def finish_quiet_upload_runs(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    *,
    now: datetime | None = None,
) -> None:
    """Start the one bulk pass every quiet, unpressed upload run is owed.

    Called on the recovery loop. Two workers sweeping one run meet in the
    run's unique row, so one starts it and the other joins it. ``now`` is the
    tick's clock, the wall clock unless one is injected.
    """
    tick = datetime.now(UTC) if now is None else now
    async with factory() as session:
        for run in await _quiet_runs(session, tick):
            await _press(session, resolve_client, run)
