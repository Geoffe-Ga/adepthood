"""When each vault's access log is owed a copy (#4151).

Revision ID: e4b7d1c9a6f3
Revises: c7e2a9f41b60
Create Date: 2026-12-24 05:00:00.000000

One content-free table, ``vaultaccesscopy``, one row per account (see
``models.vault_access_copy``). The recovery loop used to read every vault's
access log on every tick, which kept idle vaults awake; it now copies a log only
when this table says something reached that vault since the last copy.

Purely additive, with **no backfill**: the loop this replaces copied every log
within a tick of the deploy, so nothing is owed when the table is created, and
the next call that reaches a vault writes its row. ``downgrade`` drops the
table; the rows already copied are in ``vaultaccessrow`` and are not touched.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e4b7d1c9a6f3"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c7e2a9f41b60"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultaccesscopy"
_DUE_INDEX = "ix_vaultaccesscopy_due_by"


def upgrade() -> None:
    """Create the table and the index the loop finds owed rows by."""
    op.create_table(
        _TABLE,
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("due_by", sa.DateTime(timezone=True), nullable=True),
        sa.Column("reached_until", sa.DateTime(timezone=True), nullable=False),
        sa.Column("in_call_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("retry_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("settled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("claimed_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("user_id"),
    )
    op.create_index(_DUE_INDEX, _TABLE, ["due_by"])


def downgrade() -> None:
    """Drop the table and its index."""
    op.drop_index(_DUE_INDEX, table_name=_TABLE)
    op.drop_table(_TABLE)
