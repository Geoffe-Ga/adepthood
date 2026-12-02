"""Per-entry journal revisions: Creek contract 0.52's ordering of writes and withdrawals.

A journal ingest whose answer adepthood lost -- its own whole-request deadline,
a dropped connection -- may still be queued on Creek's journal mutation lock,
and that lock grants no order between waiters. So the write can land after a
later withdrawal of the same entry and put text back in the vault that the
writer has since moved to Intimate or deleted (#3905's residual window, #3917).

Creek 0.52 (Creek-Vault#2233, merged as #2246) closes the window when the
consumer stamps every ``PUT`` and ``DELETE`` of an entry with a ``revision``
that rises with each of them. Creek keeps, per consumer and entry, the highest
revision applied and the highest withdrawn (a durable tombstone that outlives
the purge), and refuses a write at or below either with ``409 stale_revision``,
writing nothing. A withdrawal always erases, whatever its revision.

Its own module rather than more of :mod:`domain.creek_vault`, which imports
nothing from here, so the error can extend that hierarchy without a cycle.
"""

from __future__ import annotations

from typing import Final

from domain.creek_vault import CreekVaultError, HandshakeResult

#: The first Creek minor whose journal writes and withdrawals take a ``revision``.
#: Declared on those two calls only, and only when one is sent; the base pin stays.
JOURNAL_REVISIONS_SINCE_MINOR: Final = "0.52"

#: The largest revision Creek accepts: the largest exact JSON integer, 2**53 - 1.
MAX_JOURNAL_REVISION: Final = 2**53 - 1

#: The revision a withdrawal carries for an entry whose row is gone -- purged, or
#: its account erased. Nothing will ever write that identity again, so the
#: tombstone is the highest one Creek accepts and refuses every later write.
FINAL_JOURNAL_REVISION: Final = MAX_JOURNAL_REVISION


class CreekVaultStaleRevisionError(CreekVaultError):
    """Creek refused a revisioned journal write as ``409 stale_revision`` (contract 0.52).

    The entry was already written or withdrawn at that revision or a later one,
    so this write was superseded and nothing was written. Terminal: the same
    revision fails the same way, and the caller never resends it. Raised only for
    a ``PUT`` that carried a revision; on a ``DELETE`` the code cannot occur, so it
    is read there as a contract fault instead.

    A sibling of :class:`~domain.creek_vault.CreekVaultUnavailableError`, never a
    subclass, so no caller that waits out an outage resends it. The message is
    static and content-free.
    """


def orders_journal_revisions(handshake: HandshakeResult) -> bool:
    """Whether this usable vault lists 0.52 and says it honours journal revisions."""
    return handshake.journal_revisions and handshake.serves_minor(JOURNAL_REVISIONS_SINCE_MINOR)


def next_journal_revision(current: int) -> int:
    """The revision after ``current``, held at :data:`MAX_JOURNAL_REVISION`.

    Starts at 1 from a fresh entry's 0. The cap is never reached in practice --
    one write a millisecond for a quarter of a million years -- and holding there
    only makes every later write stale, which withholds rather than widens.
    """
    return min(current + 1, MAX_JOURNAL_REVISION)
