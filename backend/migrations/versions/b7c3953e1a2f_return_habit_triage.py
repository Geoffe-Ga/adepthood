"""Habit triage on entering the Return: lock, let go, re-score on resume (#3953).

Revision ID: b7c3953e1a2f
Revises: a16be9a1652d
Create Date: 2026-12-04 00:00:00.000000

Three changes, one feature:

* ``habit.archived_at`` -- "let go completely" is a soft archive. The row and
  its history stay; the habit leaves the list and the schedule.
* ``mettareturnarc.triage_answered_at`` / ``triage_deferred_at`` -- the answer
  (or a "not now") is stored per arc, so no device asks the same arc twice.
* ``mettareturnhabitrescore`` -- habits marked to be re-weighed when the
  Return ends.

The per-user habit-name unique index becomes partial (``WHERE archived_at IS
NULL``) so a let-go habit's name is free for a new one. ``downgrade`` restores
the full index; it first renames any archived habit whose name a live habit
now holds, since archived rows are kept, never deleted.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b7c3953e1a2f"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "a16be9a1652d"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAME_INDEX = "ix_habit_user_lower_name_unique"
_RESCORE = "mettareturnhabitrescore"
_RESCORE_OWNER_INDEX = "ix_metta_return_habit_rescore_user_id"


def _create_name_index(where: str) -> None:
    """(Re)create the per-user, case- and space-insensitive habit-name index."""
    op.execute(f'CREATE UNIQUE INDEX "{_NAME_INDEX}" ON habit (user_id, lower(trim(name))){where}')


def upgrade() -> None:
    """Add the archive stamp, the arc's triage stamps and the re-score marks."""
    op.add_column("habit", sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True))
    for column in ("triage_answered_at", "triage_deferred_at"):
        op.add_column(
            "mettareturnarc", sa.Column(column, sa.DateTime(timezone=True), nullable=True)
        )
    op.create_table(
        _RESCORE,
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("arc_id", sa.Integer(), nullable=False),
        sa.Column("habit_id", sa.Integer(), nullable=False),
        sa.Column("marked_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("settled_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["arc_id"], ["mettareturnarc.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["habit_id"], ["habit.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("arc_id", "habit_id", name="uq_metta_return_habit_rescore_arc_habit"),
    )
    op.create_index(_RESCORE_OWNER_INDEX, _RESCORE, ["user_id"])
    op.execute(f'DROP INDEX IF EXISTS "{_NAME_INDEX}"')
    _create_name_index(" WHERE archived_at IS NULL")


def downgrade() -> None:
    """Restore the full name index, then drop the triage columns and marks."""
    # An archived habit may now share another habit's name; suffix its id so the
    # full index can be rebuilt without deleting history.
    op.execute(
        """
        UPDATE habit SET name = substr(name, 1, 240) || ' (' || id || ')'
        WHERE archived_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM habit other
            WHERE other.user_id = habit.user_id
              AND other.id != habit.id
              AND lower(trim(other.name)) = lower(trim(habit.name))
        )
        """
    )
    op.drop_index(_RESCORE_OWNER_INDEX, table_name=_RESCORE)
    op.drop_table(_RESCORE)
    with op.batch_alter_table("mettareturnarc") as batch_op:
        batch_op.drop_column("triage_deferred_at")
        batch_op.drop_column("triage_answered_at")
    # Drop the name index around the habit rebuild: SQLite's batch copy cannot
    # carry an expression index, so it is recreated once the column is gone.
    op.execute(f'DROP INDEX IF EXISTS "{_NAME_INDEX}"')
    with op.batch_alter_table("habit") as batch_op:
        batch_op.drop_column("archived_at")
    _create_name_index("")
