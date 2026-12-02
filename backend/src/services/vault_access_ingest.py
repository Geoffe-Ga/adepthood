"""Copy each vault's access log into the app's append-only table, chain-checked (#3886).

The vault keeps a content-free, hash-chained record of every call that reached
it (Creek contract 0.53). Read live, it disappears when the vault sleeps, is
wiped or is deleted, and a shell on the vault can rewrite it. So the recovery
loop copies it: each tick asks every vault-bound account's vault for the rows
after the last one stored here (``GET /v1/access-log?after=<seq>``) and keeps a
batch only if it **extends the stored chain** -- the next ``seq``, and a
``prev`` naming the stored head's hash, row after row
(:func:`domain.vault_access_log.chain_extends`).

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
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from typing import Final

from fastapi import HTTPException
from sqlalchemy import ColumnElement
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select, update

from dependencies.creek_vault import OWNER_ENV_VAR, resolved_vault_destination
from domain.creek_vault import CreekVaultError, CreekVaultPipelineClient, resolve_vault_owner
from domain.vault_access_log import (
    ACCESS_LOG_MAX_LIMIT,
    CreekVaultAccessLogClient,
    VaultAccessHead,
    VaultAccessPage,
    VaultAccessRow,
    chain_extends,
    row_hash,
)
from models.user_vault_config import UserVaultConfig
from models.vault_access_row import VaultAccessChainBreak
from models.vault_access_row import VaultAccessRow as StoredAccessRow
from services.corpus_import import reaches_a_vault

logger = logging.getLogger(__name__)

#: The content-free event a batch that does not extend the stored chain logs.
CHAIN_BROKEN_EVENT: Final = "vault_access_chain_broken"

#: The event a tick logs when it could not read an account's durable state.
_FAULT_EVENT: Final = "vault_access_ingest_fault"

#: Pages one account may copy in one pass, so a long log is caught up over ticks.
INGEST_PAGES_PER_PASS: Final = 4

#: Accounts one recovery tick visits, lowest id after the last one visited.
INGEST_ACCOUNTS_PER_TICK: Final = 25


class IngestOutcome(StrEnum):
    """How one account's pass ended."""

    COPIED = "copied"
    BROKEN = "broken"
    UNOFFERED = "unoffered"


ResolveClient = Callable[[AsyncSession, int], Awaitable[CreekVaultPipelineClient]]


@dataclass(frozen=True)
class IngestResult:
    """What one account's pass did: how it ended and how many rows it kept."""

    outcome: IngestOutcome
    copied: int = 0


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


async def _copy_page(
    session: AsyncSession, user_id: int, destination: str, page: VaultAccessPage
) -> VaultAccessHead:
    """Keep one page that extends the stored chain; the head after its last row."""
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
    head = await stored_head(session, user_id, destination)
    await session.commit()
    for _ in range(pages):
        page = await client.access_log(head.seq, ACCESS_LOG_MAX_LIMIT)
        if not _extends(head, page):
            await _record_break(session, user_id, destination, head)
            return IngestResult(IngestOutcome.BROKEN, copied)
        if not page.rows:
            break
        head = await _copy_page(session, user_id, destination, page)
        copied += len(page.rows)
        if head.seq >= page.head.seq:
            break
    await _resolve_breaks(session, user_id, destination)
    return IngestResult(IngestOutcome.COPIED, copied)


async def ingest_for(
    session: AsyncSession, user_id: int, client: CreekVaultPipelineClient
) -> IngestResult:
    """Handshake ``client`` and copy what is new, or say the vault does not offer the log."""
    destination = await resolved_vault_destination(session, user_id)
    if destination is None or not reaches_a_vault(client):
        return IngestResult(IngestOutcome.UNOFFERED)
    await client.handshake()
    if not client.is_available():
        return IngestResult(IngestOutcome.UNOFFERED)
    try:
        return await ingest_account(session, user_id, client, destination)
    except CreekVaultError:
        return IngestResult(IngestOutcome.UNOFFERED)


@dataclass
class _Rotation:
    """Where the last tick stopped, so every account gets its turn over a few ticks."""

    after: int = 0


_ROTATION: Final = _Rotation()


async def _accounts(session: AsyncSession, rotation: _Rotation) -> list[int]:
    """This tick's accounts: the next connected ones, and the deployment vault's owner."""
    result = await session.execute(
        select(col(UserVaultConfig.user_id))
        .where(col(UserVaultConfig.user_id) > rotation.after)
        .order_by(col(UserVaultConfig.user_id))
        .limit(INGEST_ACCOUNTS_PER_TICK)
    )
    accounts = list(result.scalars().all())
    rotation.after = accounts[-1] if len(accounts) == INGEST_ACCOUNTS_PER_TICK else 0
    owner = resolve_vault_owner(os.getenv(OWNER_ENV_VAR))
    if owner is not None and owner not in accounts:
        accounts.append(owner)
    return accounts


async def ingest_vault_access_logs(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: ResolveClient,
    *,
    rotation: _Rotation = _ROTATION,
) -> None:
    """One recovery tick: copy what is new from each due account's vault access log."""
    async with factory() as session:
        accounts = await _accounts(session, rotation)
        await session.commit()
    for user_id in accounts:
        try:
            async with factory() as session:
                client = await resolve_client(session, user_id)
                await ingest_for(session, user_id, client)
        except (SQLAlchemyError, HTTPException, OSError):
            # A database fault, or a refused egress barrier (an erasure in
            # flight): nothing is lost, the vault keeps its log for next tick.
            logger.warning(_FAULT_EVENT, extra={"user_id": user_id})
