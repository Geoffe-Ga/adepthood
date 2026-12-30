"""Owe the vault copies of reviews that still hold an Intimate page's words (#3060, #3059).

Revision ID: b8d4f1a6c3e7
Revises: c7a3e9d15f28
Create Date: 2026-12-30 00:00:00.000000

A review's vault copy is masked only when it is sent, so before this revision a
page made Intimate left its quoted words in every review already mirrored, and
nothing recorded it. Two changes:

* ``journalwithdrawalobligation.state`` admits ``pending_withhold``: the page is
  a review that stays, and its copy is owed until a masked one replaces it or
  its vault confirms it withdrawn. The CHECK is recreated with the word added.
* The reviews already affected are owed. The rule: every live, sendable review
  a vault was offered, that has folded into it a quote of a page that may not be
  sent now, or a quote of a letter on one, or a quote of another such review.
  Each gets a ``pending_withhold`` row bound to the vault its copy went to, and
  its ``content_version`` is bumped so the ordinary re-send sees a stale copy.
  An obligation already open owes at least as much and is left as it is.

The rule errs towards owing. The quoted text is encrypted and is not read here,
so a review of a review counts whether or not the words it took were the
restricted ones, and so does one that was sent again, masked, since. Either
costs one withdrawal of a copy the background re-send, or the writer's next
save, puts back. The application's own sweep does the rest after the deploy.

The SQL and both vocabularies are frozen here rather than imported from
``src``. ``downgrade`` turns each row still owed into ``unconfirmed``, which the
older sweep already withdraws from the vault it names, so the debt survives.
"""

from collections.abc import Sequence
from typing import Final

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b8d4f1a6c3e7"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c7a3e9d15f28"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE: Final = "journalwithdrawalobligation"
_CHECK: Final = "ck_journalwithdrawalobligation_state_valid"

# Frozen at this revision (mirrors models.journal_withdrawal_obligation).
_PREVIOUS_STATES: Final = ("pending_delete", "unconfirmed", "confirmed")
_WIDENED_STATES: Final = (*_PREVIOUS_STATES, "pending_withhold")

# ``holding``: every entry a restricted passage may have been folded into. The
# tiers are the allowlist of domain.privacy_tier; anything else, NULL included,
# may not be sent. UNION (not UNION ALL) ends the walk on a cycle.
# ``affected``: those a vault may still hold a copy of, and which are staying.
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
    "), affected AS ("
    "SELECT e.id AS entry_id, e.user_id AS user_id, e.vault_destination AS destination "
    "FROM journalentry e JOIN holding h ON h.entry_id = e.id AND h.user_id = e.user_id "
    "WHERE e.deleted_at IS NULL AND e.classification IN ('personal', 'public') "
    "AND (e.vault_ref IS NOT NULL OR e.vault_destination IS NOT NULL)"
    ") "
)

#: A debt settled earlier says nothing of this one: its row is reopened.
_REOPEN_SETTLED: Final = (
    "UPDATE journalwithdrawalobligation SET state = 'pending_withhold', confirmed_at = NULL, "
    "updated_at = CURRENT_TIMESTAMP, destination = (SELECT e.vault_destination "
    "FROM journalentry e WHERE e.id = journalwithdrawalobligation.journal_entry_id) "
    f"WHERE state = 'confirmed' AND journal_entry_id IN ({_AFFECTED}"
    "SELECT entry_id FROM affected)"
)

_OWE_THE_REST: Final = (
    "INSERT INTO journalwithdrawalobligation "
    "(user_id, journal_entry_id, state, destination, created_at, updated_at) "
    f"{_AFFECTED}"
    "SELECT user_id, entry_id, 'pending_withhold', destination, "
    "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM affected "
    "WHERE NOT EXISTS (SELECT 1 FROM journalwithdrawalobligation o "
    "WHERE o.user_id = affected.user_id AND o.journal_entry_id = affected.entry_id)"
)

_MARK_COPIES_STALE: Final = (
    "UPDATE journalentry SET content_version = content_version + 1 "
    "WHERE id IN (SELECT journal_entry_id FROM journalwithdrawalobligation "
    "WHERE state = 'pending_withhold')"
)

_KEEP_THE_DEBT: Final = (
    "UPDATE journalwithdrawalobligation SET state = 'unconfirmed' WHERE state = 'pending_withhold'"
)


def _replace_check(states: Sequence[str]) -> None:
    """Drop and recreate the state CHECK over ``states``."""
    quoted = ", ".join(f"'{state}'" for state in states)
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.create_check_constraint(_CHECK, f"state IN ({quoted})")


def upgrade() -> None:
    """Admit ``pending_withhold``, then owe every review already affected."""
    _replace_check(_WIDENED_STATES)
    op.execute(sa.text(_REOPEN_SETTLED))
    op.execute(sa.text(_OWE_THE_REST))
    op.execute(sa.text(_MARK_COPIES_STALE))


def downgrade() -> None:
    """Keep each open debt under a state the older sweep works, then narrow the CHECK."""
    op.execute(sa.text(_KEEP_THE_DEBT))
    _replace_check(_PREVIOUS_STATES)
