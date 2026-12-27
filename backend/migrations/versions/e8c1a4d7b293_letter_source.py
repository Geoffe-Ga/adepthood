"""Record which of the writer's own pages a letter was read beside (#4179).

Revision ID: e8c1a4d7b293
Revises: b9d2f6a1c475
Create Date: 2026-12-27 00:00:00.000000

``lettersource`` holds one row for each journal page a margin note's letter was
shown, so deleting that page or making it Intimate can remove the letter too.
Ids only, all of them cascading: a row means nothing without its account, its
margin note and its page.

Purely additive, with **no backfill**: a letter written before this revision
was shown no earlier page. ``downgrade`` drops the table and touches nothing
else.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e8c1a4d7b293"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b9d2f6a1c475"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "lettersource"


def _reference(column: str, target: str) -> sa.Column[int]:
    """A required id that takes this row with it when what it names is deleted."""
    return sa.Column(
        column, sa.Integer(), sa.ForeignKey(target, ondelete="CASCADE"), nullable=False
    )


def upgrade() -> None:
    """Create the table and its indexes."""
    op.create_table(
        _TABLE,
        sa.Column("id", sa.Integer(), primary_key=True),
        _reference("user_id", "user.id"),
        _reference("marginalia_id", "marginalia.id"),
        _reference("journal_entry_id", "journalentry.id"),
    )
    op.create_index(
        "ix_lettersource_marginalia_entry_unique",
        _TABLE,
        ["marginalia_id", "journal_entry_id"],
        unique=True,
    )
    op.create_index("ix_lettersource_journal_entry_id", _TABLE, ["journal_entry_id"])
    op.create_index("ix_lettersource_user_id", _TABLE, ["user_id"])


def downgrade() -> None:
    """Drop the table; every letter and page survives."""
    op.drop_table(_TABLE)
