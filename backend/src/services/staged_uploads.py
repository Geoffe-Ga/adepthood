"""Follow each staged upload to its job's end, then keep the receipt it earned (#4006).

From Creek 0.59 a busy vault answers an upload ``202 staged`` with a job id.
``POST /corpus/import`` answers the device ``staged`` and calls
:func:`record_staged_upload`, inside the transaction it already commits, so a
pending row exists exactly when that answer does. No receipt is written then:
a staged document has not landed, and only its job can say it did.

:func:`settle_staged_uploads`, on the recovery loop, polls the job of each
pending row, a bounded batch a tick. Each tick resumes after the last row the
previous one read, wrapping to the oldest at the end of the table
(:class:`StagedUploadRotation`), so a batch of rows stuck behind a busy or
unreachable vault cannot starve the rows behind it until they are given up:

* **Succeeded** with a document adepthood can name: the receipt a synchronous
  upload would have written, ``accepted`` with the vault's ref. A document sent
  on its own (no upload run) also earns the vault pass its synchronous twin
  drives from the import route, which drove none while it was only staged: one
  pass per account per tick, however many of its documents landed. A run's
  document leaves the pass to the run's single press, as it always does.
* **Failed**: the plain status its synchronous twin answers
  (:data:`~domain.vault_upload_staged.STAGED_UPLOAD_SETTLEMENT_BY_CODE`). A
  ``degraded`` or ``unsupported_source`` keeps its receipt, as it would have
  synchronously; a ``name_conflict`` keeps none, as it never does.
* **Purged**: erased by its owner before it ran. No receipt -- an erasure keeps
  no record naming what was erased -- and the row is gone, so nothing polls or
  resends it again.
* **Gone from the vault** (``404 not_found``) or **still going past**
  :data:`STAGED_UPLOAD_GIVE_UP_AFTER`: unconfirmed, so ``degraded``, the status
  that says "we could not confirm it; sending again is safe".

Anything else -- a vault that does not answer, cannot be resolved, or answers a
body that is not the published one -- leaves the row for the next tick.

Nothing here resends a document: adepthood keeps no document bytes outside the
vault, and Creek orders a resend behind the copy it already holds.

**Content-free.** Ids, statuses and counts only: a filename is never logged.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Final
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import ColumnElement, and_, delete, or_
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.corpus_import import ImportDestination
from domain.creek_vault import (
    CreekVaultClient,
    CreekVaultContractError,
    CreekVaultError,
    VaultErrorCode,
    VaultUploadStatus,
)
from domain.vault_upload_staged import (
    StagedUploadJobReader,
    StagedUploadSettlement,
    VaultUploadJob,
    staged_upload_settlement,
)
from models.staged_upload import StagedUpload
from models.upload_receipt import UNSETTLED_VAULT_STATUSES, UploadReceipt
from services.account_egress_barrier import account_is_live, hold_account
from services.corpus_import import DocumentImportResult, VaultImportResult
from services.creek_vault_pipeline_scope import VaultPipelineTrigger
from services.creek_vault_upload import UploadedDocument, upload_external_id
from services.upload_receipts import batch_digest
from services.vault_bulk_import_run import VaultClientResolver
from services.vault_pass_start import drive_vault_pipeline
from telemetry_safety import exception_type_name

_LOGGER = logging.getLogger(__name__)

#: How long a staged upload's job may stay unfinished before it is settled as
#: unconfirmed. Creek files a staged upload as soon as the pass holding its lock
#: lets go, and its longest pass runs minutes, so a job a day old is lost.
STAGED_UPLOAD_GIVE_UP_AFTER: Final = timedelta(days=1)

#: How many pending rows one tick polls, resuming where the last tick stopped.
STAGED_UPLOAD_SETTLE_BATCH: Final = 50

SETTLED_EVENT: Final[str] = "staged_upload_settled"
UNRESOLVED_EVENT: Final[str] = "staged_upload_set_aside_unresolved"
PIPELINE_REFUSED_EVENT: Final[str] = "staged_upload_pipeline_refused_unordered"


def record_staged_upload(
    session: AsyncSession, document: UploadedDocument, result: DocumentImportResult
) -> StagedUpload | None:
    """Stage the pending row for one ``staged`` import, or nothing for any other answer.

    Adds the row without committing: the caller owns the transaction. A
    ``keep_both`` document is recorded under the sibling name it went under.
    """
    if (
        not isinstance(result, VaultImportResult)
        or result.status is not VaultUploadStatus.STAGED
        or result.job_id is None
    ):
        return None
    filename = result.stored_as or document.filename
    row = StagedUpload(
        user_id=document.owner_user_id,
        filename=filename,
        batch=batch_digest(document.owner_user_id, document.source),
        external_id=upload_external_id(document.owner_user_id, filename, document.source),
        upload_run=document.run_id,
        job_id=str(result.job_id),
    )
    session.add(row)
    return row


@dataclass(frozen=True)
class _Pending:
    """One pending row, read out of the session so a rollback cannot expire it."""

    id: int
    user_id: int
    filename: str
    batch: str | None
    external_id: str
    upload_run: str | None
    job_id: UUID
    created_at: datetime


@dataclass(frozen=True)
class _Settled:
    """How a pending row ended, and the vault's ref when it landed."""

    settlement: StagedUploadSettlement
    vault_ref: str | None = None


_UNCONFIRMED: Final = _Settled(VaultUploadStatus.DEGRADED)


def _aware(instant: datetime) -> datetime:
    """``instant`` as UTC-aware: SQLite hands back the naive UTC it stored."""
    return instant if instant.tzinfo is not None else instant.replace(tzinfo=UTC)


class StagedUploadRotation:
    """Where this worker's last tick stopped reading the pending rows.

    A keyset position, ``(created_at, id)``, in the order the rows are read.
    Held in memory by the worker -- no column records it, so no migration --
    which makes the rotation best-effort per worker: a restart starts again at
    the oldest row, and two workers rotate independently. Neither costs
    correctness: any worker may settle any row, and the pending row's delete is
    the claim that decides which one writes its receipt.
    """

    def __init__(self) -> None:
        """Start at the oldest row."""
        self.after: tuple[datetime, int] | None = None


#: The worker's own rotation, the default for every tick that is not handed one.
_ROTATION: Final = StagedUploadRotation()


def _past(position: tuple[datetime, int]) -> ColumnElement[bool]:
    """Rows after ``position`` in read order."""
    created_at, row_id = position
    return or_(
        col(StagedUpload.created_at) > created_at,
        and_(col(StagedUpload.created_at) == created_at, col(StagedUpload.id) > row_id),
    )


async def _page(
    session: AsyncSession, where: ColumnElement[bool] | None, limit: int
) -> list[StagedUpload]:
    """Up to ``limit`` pending rows in read order, from those ``where`` admits."""
    query = select(StagedUpload).order_by(col(StagedUpload.created_at), col(StagedUpload.id))
    if where is not None:
        query = query.where(where)
    rows: Sequence[StagedUpload] = (await session.execute(query.limit(limit))).scalars().all()
    return list(rows)


def _snapshot(row: StagedUpload) -> _Pending | None:
    """The row read out of the session; ``None`` for one never flushed."""
    if row.id is None:
        return None
    return _Pending(
        id=row.id,
        user_id=row.user_id,
        filename=row.filename,
        batch=row.batch,
        external_id=row.external_id,
        upload_run=row.upload_run,
        job_id=UUID(row.job_id),
        created_at=_aware(row.created_at),
    )


async def _rotated(
    session: AsyncSession, position: tuple[datetime, int] | None
) -> list[StagedUpload]:
    """One batch read after ``position``, wrapping to the oldest rows to fill it."""
    batch = STAGED_UPLOAD_SETTLE_BATCH
    if position is None:
        return await _page(session, None, batch)
    rows = await _page(session, _past(position), batch)
    if len(rows) < batch:
        rows += await _page(session, ~_past(position), batch - len(rows))
    return rows


async def _pending_rows(session: AsyncSession, rotation: StagedUploadRotation) -> list[_Pending]:
    """One batch of pending rows, resuming after where the last tick stopped.

    The rows after the rotation's position come first; when they do not fill a
    batch, the batch wraps to the oldest rows. A table smaller than a batch is
    read whole every tick, as before.
    """
    rows = await _rotated(session, rotation.after)
    if rows and rows[-1].id is not None:
        # The position is kept as the database handed it back, so it compares
        # exactly against the stored column on the next tick.
        rotation.after = (rows[-1].created_at, rows[-1].id)
    # Released before any vault is dialled: no connection is held across a call.
    await session.commit()
    return [pending for pending in map(_snapshot, rows) if pending is not None]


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


@dataclass(frozen=True)
class _Account:
    """One account's vault this tick: the client, and the same client as a job reader."""

    client: CreekVaultClient
    reader: StagedUploadJobReader


async def _reader_for(
    session: AsyncSession, resolve_client: VaultClientResolver, user_id: int
) -> _Account | None:
    """The account's job reader, probed once, or ``None`` after an ids-only line.

    Contained per account, as the upload-run sweep's resolution is. The
    resolver's message is never logged: it can quote the stored connection it
    could not read.
    """
    try:
        client = await _resolve_or_raise(resolve_client, session, user_id)
    except _UnresolvedError as unresolved:
        await session.rollback()
        _LOGGER.warning(UNRESOLVED_EVENT, extra={"user_id": user_id, "error": unresolved.error})
        return None
    # The resolver may have read the stored connection; release it before dialling.
    await session.commit()
    if not isinstance(client, StagedUploadJobReader):
        return None
    await client.handshake()
    return _Account(client, client)


async def _job(
    reader: StagedUploadJobReader, pending: _Pending
) -> VaultUploadJob | _Settled | None:
    """Read the row's job once; a job the vault no longer knows is unconfirmed.

    ``None`` for any other failure: no answer about the document at all.
    """
    try:
        return await reader.upload_job(pending.job_id)
    except CreekVaultContractError as error:
        return _UNCONFIRMED if error.code is VaultErrorCode.NOT_FOUND else None
    except CreekVaultError:
        return None


def _ended(job: VaultUploadJob) -> _Settled | None:
    """How a job ended, carrying the vault's ref when it landed; ``None`` while it runs."""
    settlement = staged_upload_settlement(job)
    if settlement is None:
        return None
    if settlement is VaultUploadStatus.ACCEPTED and job.result is not None:
        return _Settled(settlement, job.result.vault_ref)
    return _Settled(settlement)


async def _polled(reader: StagedUploadJobReader, pending: _Pending) -> _Settled | None:
    """Poll the row's job once: how it ended, or ``None`` while it has not."""
    job = await _job(reader, pending)
    return _ended(job) if isinstance(job, VaultUploadJob) else job


async def _settled(account: _Account | None, pending: _Pending, tick: datetime) -> _Settled | None:
    """How the row ends this tick, or ``None`` to keep it for the next."""
    ended = None if account is None else await _polled(account.reader, pending)
    if ended is None and tick - pending.created_at > STAGED_UPLOAD_GIVE_UP_AFTER:
        return _UNCONFIRMED
    return ended


def _earns_receipt(settlement: StagedUploadSettlement) -> bool:
    """Whether a settlement keeps a receipt: every settled vault status does."""
    return isinstance(settlement, VaultUploadStatus) and settlement not in UNSETTLED_VAULT_STATUSES


async def _claimed(session: AsyncSession, pending: _Pending) -> bool:
    """Delete the pending row; whether this worker's delete is the one that took it.

    The delete is the claim: two workers polling the same row both reach here,
    and only one delete finds the row.
    """
    taken = await session.execute(
        delete(StagedUpload)
        .where(col(StagedUpload.id) == pending.id)
        .returning(col(StagedUpload.id))
        .execution_options(synchronize_session=False)
    )
    return taken.scalar_one_or_none() is not None


async def _close(session: AsyncSession, pending: _Pending, ended: _Settled) -> bool:
    """Replace the pending row with the receipt it earned, or with nothing; whether it did.

    The receipt is added only after this worker's delete took the row, in the
    same transaction, so a row another worker already settled earns no second
    receipt and is not logged settled twice.
    """
    if not await _claimed(session, pending):
        await session.rollback()
        return False
    if _earns_receipt(ended.settlement):
        session.add(
            UploadReceipt(
                user_id=pending.user_id,
                filename=pending.filename,
                batch=pending.batch,
                external_id=pending.external_id,
                vault_ref=ended.vault_ref,
                destination=ImportDestination.VAULT.value,
                vault_status=ended.settlement.value,
                upload_run=pending.upload_run,
            )
        )
    await session.commit()
    _LOGGER.info(
        SETTLED_EVENT,
        extra={
            "user_id": pending.user_id,
            "staged_upload_id": pending.id,
            "settlement": ended.settlement.value,
        },
    )
    return True


def _lands_alone(pending: _Pending, ended: _Settled) -> bool:
    """Whether a settlement is a document sent on its own that the vault kept.

    The import route's own test for driving a pass inline: stored, and not part
    of an upload run.
    """
    return pending.upload_run is None and ended.settlement is VaultUploadStatus.ACCEPTED


async def _drive_pass(session: AsyncSession, account: _Account, user_id: int) -> None:
    """Drive the vault pass a landed document earns, inside the account barrier.

    Best-effort, as the import route's is: the receipts are already committed,
    and :func:`~services.vault_pass_start.drive_vault_pipeline` hands the pass
    to the durable tick and never raises. A gone account is left to its
    erasure; a barrier that cannot order the dial refuses it.
    """
    try:
        async with hold_account(session, user_id):
            if await account_is_live(session, user_id):
                await drive_vault_pipeline(
                    session,
                    account.client,
                    user_id=user_id,
                    trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
                )
    except HTTPException:
        await session.rollback()
        _LOGGER.warning(PIPELINE_REFUSED_EVENT, extra={"user_id": user_id})


@dataclass
class _Tick:
    """One settle tick's state: each account's vault, and the accounts owed a pass."""

    session: AsyncSession
    resolve_client: VaultClientResolver
    now: datetime
    accounts: dict[int, _Account | None] = field(default_factory=dict)
    landed: set[int] = field(default_factory=set)

    async def account(self, user_id: int) -> _Account | None:
        """The account's vault, resolved and probed once a tick."""
        if user_id not in self.accounts:
            self.accounts[user_id] = await _reader_for(self.session, self.resolve_client, user_id)
        return self.accounts[user_id]

    async def settle(self, pending: _Pending) -> None:
        """Settle one row if its job ended, noting an account owed a pass."""
        ended = await _settled(await self.account(pending.user_id), pending, self.now)
        if ended is None or not await _close(self.session, pending, ended):
            return
        if _lands_alone(pending, ended):
            self.landed.add(pending.user_id)

    async def drive_passes(self) -> None:
        """Drive one pass for each account a document landed alone for."""
        for user_id in sorted(self.landed):
            account = self.accounts[user_id]
            if account is not None:
                await _drive_pass(self.session, account, user_id)


async def settle_staged_uploads(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    *,
    now: datetime | None = None,
    rotation: StagedUploadRotation = _ROTATION,
) -> None:
    """Poll one batch of pending staged uploads' jobs and settle those that ended.

    Called on the recovery loop. One reader per account per tick, and at most
    one vault pass per account per tick, driven once the batch is settled.
    ``now`` is the tick's clock, the wall clock unless one is injected;
    ``rotation`` is where the batch resumes, the worker's own unless one is
    injected.
    """
    tick_clock = datetime.now(UTC) if now is None else now
    async with factory() as session:
        tick = _Tick(session, resolve_client, tick_clock)
        for pending in await _pending_rows(session, rotation):
            await tick.settle(pending)
        await tick.drive_passes()
