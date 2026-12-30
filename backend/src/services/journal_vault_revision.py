"""Raise a journal entry's per-entry vault revision before a dial (Creek contract 0.52, #3917).

Every dial that replicates or withdraws an entry carries the next revision, and
the bump is staged on the caller's session under the entry's lock so the
caller's pre-dial commit makes it durable *before* the request leaves. A dial
whose answer is lost therefore leaves its revision on the row, and the next
dial -- a resend, a recovery, a withdrawal -- is N+1: Creek refuses a replay of
N, and refuses N itself once anything at N+1 or above has reached it.

A bump that is not followed by a dial (a vault that turned out unavailable, one
that predates revisions) only leaves a gap; revisions need to rise, not to be
consecutive. Nothing here commits; the caller owns the transaction.
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from domain.vault_journal_revision import next_journal_revision
from models.journal_entry import JournalEntry


def bump_vault_revision(session: AsyncSession, entry: JournalEntry) -> int:
    """Stage ``entry``'s next vault revision on ``session`` and return it."""
    entry.vault_revision = next_journal_revision(entry.vault_revision)
    session.add(entry)
    return entry.vault_revision
