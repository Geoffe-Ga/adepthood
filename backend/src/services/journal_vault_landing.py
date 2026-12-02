"""The durable "landing may be in flight" stamp on a journal entry (#3905, #3918 review).

A save that gives its vault replication a foreground budget may be cut short
while its ingest is dialled. That ingest is never cancelled -- Creek would apply
it anyway, unordered against a later withdrawal -- and its answer is reconciled
by an off-request continuation. But a shutdown cancels the continuation and the
process exits, so the reconciliation itself must be durable.

The save therefore stamps the entry (``vault_landing_at`` and the vault the dial
went to, ``vault_landing_destination``) under the entry's lock and commits it
*before* the dial. Whoever reconciles the answer -- the save itself when the
vault answers in time, its continuation otherwise -- clears the stamp, but only
its own: the stamp's moment is the token, so a later save's dial is never
forgotten because an earlier continuation finished. A stamp older than
:data:`LANDING_SETTLE` has outlived any continuation in any process and is
worked by :mod:`services.journal_vault_landing_recovery`.

None of these helpers commits; the caller owns the transaction. Content-free:
a timestamp and an opaque destination fingerprint.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Final

from domain.dates import ensure_aware
from models.journal_entry import JournalEntry

#: How long a stamp is a live continuation's to clear before recovery takes it.
#: A dial is bounded by the vault client's whole-request deadlines (a handshake
#: and an ingest of thirty seconds each), so a stamp twice that old belongs to no
#: continuation still running -- and Creek has had as long to finish applying
#: the write the withdrawal must come after.
LANDING_SETTLE: Final = timedelta(minutes=2)


def owe_landing(entry: JournalEntry, destination: str | None) -> datetime:
    """Stamp ``entry`` as having a landing in flight at ``destination``; return the token.

    Staged on the session's copy of the entry; the caller's pre-dial commit makes
    it durable. A stamp already there is replaced: reconciling this entry as it
    stands later covers every earlier dial too.
    """
    token = datetime.now(UTC)
    entry.vault_landing_at = token
    entry.vault_landing_destination = destination
    return token


def settle_landing(entry: JournalEntry, token: datetime | None) -> bool:
    """Clear ``entry``'s stamp if it is still ``token``; return whether a column changed.

    ``None`` -- the write stamped nothing -- changes nothing, and nor does a stamp
    a later dial replaced: that dial's own reconciliation clears it.
    """
    if token is None or entry.vault_landing_at is None:
        return False
    if ensure_aware(entry.vault_landing_at) != token:
        return False
    entry.vault_landing_at = None
    entry.vault_landing_destination = None
    return True
