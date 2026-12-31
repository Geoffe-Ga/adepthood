"""Note which text of an entry was already checked for completed habits (#4160).

Revision ID: f3c8b5d17e42
Revises: d7e1a4c92b36
Create Date: 2026-12-31 00:00:00.000000

Finishing an entry checks it for the habits and practices it says were done, and
each check spends one model call. ``completions_checked_version`` holds the
``content_version`` a check has read, so the same words are asked about once.

**No backfill.** No older check noted what it read, so every row stays ``NULL``,
"never checked": the next Finish of an older entry checks it, and never offers a
habit that entry has already offered. ``downgrade`` drops the column.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f3c8b5d17e42"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "d7e1a4c92b36"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "journalentry"
_COLUMN = "completions_checked_version"


def upgrade() -> None:
    """Add the note; existing rows hold ``NULL``, which is "never checked"."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.Integer(), nullable=True))


def downgrade() -> None:
    """Drop the note and keep every row."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
