"""Journal, Prompts and Map get on/off flags beside the depth rings (#4017).

Revision ID: ddd68fb82743
Revises: e1dfa6a8feb7
Create Date: 2026-12-16 12:00:00.000000

The first-login screen and Settings let a user show or hide each of the six
primary screens. Habits, Practice and Course already had ring flags; this adds
``enable_journal``, ``enable_prompts`` and ``enable_map`` to
``userdepthpreferences``. Each is ``NOT NULL`` with a server default of on, so
every row an older build wrote reads all three screens on and nobody loses a
screen at deploy. Inside ``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops the three columns; an older build never read them.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "ddd68fb82743"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e1dfa6a8feb7"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "userdepthpreferences"
_COLUMNS = ("enable_journal", "enable_prompts", "enable_map")
#: Matches the model's ``server_default``, keeping ``alembic check`` drift-free.
_ENABLED_SERVER_DEFAULT = "1"


def upgrade() -> None:
    """Add the three screen flags, on for every existing and future row."""
    with op.batch_alter_table(_TABLE) as batch_op:
        for column in _COLUMNS:
            batch_op.add_column(
                sa.Column(
                    column,
                    sa.Boolean(),
                    nullable=False,
                    server_default=_ENABLED_SERVER_DEFAULT,
                )
            )


def downgrade() -> None:
    """Drop the three screen flags."""
    with op.batch_alter_table(_TABLE) as batch_op:
        for column in reversed(_COLUMNS):
            batch_op.drop_column(column)
