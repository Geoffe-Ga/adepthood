"""Which sessions hold a write their open transaction has not committed yet (#4076).

A ``Session`` shows a write only until it is flushed: an object waiting to be
written is in ``session.new``, ``session.dirty`` or ``session.deleted``, but one
already flushed, or a row changed by ``session.execute(update(...))``, is in
none of them although it is not committed either. Code that ends a caller's
transaction on the caller's behalf needs to know about both
(:func:`services.account_egress_barrier.hold_account`), so listeners on
:class:`sqlalchemy.orm.Session` keep the second half: which savepoint, or the
transaction itself, each flushed or executed write was made in. An
``AsyncSession`` delegates to a ``Session``, so one registration covers them all.

What a rollback undid is forgotten: a savepoint that lost a unique-key race and
was rolled back leaves nothing in flight. Ending the transaction forgets the rest.

**Not seen:** DML spelled as ``text("UPDATE ...")``, or sent on the session's raw
connection. SQLAlchemy does not say what a textual statement does. Nothing in
``src/`` writes either way; ``tests/test_session_writes.py`` holds it to the first.
"""

from __future__ import annotations

from typing import Final

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import ORMExecuteState, Session, SessionTransaction

#: Where a session keeps its sent, uncommitted writes: the savepoint each was
#: made in, or ``None`` for the transaction itself.
_SENT_WRITES: Final = "adepthood_sent_writes"


def _note_write(session: Session) -> None:
    """Remember that ``session`` sent a write in its innermost open savepoint."""
    session.info.setdefault(_SENT_WRITES, set()).add(session.get_nested_transaction())


def _after_flush(session: Session, _flush_context: object) -> None:
    """A flush sent the session's pending objects."""
    _note_write(session)


def _on_execute(state: ORMExecuteState) -> None:
    """A statement is about to be sent; only one that writes is remembered."""
    if state.is_insert or state.is_update or state.is_delete:
        _note_write(state.session)


def _is_within(savepoint: SessionTransaction | None, outer: SessionTransaction) -> bool:
    """Whether ``savepoint`` is ``outer`` or was opened somewhere inside it."""
    while savepoint is not None and savepoint is not outer:
        savepoint = savepoint.parent
    return savepoint is outer


def _after_soft_rollback(session: Session, rolled_back: SessionTransaction) -> None:
    """Forget the writes a savepoint's rollback undid."""
    sent = session.info.get(_SENT_WRITES, set())
    sent.difference_update({write for write in sent if _is_within(write, rolled_back)})


def _after_transaction_end(session: Session, transaction: SessionTransaction) -> None:
    """The whole transaction is over, committed or not: nothing is in flight."""
    if transaction.parent is None:
        session.info.pop(_SENT_WRITES, None)


def holds_uncommitted_write(session: AsyncSession) -> bool:
    """Whether committing ``session`` now would commit something somebody wrote.

    An attribute set to the value it already had counts, since the session marks
    the object dirty: an answer that turned on the value would be one a test
    could miss.
    """
    pending = session.new or session.dirty or session.deleted
    return bool(pending or session.info.get(_SENT_WRITES))


def register_session_write_tracking() -> bool:
    """Install the listeners on ``Session`` once, and report whether this call did it."""
    if event.contains(Session, "after_flush", _after_flush):
        return False
    event.listen(Session, "after_flush", _after_flush)
    event.listen(Session, "do_orm_execute", _on_execute)
    event.listen(Session, "after_soft_rollback", _after_soft_rollback)
    event.listen(Session, "after_transaction_end", _after_transaction_end)
    return True
