"""Keep a bulk run's pass floor, and whether its pass settled (#3867).

Revision ID: b5d2f8a4c7e3
Revises: d1fbab4e990e
Create Date: 2026-11-30 20:00:00.000000

A bulk upload's run used to read ``completed`` as soon as the driver's
in-process wait returned, which it did at once whenever the pass was another
worker's, and the app said that as "settled". The driver now waits on the
pipeline rows themselves and records what it found, in two nullable columns on
``vaultbulkimportrun`` (see ``models.vault_bulk_import_run``):

* ``pass_floor_id`` -- the ``vaultpipelinerun`` id at and below which no row
  belongs to this run's pass, read when the pass was handed on, so a driver
  that resumes the run judges the same rows;
* ``pass_settled`` -- whether every stage of that pass completed. Set on a
  ``completed`` run alone; a CHECK keeps it ``NULL`` on every other state.

Every row written before this revision reads ``NULL`` for both: unjudged, which
the app says as not settled. The CHECK literal is frozen here rather than
imported from ``src``, so this revision means the same thing forever; it matches
the model's. Inside ``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops the CHECK and both columns; every run stays as it was
otherwise, and an older build never read either.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b5d2f8a4c7e3"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "d1fbab4e990e"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultbulkimportrun"
_FLOOR = "pass_floor_id"
_SETTLED = "pass_settled"
_CHECK = "ck_vaultbulkimportrun_pass_settled_valid"
_CHECK_CLAUSE = "pass_settled IS NULL OR state = 'completed'"


def upgrade() -> None:
    """Add the floor and the verdict, and the CHECK that keeps a verdict on a completed run."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_FLOOR, sa.Integer(), nullable=True))
        batch_op.add_column(sa.Column(_SETTLED, sa.Boolean(), nullable=True))
        batch_op.create_check_constraint(_CHECK, _CHECK_CLAUSE)


def downgrade() -> None:
    """Drop the CHECK, then both columns."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.drop_column(_SETTLED)
        batch_op.drop_column(_FLOOR)
