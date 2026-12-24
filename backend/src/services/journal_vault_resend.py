"""Re-send the journal entries a vault lacks or holds stale, from the recovery loop (#3881).

Postgres is the journal's system of record and the vault copy is a replica the
Higher Self reads (owner decision, epic #3863). A replica that silently falls
behind makes reflections draw on old text, so every vault-bound entry must
converge on "the vault holds the current text" with nobody pressing anything.

**What is owed** is durable, on the row itself: an entry is owed when it has no
``vault_ref`` or when the version of its text the vault last ingested
(``vault_ingested_version``) is behind its current one (``content_version``).
A first send that failed and a re-send after an edit that failed are both owed
the moment they fail -- and stay owed across a restart, unlike the in-memory
continuation a save hands off (#3856). The predicate is
:func:`services.corpus_vault_sort.vault_copy_owed`, the one the sort walks too.

**Sent exactly as a sort sends.** Each owed entry goes through
:func:`services.corpus_vault_sort.offer_to_vault`, which takes the account
barrier and the entry's vault-mutation lock, re-reads the standing journal
consent and the owed predicate under them, and then sends down the save's own
path. So an erasure, a revocation, a deletion, a move to Intimate or a
withdrawal that linearized first wins: the entry is no longer pending and is
not sent. Intimate entries and accounts without standing consent are never
sent.

**Small and patient.** At most :data:`RESEND_BATCH_SIZE` entries per account
per tick, over at most :data:`RESEND_ACCOUNTS_PER_TICK` accounts. Only an
account with an entry its *current* vault may be sent takes one of those places
(#3923): one whose every owed entry is bound to a vault it has since left has
nothing to send, so it is left alone like a struggling vault. A vault that
cannot take writing (unavailable, shedding, or degraded) stops that account's
batch, and the account is left alone for a growing interval
(:class:`ResendBackoff`) before the loop tries it again.

**Content-free.** Logs carry account ids and counts, never text.
"""

from __future__ import annotations

import logging
import os
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Final

from fastapi import HTTPException
from sqlalchemy import ColumnElement, or_
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import (
    OWNER_ENV_VAR,
    resolved_vault_destination,
    vault_destination_fingerprint,
)
from domain.creek_vault import CreekVaultClient, resolve_vault_owner
from models.journal_entry import JournalEntry
from models.user_vault_config import UserVaultConfig
from services.corpus_consent import load_consent
from services.corpus_import import reaches_a_vault
from services.corpus_ingest import INGEST_SOURCE
from services.corpus_vault_sort import (
    VaultTarget,
    offer_to_vault,
    owed_anywhere_conditions,
    pending_vault_entry_ids,
)
from services.creek_vault_write import VaultWriteOutcome, VaultWriteStatus
from services.privacy_suspension import vault_send_suspended

logger = logging.getLogger(__name__)

#: The most owed entries one account is sent per tick.
RESEND_BATCH_SIZE: Final = 5

#: The most accounts one tick sends for.
RESEND_ACCOUNTS_PER_TICK: Final = 20

#: The most owed accounts one tick looks at to fill those places. Looking costs
#: a few indexed reads and dials nothing; an account found with nothing to send
#: is left alone afterwards, so a longer queue of them is walked across ticks.
RESEND_ACCOUNTS_EXAMINED_PER_TICK: Final = 200

#: How long an account whose vault could not take writing is first left alone.
RESEND_BACKOFF_BASE_SECONDS: Final = 60.0

#: The longest an account is ever left alone between tries.
RESEND_BACKOFF_MAX_SECONDS: Final = 1800.0

_RESENT_EVENT: Final = "journal_vault_resend"
_FAULT_EVENT: Final = "journal_vault_resend_fault"

#: Resolve the vault client a given account may hold.
ResolveClient = Callable[[AsyncSession, int], Awaitable[CreekVaultClient]]


@dataclass
class ResendBackoff:
    """When each account whose vault could not take writing may be tried again.

    In memory on purpose: what is owed is durable on the rows, and losing a
    wait at a restart only means one early try.
    """

    clock: Callable[[], float] = time.monotonic
    _failures: dict[int, int] = field(default_factory=dict)
    _not_before: dict[int, float] = field(default_factory=dict)

    def waiting(self) -> frozenset[int]:
        """The accounts still inside their wait."""
        now = self.clock()
        return frozenset(user for user, at in self._not_before.items() if at > now)

    def failed(self, user_id: int) -> None:
        """Double the account's wait, up to the ceiling."""
        failures = self._failures.get(user_id, 0) + 1
        self._failures[user_id] = failures
        wait = min(RESEND_BACKOFF_BASE_SECONDS * 2 ** (failures - 1), RESEND_BACKOFF_MAX_SECONDS)
        self._not_before[user_id] = self.clock() + wait

    def succeeded(self, user_id: int) -> None:
        """Forget the account's wait."""
        self._failures.pop(user_id, None)
        self._not_before.pop(user_id, None)


_BACKOFF: Final = ResendBackoff()


def _vault_struggled(outcome: VaultWriteOutcome | None) -> bool:
    """Whether a send found the vault unable to take writing just now."""
    return outcome is not None and (
        outcome.retryable
        or outcome.status in {VaultWriteStatus.UNAVAILABLE, VaultWriteStatus.DEGRADED}
    )


def _vault_bound() -> ColumnElement[bool]:
    """SQL: the entry's account has a vault -- one of its own, or the deployment's binding.

    Only these accounts can be owed anything: everyone else's writing has no
    vault to be in, so their entries would crowd every tick for nothing.
    """
    connected = col(JournalEntry.user_id).in_(select(col(UserVaultConfig.user_id)))
    owner = resolve_vault_owner(os.getenv(OWNER_ENV_VAR))
    return connected if owner is None else or_(connected, col(JournalEntry.user_id) == owner)


async def owed_account_ids(session: AsyncSession, *, skip: frozenset[int], limit: int) -> list[int]:
    """Up to ``limit`` vault-bound accounts owed a send, lowest id first, none of ``skip``."""
    statement = (
        select(col(JournalEntry.user_id))
        .where(_vault_bound(), *owed_anywhere_conditions())
        .distinct()
        .order_by(col(JournalEntry.user_id))
        .limit(limit)
    )
    if skip:
        statement = statement.where(col(JournalEntry.user_id).not_in(skip))
    result = await session.execute(statement)
    return list(result.scalars().all())


async def _has_sendable_entry(session: AsyncSession, user_id: int) -> bool:
    """Whether the account owes an entry the vault it is connected to now may be sent.

    The destination half of the predicate :func:`pending_vault_entry_ids` sends
    by. It is asked per account because a destination is a per-account
    fingerprint of the stored connection, which SQL cannot compute. Read fresh:
    no client has been resolved for the account in this tick yet, and an earlier
    tick's answer may name a vault it has since left.
    """
    destination = await vault_destination_fingerprint(session, user_id)
    return bool(
        await pending_vault_entry_ids(session, user_id, destination, below_id=None, limit=1)
    )


async def _accounts_to_send(session: AsyncSession, backoff: ResendBackoff) -> list[int]:
    """This tick's accounts: each with something to send, none inside its wait."""
    owed = await owed_account_ids(
        session, skip=backoff.waiting(), limit=RESEND_ACCOUNTS_EXAMINED_PER_TICK
    )
    chosen: list[int] = []
    for user_id in owed:
        if len(chosen) == RESEND_ACCOUNTS_PER_TICK:
            break
        if await _has_sendable_entry(session, user_id):
            chosen.append(user_id)
        else:
            backoff.failed(user_id)
    return chosen


async def _target(
    session: AsyncSession, user_id: int, resolve_client: ResolveClient
) -> VaultTarget | None:
    """The account's vault, when it has one and stands consented; else ``None``."""
    if not (await load_consent(session, user_id=user_id, source=INGEST_SOURCE)).granted:
        return None
    client = await resolve_client(session, user_id)
    if not reaches_a_vault(client):
        return None
    destination = await resolved_vault_destination(session, user_id)
    return VaultTarget(user_id=user_id, destination=destination, client=client)


async def _send_batch(session: AsyncSession, target: VaultTarget) -> tuple[int, bool]:
    """Send one batch of the account's owed entries: how many landed, and whether it struggled."""
    ids = await pending_vault_entry_ids(
        session, target.user_id, target.destination, below_id=None, limit=RESEND_BATCH_SIZE
    )
    landed = 0
    for entry_id in ids:
        outcome = await offer_to_vault(session, target, entry_id)
        if _vault_struggled(outcome):
            return landed, True
        landed += outcome is not None and outcome.status is VaultWriteStatus.INGESTED
    return landed, False


async def _resend_account(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: ResolveClient,
    user_id: int,
    backoff: ResendBackoff,
) -> None:
    """Send one account's batch, and wait it out if its vault could not take it."""
    try:
        async with factory() as session:
            target = await _target(session, user_id, resolve_client)
            if target is None:
                # No standing consent, or no vault after all: rotate out, so
                # an account that will send nothing never crowds the tick.
                backoff.failed(user_id)
                return
            landed, struggled = await _send_batch(session, target)
    except (SQLAlchemyError, HTTPException, OSError):
        # A refused barrier (an erasure in flight), a database fault: nothing
        # is lost -- what is owed is still on the rows for the next tick.
        logger.warning(_FAULT_EVENT, extra={"user_id": user_id})
        return
    if struggled:
        backoff.failed(user_id)
    else:
        backoff.succeeded(user_id)
    logger.info(_RESENT_EVENT, extra={"user_id": user_id, "sent": landed, "waits": struggled})


async def resend_owed_journal_entries(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: ResolveClient,
    *,
    backoff: ResendBackoff = _BACKOFF,
) -> None:
    """One recovery tick: send each owed account's next small batch, unless it is waiting.

    While the operator's vault-send switch is on, every send would be refused
    before the wire, so nothing is asked of any vault: a handshake alone would
    keep each owed account's vault awake for as long as the switch stayed on
    (#4151). What is owed stays on the rows.
    """
    if vault_send_suspended():
        return
    async with factory() as session:
        accounts = await _accounts_to_send(session, backoff)
    for user_id in accounts:
        await _resend_account(factory, resolve_client, user_id, backoff)
