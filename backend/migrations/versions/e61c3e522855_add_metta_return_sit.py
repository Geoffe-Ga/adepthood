"""add mettareturnsit table for finished daily Return sits (#3951).

Revision ID: e61c3e522855
Revises: b6d1e8f3a2c7
Create Date: 2026-12-04 00:00:00.000000

Purely additive: ``upgrade`` creates the ``mettareturnsit`` table (one row per
finished sit per arc per local day) with its cascading owner and arc foreign
keys, the ``(arc_id, sat_on)`` unique constraint that makes a second sit the
same day idempotent, and the owner index. ``downgrade`` drops the index then the
table. No ``ALTER`` / ``DROP`` against existing tables.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e61c3e522855"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b6d1e8f3a2c7"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create the ``mettareturnsit`` table and its owner index."""
    op.create_table(
        "mettareturnsit",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("arc_id", sa.Integer(), nullable=False),
        sa.Column("sat_on", sa.Date(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("minutes", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["arc_id"], ["mettareturnarc.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("arc_id", "sat_on", name="uq_metta_return_sit_arc_day"),
    )
    op.create_index("ix_metta_return_sit_user_id", "mettareturnsit", ["user_id"])


def downgrade() -> None:
    """Drop the ``mettareturnsit`` owner index then the table."""
    op.drop_index("ix_metta_return_sit_user_id", table_name="mettareturnsit")
    op.drop_table("mettareturnsit")
