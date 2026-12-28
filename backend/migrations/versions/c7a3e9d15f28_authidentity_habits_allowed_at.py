"""Let a Workshop link hold its owner's yes to Habit Goblin (#4185, ADR 0017).

Revision ID: c7a3e9d15f28
Revises: e8c1a4d7b293
Create Date: 2026-12-28 00:00:00.000000

One nullable column with no default and no backfill: linking an account before
this shipped said who somebody was and allowed nothing, so every existing link
stays null. Dropping it on downgrade takes every yes back, which is the safe way
to lose one.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c7a3e9d15f28"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e8c1a4d7b293"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "authidentity"
_COLUMN = "habits_allowed_at"


def upgrade() -> None:
    """Add the column; nobody has allowed anything yet."""
    op.add_column(_TABLE, sa.Column(_COLUMN, sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    """Drop the column, and with it every permission given."""
    op.drop_column(_TABLE, _COLUMN)
