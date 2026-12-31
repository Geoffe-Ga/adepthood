"""Remember when an account last signed out everywhere (ADR 0016).

Revision ID: a6d3c9e1f582
Revises: c4b9e6d2f718
Create Date: 2026-12-31 00:00:00.000000

One nullable column with no default and no backfill, so nobody is signed out by
the deploy. Dropping it on downgrade forgets the moment: a token cancelled this
way and not yet expired works again, so prefer rolling forward.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a6d3c9e1f582"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c4b9e6d2f718"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "user"
_COLUMN = "signed_out_everywhere_at"


def upgrade() -> None:
    """Add the column; nobody has signed out everywhere yet."""
    op.add_column(_TABLE, sa.Column(_COLUMN, sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    """Drop the column, and with it every sign-out it recorded."""
    op.drop_column(_TABLE, _COLUMN)
