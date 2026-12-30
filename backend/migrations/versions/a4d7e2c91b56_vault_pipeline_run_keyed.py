"""Note on a vault pipeline row whether its pass carried the writer's own key (#4156).

Revision ID: a4d7e2c91b56
Revises: b8d4f1a6c3e7
Create Date: 2026-12-30 00:00:00.000000

"Your AI provider turned down your API key" is read from the newest settled pass
on a rung that spends the key. Most background passes run without a key, and one
of those used to clear the notice while the key was still refused. ``keyed`` says
which passes carried it, so the read can skip the rest.

**No backfill.** Nobody noted which older passes carried a key, so they stay
``NULL``, and the read counts a ``NULL`` row exactly as it did before this
revision: every existing notice, and every existing silence, reads the same the
moment after the upgrade.

Inside ``batch_alter_table`` like the table's other revisions. ``downgrade``
drops the column; every run row stays, and the older read counts them all again.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a4d7e2c91b56"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b8d4f1a6c3e7"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_COLUMN = "keyed"


def upgrade() -> None:
    """Add the note; older rows hold ``NULL``, which is "nobody noted it"."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.Boolean(), nullable=True))


def downgrade() -> None:
    """Drop the note and keep every row."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
