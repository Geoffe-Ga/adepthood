"""Copy each vault's access log into the app's append-only table, chain-checked (#3886).

The vault keeps a content-free, hash-chained record of every call that reached
it (Creek contract 0.53). Read live, it disappears when the vault sleeps, is
wiped or is deleted, and a shell on the vault can rewrite it. So the recovery
loop copies it: it asks the vault for the rows after the last one stored here
(``GET /v1/access-log?after=<seq>``) and keeps a batch only if it **extends the
stored chain** -- the next ``seq``, and a ``prev`` naming the stored head's
hash, row after row (:func:`domain.vault_access_log.chain_extends`).

**Only when something reached the vault (#4151).** A tick asks only the vaults
owed a copy, so one nobody is using is left to stop, and stays stopped. What
owes a copy, and what a call this app never hears of means for how fresh the
copy is, are :mod:`services.vault_access_due`'s to say. No row is lost by
waiting: the vault keeps its log on its own disk while it is stopped, and the
next copy starts after the last row stored here.

**A break stores nothing.** A batch that does not extend the stored chain --
history the app already copied was rewritten, a row was removed, or the log
was truncated under its head -- is not kept, not even the part that would
fit. A content-free :class:`~models.vault_access_row.VaultAccessChainBreak` row
records which stored head it failed to continue, once per head, and the
``vault_access_chain_broken`` event says so with the account id and nothing
else. The owner's list shows it (:mod:`services.vault_access_view`).

**Per vault.** Rows are keyed by the vault's destination fingerprint, so a
writer who reconnects to a different vault starts a fresh chain rather than
reading as a break.

**Pool discipline.** The stored head is read and the session committed before
the vault is dialled, so no pooled connection is held across a vault round
trip (``tests/architecture/test_connection_not_held_across_dial.py``).
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from typing import Final

from sqlalchemy import ColumnElement
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select, update

from dependencies.creek_vault import resolved_vault_destination
from domain.creek_vault import (
    CreekVaultError,
    CreekVaultPipelineClient,
    CreekVaultUnavailableError,
)
from domain.vault_access_log import (
    ACCESS_LOG_MAX_LIMIT,
    CreekVaultAccessLogClient,
    VaultAccessHead,
    VaultAccessPage,
    VaultAccessRow,
    chain_extends,
    row_hash,
)
from models.vault_access_row import VaultAccessChainBreak
from models.vault_access_row import VaultAccessRow as StoredAccessRow
from services.corpus_import import reaches_a_vault
from services.journal_encryption import JournalEncryptionError
from services.vault_access_due import (
    VAULT_CONTACTS,
    Claim,
    VaultContacts,
    carry_on,
    claim,
    due_accounts,
    record_contacts,
    retry_later,
    settle,
)

logger = logging.getLogger(__name__)

#: The content-free event a batch that does not extend the stored chain logs.
CHAIN_BROKEN_EVENT: Final = "vault_access_chain_broken"

#: The event a tick logs when it could not read an account's durable state.
_FAULT_EVENT: Final = "vault_access_ingest_fault"

#: The error a tick logs when a copy failed in a way nothing here expects: a bug to
#: fix, not a vault to wait for.
_UNEXPECTED_EVENT: Final = "vault_access_ingest_unexpected_error"

#: What stops one copy without being a bug: the database or the network failed, or
#: the stored vault credential was written under an encryption key no longer held.
_KNOWN_FAULTS: Final = (SQLAlchemyError, OSError, JournalEncryptionError)

#: Pages one account may copy in one pass, so a long log is caught up over ticks.
INGEST_PAGES_PER_PASS: Final = 4

#: The most accounts one recovery tick copies for, longest owed first.
INGEST_ACCOUNTS_PER_TICK: Final = 25


class IngestOutcome(StrEnum):
    """How one account's pass ended.

    ``UNOFFERED`` is an answer: there is no vault, or it will not serve its
    log, and asking again would hear the same. ``UNANSWERED`` is none: the vault
    could not be reached just now, or this app failed on the way to it, so the
    copy is still owed.
    """

    COPIED = "copied"
    BROKEN = "broken"
    UNOFFERED = "unoffered"
    UNANSWERED = "unanswered"


ResolveClient = Callable[[AsyncSession, int], Awaitable[CreekVaultPipelineClient]]


@dataclass(frozen=True)
class IngestResult:
    """What one account's pass did: how it ended, how many rows it kept, and if more wait."""

    outcome: IngestOutcome
    copied: int = 0
    more: bool = False


async def stored_head(session: AsyncSession, user_id: int, destination: str) -> VaultAccessHead:
    """The last row stored for this account's vault, or the genesis head."""
    result = await session.execute(
        select(StoredAccessRow.seq, StoredAccessRow.hash)
        .where(
            col(StoredAccessRow.user_id) == user_id,
            col(StoredAccessRow.destination) == destination,
        )
        .order_by(col(StoredAccessRow.seq).desc())
        .limit(1)
    )
    row = result.first()
    return VaultAccessHead.genesis() if row is None else VaultAccessHead(seq=row[0], hash=row[1])


def _stored(user_id: int, destination: str, row: VaultAccessRow) -> StoredAccessRow:
    """One vault row as the app's copy holds it, with its own hash beside ``prev``."""
    return StoredAccessRow(
        user_id=user_id,
        destination=destination,
        seq=row.seq,
        at=row.at,
        consumer=row.consumer,
        tool=row.tool,
        outcome=row.outcome.value,
        returns_content=row.returns_content,
        on_behalf_of=row.on_behalf_of,
        operator_reason=None if row.operator_reason is None else row.operator_reason.value,
        prev=row.prev,
        hash=row_hash(row),
    )


def _extends(head: VaultAccessHead, page: VaultAccessPage) -> bool:
    """Whether a page continues ``head``: its rows chain on, or it is empty at the same head."""
    if not page.rows:
        return page.head == head
    return chain_extends(head, page.rows)


def _break_where(user_id: int, destination: str) -> tuple[ColumnElement[bool], ...]:
    """SQL: this account's breaks for this vault."""
    return (
        col(VaultAccessChainBreak.user_id) == user_id,
        col(VaultAccessChainBreak.destination) == destination,
    )


async def _record_break(
    session: AsyncSession, user_id: int, destination: str, head: VaultAccessHead
) -> None:
    """Note, once per stored head, that the vault's next batch did not continue it.

    A break at a head that a later pass had seen healed is current again.
    """
    existing = await session.execute(
        select(VaultAccessChainBreak).where(
            *_break_where(user_id, destination), col(VaultAccessChainBreak.stored_seq) == head.seq
        )
    )
    record = existing.scalars().first()
    if record is None:
        record = VaultAccessChainBreak(
            user_id=user_id, destination=destination, stored_seq=head.seq
        )
    elif record.resolved_at is not None:
        record.resolved_at = None
        record.detected_at = datetime.now(UTC)
    session.add(record)
    try:
        await session.commit()
    except IntegrityError:
        # A concurrent pass recorded the same break first: one row is the point.
        await session.rollback()
    logger.warning(CHAIN_BROKEN_EVENT, extra={"user_id": user_id})


async def _resolve_breaks(session: AsyncSession, user_id: int, destination: str) -> None:
    """The vault's log continues the copy again: no break of this vault is current."""
    await session.execute(
        update(VaultAccessChainBreak)
        .where(
            *_break_where(user_id, destination),
            col(VaultAccessChainBreak.resolved_at).is_(None),
        )
        .values(resolved_at=datetime.now(UTC))
    )
    await session.commit()


def _more_after(head: VaultAccessHead, page: VaultAccessPage) -> bool:
    """Whether the log goes on past ``head``, the stored head once ``page`` was kept."""
    return bool(page.rows) and head.seq < page.head.seq


async def _copy_page(
    session: AsyncSession,
    user_id: int,
    destination: str,
    batch: tuple[VaultAccessHead, VaultAccessPage],
) -> VaultAccessHead:
    """Keep one page that extends the stored chain; the head after its last row."""
    head, page = batch
    if not page.rows:
        return head
    session.add_all(_stored(user_id, destination, row) for row in page.rows)
    await session.commit()
    last = page.rows[-1]
    return VaultAccessHead(seq=last.seq, hash=row_hash(last))


async def ingest_account(
    session: AsyncSession,
    user_id: int,
    client: CreekVaultAccessLogClient,
    destination: str,
    *,
    pages: int = INGEST_PAGES_PER_PASS,
) -> IngestResult:
    """Copy up to ``pages`` pages of one account's access log, or record the break.

    The client must already have handshaken. A vault that does not offer the
    read, or cannot be read, raises :class:`~domain.creek_vault.CreekVaultError`
    for the caller to degrade.
    """
    copied = 0
    more = True
    head = await stored_head(session, user_id, destination)
    await session.commit()
    for _ in range(pages):
        page = await client.access_log(head.seq, ACCESS_LOG_MAX_LIMIT)
        if not _extends(head, page):
            await _record_break(session, user_id, destination, head)
            return IngestResult(IngestOutcome.BROKEN, copied)
        head = await _copy_page(session, user_id, destination, (head, page))
        copied += len(page.rows)
        more = _more_after(head, page)
        if not more:
            break
    await _resolve_breaks(session, user_id, destination)
    return IngestResult(IngestOutcome.COPIED, copied, more)


async def _answers(client: CreekVaultPipelineClient) -> bool:
    """Handshake, unless the account's vault may not be dialled just now.

    The local fallback stands in for a vault that is not ready yet, or whose
    host currently resolves somewhere this server must not reach.
    """
    if not reaches_a_vault(client):
        return False
    await client.handshake()
    return client.is_available()


async def ingest_for(
    session: AsyncSession, user_id: int, client: CreekVaultPipelineClient
) -> IngestResult:
    """Handshake ``client`` and copy what is new, or say why nothing could be."""
    destination = await resolved_vault_destination(session, user_id)
    if destination is None:
        return IngestResult(IngestOutcome.UNOFFERED)
    if not await _answers(client):
        return IngestResult(IngestOutcome.UNANSWERED)
    try:
        return await ingest_account(session, user_id, client, destination)
    except CreekVaultUnavailableError:
        return IngestResult(IngestOutcome.UNANSWERED)
    except CreekVaultError:
        return IngestResult(IngestOutcome.UNOFFERED)


async def _copy_claimed(
    factory: async_sessionmaker[AsyncSession], resolve_client: ResolveClient, user_id: int
) -> IngestResult:
    """Take one claimed account's copy; a fault on the way leaves it owed.

    Nothing is lost by a fault: the vault keeps its log. An unexpected error is
    contained here too, so the tick's other accounts are still copied, but it is
    logged as an error with its type, so a bug never reads as a quiet vault. The
    log stream prints an exception's type and frames and withholds its message
    (:class:`observability.ContentFreeFormatter`).
    """
    try:
        async with factory() as session:
            client = await resolve_client(session, user_id)
            return await ingest_for(session, user_id, client)
    except _KNOWN_FAULTS:
        logger.warning(_FAULT_EVENT, extra={"user_id": user_id})
    except Exception:
        logger.exception(_UNEXPECTED_EVENT, extra={"user_id": user_id})
    return IngestResult(IngestOutcome.UNANSWERED)


async def _close(session: AsyncSession, held: Claim, result: IngestResult) -> None:
    """End the lease by how the copy went."""
    if result.outcome is IngestOutcome.UNANSWERED:
        await retry_later(session, held)
    elif result.more:
        await carry_on(session, held)
    else:
        await settle(session, held)


async def ingest_vault_access_logs(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: ResolveClient,
    *,
    contacts: VaultContacts = VAULT_CONTACTS,
    now: datetime | None = None,
) -> None:
    """One recovery tick: copy the log of each vault something has reached since its last copy.

    An account owed nothing is not dialled, so an idle vault hears nothing from
    this loop. ``now`` is the tick's clock, the wall clock unless one is injected.
    """
    await record_contacts(factory, contacts)
    async with factory() as session:
        accounts = await due_accounts(session, now or datetime.now(UTC), INGEST_ACCOUNTS_PER_TICK)
    for user_id in accounts:
        # Claimed as its turn comes, so no lease runs while another vault is slow.
        async with factory() as session:
            held = await claim(session, user_id, now or datetime.now(UTC))
        if held is None:
            continue
        result = await _copy_claimed(factory, resolve_client, user_id)
        async with factory() as session:
            await _close(session, held, result)
