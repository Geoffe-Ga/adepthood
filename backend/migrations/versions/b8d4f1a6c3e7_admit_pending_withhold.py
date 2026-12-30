"""Let a review owe its vault copy for holding an Intimate page's words (#3060, #3059).

Revision ID: b8d4f1a6c3e7
Revises: c7a3e9d15f28
Create Date: 2026-12-30 00:00:00.000000

``journalwithdrawalobligation.state`` admits ``pending_withhold``: the page is a
review that stays, and its copy is owed until a masked one replaces it or its
vault confirms it withdrawn. The CHECK is recreated with the word added; no row
is read or changed.

``downgrade`` turns each row still owed into ``unconfirmed``, which the older
sweep already withdraws from the vault it names, so the debt survives.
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
    """Admit ``pending_withhold``."""
    _replace_check(_WIDENED_STATES)


def downgrade() -> None:
    """Keep each open debt under a state the older sweep works, then narrow the CHECK."""
    op.execute(sa.text(_KEEP_THE_DEBT))
    _replace_check(_PREVIOUS_STATES)
