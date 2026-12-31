"""Owe the vault copies of reviews mirrored before their quotes were withheld (#3060, #3059).

Revision ID: d7e1a4c92b36
Revises: e5b2d8f4a917
Create Date: 2026-12-31 00:00:00.000000

A review's vault copy is masked only when it is sent. Until ``b8d4f1a6c3e7``'s
build, making a quoted page Intimate left its words in every review already
mirrored, and nothing recorded it. The owner agreed on 2026-12-31 to clear those
copies once. This records what each owes; the application's own sweep and
re-send do the rest after the deploy, through the paths a change of tier uses.

**Which reviews.** Every live, sendable review a vault was offered that has
folded into it a quote of a page that may not be sent now, or a quote of a
letter on one, or a quote of another such review. The quoted text is encrypted
and is not read here, so a review of a review counts whether or not the words it
took were the restricted ones: that costs one copy replaced by an equal one.

**What happens to each.** It gets a ``pending_withhold`` obligation bound to the
vault its copy went to, and its ``content_version`` is bumped so the re-send sees
a stale copy. The review itself is not touched: no text, tier or date changes.

**Which are left alone.** An obligation still open owes at least as much. One
settled since the fix went live is not this debt: every send since then was
masked. A review whose account has no standing journal consent is only counted:
the background re-send never sends for it, so its copy would be taken away with
nothing put back until the writer next saves it, which is not what was agreed.

The log line carries three counts and nothing else. The SQL and vocabularies are
frozen here rather than imported from ``src``.
"""

import logging
from collections.abc import Sequence
from typing import Final

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d7e1a4c92b36"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e5b2d8f4a917"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Opt-out marker for the migration round-trip-pattern test: see ``downgrade``.
ALEMBIC_INTENTIONAL_EMPTY_DOWNGRADE = True

_logger = logging.getLogger("alembic.runtime.migration")

# ``holding``: every entry a restricted passage may have been folded into. The
# tiers are the allowlist of domain.privacy_tier; anything else, NULL included,
# may not be sent. UNION (not UNION ALL) ends the walk on a cycle.
# The outer rows: those a vault may still hold a copy of, and which are staying.
_AFFECTED: Final = (
    "WITH RECURSIVE holding(entry_id, user_id) AS ("
    "SELECT q.included_in_entry_id, q.user_id FROM promotedquote q "
    "LEFT JOIN journalentry s ON s.id = q.source_entry_id "
    "LEFT JOIN marginalia m ON m.id = q.source_marginalia_id AND m.user_id = q.user_id "
    "LEFT JOIN journalentry a ON a.id = m.journal_entry_id AND a.user_id = q.user_id "
    "WHERE q.included_in_entry_id IS NOT NULL AND ("
    "(q.source_kind = 'entry' "
    "AND COALESCE(s.classification, '') NOT IN ('personal', 'public')) "
    "OR (q.source_kind = 'letter' "
    "AND COALESCE(a.classification, '') NOT IN ('personal', 'public'))) "
    "UNION "
    "SELECT q.included_in_entry_id, q.user_id FROM promotedquote q "
    "JOIN holding h ON q.source_entry_id = h.entry_id AND q.user_id = h.user_id "
    "WHERE q.included_in_entry_id IS NOT NULL"
    ") "
    "SELECT e.id AS entry_id, e.user_id AS user_id, e.vault_destination AS destination, "
    "o.id AS obligation_id, "
    "CASE WHEN c.decision = 'granted' THEN 1 ELSE 0 END AS consented "
    "FROM journalentry e JOIN holding h ON h.entry_id = e.id AND h.user_id = e.user_id "
    "LEFT JOIN journalwithdrawalobligation o "
    "ON o.journal_entry_id = e.id AND o.user_id = e.user_id "
    "LEFT JOIN corpusconsentevent c ON c.id = ("
    "SELECT MAX(newest.id) FROM corpusconsentevent newest "
    "WHERE newest.user_id = e.user_id AND newest.source = 'journal') "
    "WHERE e.deleted_at IS NULL AND e.sender = 'user' "
    "AND e.classification IN ('personal', 'public') "
    "AND (e.vault_ref IS NOT NULL OR e.vault_destination IS NOT NULL) "
    # The fix went live on 2026-12-30 at 13:52 UTC; an hour covers the switch.
    "AND (o.id IS NULL OR (o.state = 'confirmed' "
    "AND o.confirmed_at < '2026-12-30 15:00:00')) "
    "ORDER BY e.id"
)

#: A debt settled before the fix says nothing of this one: its row is reopened.
_REOPEN: Final = (
    "UPDATE journalwithdrawalobligation SET state = 'pending_withhold', confirmed_at = NULL, "
    "updated_at = CURRENT_TIMESTAMP, destination = :destination WHERE id = :obligation_id"
)

#: The old build is still serving while this runs, and may record the same debt first.
_OWE: Final = (
    "INSERT INTO journalwithdrawalobligation "
    "(user_id, journal_entry_id, state, destination, created_at, updated_at) "
    "VALUES (:user_id, :entry_id, 'pending_withhold', :destination, "
    "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING"
)

_MARK_STALE: Final = (
    "UPDATE journalentry SET content_version = content_version + 1 WHERE id = :entry_id"
)


def upgrade() -> None:
    """Owe every affected review whose masked copy the re-send will put back."""
    connection = op.get_bind()
    affected = connection.execute(sa.text(_AFFECTED)).mappings().all()
    owed = [row for row in affected if row["consented"]]
    for row in owed:
        entry_id, destination = row["entry_id"], row["destination"]
        if row["obligation_id"] is None:
            connection.execute(
                sa.text(_OWE),
                {"user_id": row["user_id"], "entry_id": entry_id, "destination": destination},
            )
        else:
            connection.execute(
                sa.text(_REOPEN),
                {"obligation_id": row["obligation_id"], "destination": destination},
            )
        connection.execute(sa.text(_MARK_STALE), {"entry_id": entry_id})
    _logger.info(
        "Old review copies: %d owed for %d accounts, %d left without standing consent",
        len(owed),
        len({row["user_id"] for row in owed}),
        len(affected) - len(owed),
    )


def downgrade() -> None:
    """Keep every debt: the parent build knows ``pending_withhold`` and works it."""
