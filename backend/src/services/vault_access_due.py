"""When each vault's access log is owed a copy: never while idle, rarely while in use (#4151).

A managed vault stops itself after five minutes with no request and no job, any
request wakes it (Creek-Vault#2204), and it has a sixteenth of a CPU to live on.
The access-log copy (:mod:`services.vault_access_ingest`) used to ask every
vault every tick whether its log had grown, so no vault ever got its five
minutes, and the asking alone used up its CPU: Creek re-reads the whole log for
each page, about two seconds' work, which a reflection then waited behind.
Nothing here asks a vault anything. A copy is owed only when something is known
to have reached the vault since the last one:

* **A call this app made.** The vault adapter reports every request it sends
  (:meth:`~services.creek_vault_client.HttpCreekVaultClient.observe_calls`)
  except the handshake and the log read, which are all a copy sends. The vault
  records each handshake as a row, and that row owes nothing: a copy that owed
  another copy would never end.
* **A call an agent or an operator made straight to the vault.** A vault set up
  to check agent tokens on every call (Creek's ``agent-token-status`` settings,
  off by default) asks this app whether the caller's token still stands before
  it serves the call, and a yes is reported here. It reuses that yes for thirty
  seconds without asking again (:data:`DIRECT_CALL_SETTLE`).

**When an owed copy is taken.** Once the vault has been quiet for
:data:`QUIET_BEFORE_COPY` -- so a stretch of writing earns one copy at its end,
while the vault is still awake from it -- or, in use without a pause, once every
:data:`LONGEST_WAIT`. Never beside a call known to be in progress: each tick
says which calls its worker still has open (``in_call_until``). A call that
another worker began since its own last tick is not known yet, so one copy may
still overlap its start.

**What is not seen.** A call the app neither makes nor is asked about -- one made
with a self-hosted vault's own keys, from a shell on the vault, or by an agent
at a vault that does not check tokens -- owes no copy by itself. Its row stays in
the vault's log and is copied, chain-checked, with the next owed copy, or when
the owner opens "Who has read your Corpus". Until then the vault holds the only
record of it.

**Two steps, so a request never waits on this.** Contacts are noted in memory by
the worker that saw them (:class:`VaultContacts`) and written to
``vaultaccesscopy`` by its next recovery tick, and once more at shutdown
(:func:`record_contacts`). A worker killed outright loses at most one tick's
notes, which delays a copy to the next contact and loses no row.

**One worker per copy.** An owed row is leased with a compare-and-set
(:func:`claim`), and a contact at or before the last copy's start owes nothing,
so the second worker's note of the same call does not send a second copy.

**A vault that does not answer** keeps its copy owed, on a wait that doubles up
to :data:`RETRY_WAIT_MAX` and survives a restart. A fresh contact ends the wait.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Final

from sqlalchemy import ColumnElement, and_, case, or_, update
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import Mapped
from sqlmodel import SQLModel, col, select

from models.vault_access_copy import VaultAccessCopy

#: How long nothing may have reached the vault before its log is copied. Three
#: minutes and a thirty-second tick is inside the five the vault stays up, so
#: the copy finds it still awake, and longer than a pause between two saves.
QUIET_BEFORE_COPY: Final = timedelta(minutes=3)

#: The longest a copy waits for that quiet while a vault stays in use: four
#: reads an hour, where the loop used to make two hundred and forty.
LONGEST_WAIT: Final = timedelta(minutes=15)

#: How long after a token check its agent's calls may still be reaching the
#: vault: Creek reuses a yes for thirty seconds (``REVOCATION_CACHE_SECONDS``),
#: and ten more for the last of them to be recorded.
DIRECT_CALL_SETTLE: Final = timedelta(seconds=40)

#: How long a call seen in progress at one tick is presumed to be still going:
#: past the same worker's next tick, which says so again or stops saying it.
IN_CALL_HOLD: Final = timedelta(seconds=45)

#: How long one worker holds a copy: longer than its handshake and its pages can
#: take on their own deadlines, so only a dead worker's lease runs out.
CLAIM_LEASE: Final = timedelta(minutes=5)

#: The first wait after a copy the vault did not answer, doubled each time.
RETRY_WAIT_FIRST: Final = timedelta(minutes=1)

#: The longest wait: four tries a day at a vault that has stopped answering.
RETRY_WAIT_MAX: Final = timedelta(hours=6)

#: Doublings after which the wait is past its ceiling whatever the count says.
_RETRY_DOUBLINGS_MAX: Final = 16


def _utcnow() -> datetime:
    return datetime.now(UTC)


@dataclass(frozen=True)
class Contact:
    """One account's vault was reached: since when, until when, and whether it still is."""

    since: datetime
    until: datetime
    in_call: bool = False

    def joined(self, other: Contact) -> Contact:
        """Both contacts as one stretch of use."""
        return Contact(
            min(self.since, other.since),
            max(self.until, other.until),
            self.in_call or other.in_call,
        )


@dataclass
class VaultContacts:
    """The contacts this worker has seen since its last tick, by account.

    Memory only and never awaited, so the request that made the call pays
    nothing for it.
    """

    clock: Callable[[], datetime] = _utcnow
    _seen: dict[int, Contact] = field(default_factory=dict)
    _open: Counter[int] = field(default_factory=Counter)

    @contextmanager
    def calling(self, user_id: int) -> Iterator[None]:
        """Hold open over one call this app makes to the account's vault.

        Noted when it ends, however it ends: a lost answer may be in the log.
        """
        self._open[user_id] += 1
        try:
            yield
        finally:
            self._open[user_id] -= 1
            now = self.clock()
            self.add(user_id, Contact(now, now))

    def reached_directly(self, user_id: int) -> None:
        """The vault was just told an agent or an operator may call it."""
        now = self.clock()
        self.add(user_id, Contact(now, now + DIRECT_CALL_SETTLE))

    def add(self, user_id: int, contact: Contact) -> None:
        """Note one contact beside any already noted for the account."""
        seen = self._seen.get(user_id)
        self._seen[user_id] = contact if seen is None else seen.joined(contact)

    def take(self) -> dict[int, Contact]:
        """Hand over everything noted, and a contact for each call still open."""
        self._open = +self._open
        now = self.clock()
        for user_id in self._open:
            self.add(user_id, Contact(now, now, in_call=True))
        seen, self._seen = self._seen, {}
        return seen


#: This worker's contacts: what the vault resolver and the token check report to.
VAULT_CONTACTS: Final = VaultContacts()


def _later(stored: ColumnElement[Any], incoming: ColumnElement[Any]) -> ColumnElement[Any]:
    """SQL: the later of two instants, taking an incoming ``NULL`` as saying nothing."""
    replaces = and_(incoming.is_not(None), or_(stored.is_(None), stored < incoming))
    return case((replaces, incoming), else_=stored)


async def _owe(session: AsyncSession, user_id: int, contact: Contact) -> None:
    """Merge one contact into the account's row, unless a copy already covers it.

    The first contact since a copy sets how long the next may be put off; later
    ones only move the quiet it waits for. One that follows an unanswered copy
    starts afresh: the vault is in use again, so the wait is over.
    """
    table = SQLModel.metadata.tables[str(VaultAccessCopy.__tablename__)]
    postgres = session.get_bind().dialect.name == "postgresql"
    insert = postgresql_insert(table) if postgres else sqlite_insert(table)
    statement = insert.values(
        user_id=user_id,
        due_by=contact.since + LONGEST_WAIT,
        reached_until=contact.until,
        in_call_until=contact.until + IN_CALL_HOLD if contact.in_call else None,
        attempts=0,
    )
    incoming = statement.excluded
    first = or_(table.c.due_by.is_(None), table.c.attempts > 0)
    await session.execute(
        statement.on_conflict_do_update(
            index_elements=[table.c.user_id],
            set_={
                "due_by": case((first, incoming.due_by), else_=table.c.due_by),
                "reached_until": _later(table.c.reached_until, incoming.reached_until),
                "in_call_until": _later(table.c.in_call_until, incoming.in_call_until),
                "retry_at": None,
                "attempts": 0,
            },
            where=or_(table.c.settled_at.is_(None), table.c.settled_at < incoming.reached_until),
        )
    )
    await session.commit()


async def record_contacts(
    factory: async_sessionmaker[AsyncSession], contacts: VaultContacts = VAULT_CONTACTS
) -> None:
    """Write every contact this worker noted, keeping what the database could not take."""
    for user_id, contact in contacts.take().items():
        try:
            async with factory() as session:
                await _owe(session, user_id, contact)
        except IntegrityError:
            # The account was erased since: its copy went with it.
            continue
        except (SQLAlchemyError, OSError):
            contacts.add(user_id, contact)


def _passed(instant: Mapped[datetime | None], now: datetime) -> ColumnElement[bool]:
    """SQL: a wait that was never set, or is over."""
    return or_(instant.is_(None), instant <= now)


def _due(now: datetime) -> ColumnElement[bool]:
    """SQL: a copy is owed, nothing holds it back, and the vault is quiet or has waited enough."""
    row = VaultAccessCopy
    quiet = col(row.reached_until) <= now - QUIET_BEFORE_COPY
    return and_(
        col(row.due_by).is_not(None),
        or_(quiet, col(row.due_by) <= now),
        _passed(col(row.in_call_until), now),
        _passed(col(row.retry_at), now),
        _passed(col(row.claimed_until), now),
    )


async def due_accounts(session: AsyncSession, now: datetime, limit: int) -> list[int]:
    """Up to ``limit`` accounts whose copy is due at ``now``, longest owed first."""
    result = await session.execute(
        select(col(VaultAccessCopy.user_id))
        .where(_due(now))
        .order_by(col(VaultAccessCopy.due_by), col(VaultAccessCopy.user_id))
        .limit(limit)
    )
    return list(result.scalars().all())


@dataclass(frozen=True)
class Claim:
    """One worker's lease on one account's copy, and when that copy began."""

    user_id: int
    started: datetime
    lease: datetime
    attempts: int


async def claim(session: AsyncSession, user_id: int, now: datetime) -> Claim | None:
    """Lease the account's copy, or ``None`` when another worker has it or none is due."""
    lease = now + CLAIM_LEASE
    result = await session.execute(
        update(VaultAccessCopy)
        .where(col(VaultAccessCopy.user_id) == user_id, _due(now))
        .values(claimed_until=lease)
        .returning(col(VaultAccessCopy.attempts))
        .execution_options(synchronize_session=False)
    )
    attempts = result.scalar_one_or_none()
    await session.commit()
    return None if attempts is None else Claim(user_id, now, lease, attempts)


async def _release(session: AsyncSession, held: Claim, **values: object) -> None:
    """End a lease this worker still holds, leaving ``values`` on the row."""
    await session.execute(
        update(VaultAccessCopy)
        .where(
            col(VaultAccessCopy.user_id) == held.user_id,
            col(VaultAccessCopy.claimed_until) == held.lease,
        )
        .values(claimed_until=None, **values)
        .execution_options(synchronize_session=False)
    )
    await session.commit()


def _reached_since(held: Claim) -> ColumnElement[bool]:
    """SQL: something reached the vault after this copy began, so another is owed."""
    return col(VaultAccessCopy.reached_until) > held.started


async def settle(session: AsyncSession, held: Claim) -> None:
    """The copy is complete: nothing more is owed but for what reached the vault during it."""
    next_due = case((_reached_since(held), held.started + LONGEST_WAIT), else_=None)
    await _release(
        session, held, due_by=next_due, settled_at=held.started, retry_at=None, attempts=0
    )


async def carry_on(session: AsyncSession, held: Claim) -> None:
    """The log is longer than one pass takes: still owed, and the next tick carries on."""
    await _release(session, held)


def retry_wait(attempts: int) -> timedelta:
    """The wait after ``attempts`` earlier unanswered copies: doubling, to a ceiling."""
    doublings = 1 << min(attempts, _RETRY_DOUBLINGS_MAX)
    return min(RETRY_WAIT_FIRST * doublings, RETRY_WAIT_MAX)


async def retry_later(session: AsyncSession, held: Claim) -> None:
    """The vault did not answer: still owed, after a wait longer than the last."""
    reached = _reached_since(held)
    await _release(
        session,
        held,
        retry_at=case((reached, None), else_=held.started + retry_wait(held.attempts)),
        attempts=case((reached, 0), else_=held.attempts + 1),
    )
