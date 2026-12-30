"""Keep how many fragments a classification pass raised to praxis.

Revision ID: d1fbab4e990e
Revises: c4e8a2f6b9d1
Create Date: 2026-11-30 12:00:00.000000

The Corpus dashboard says "Read for praxis" with the number of fragments a
classification pass marked (#3814). Creek publishes ``praxis_marked`` on every
classification answer; adepthood keeps it on the run row only when the vault
vouches it as the model's count, so the column is nullable and ``NULL`` on every
row written before it. A CHECK keeps it a count, on a classification row alone.

The literals are frozen here rather than imported from ``src``, so this revision
means the same thing forever; they match the model's derived CHECK. Inside
``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops the column and its CHECK; every run row stays as it was
otherwise, and an older build never read the count.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d1fbab4e990e"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c4e8a2f6b9d1"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_COLUMN = "praxis_marked"
_CHECK = "ck_vaultpipelinerun_praxis_marked_range"
_CHECK_CLAUSE = "praxis_marked IS NULL OR (stage = 'classify' AND praxis_marked >= 0)"


def upgrade() -> None:
    """Add the nullable praxis count and the CHECK that keeps it a classification count."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.Integer(), nullable=True))
        batch_op.create_check_constraint(_CHECK, _CHECK_CLAUSE)


def downgrade() -> None:
    """Drop the CHECK, then the count."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.drop_column(_COLUMN)
