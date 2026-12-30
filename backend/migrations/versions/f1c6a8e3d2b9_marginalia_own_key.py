"""Keep whose key the writer's vault spent on a margin note and its letter (#3062).

Revision ID: f1c6a8e3d2b9
Revises: a4d7e2c91b56
Create Date: 2026-12-30 00:00:00.000000

A reading or letter a managed vault writes with the writer's own key says so the
moment it lands, and stopped saying so on the next open because only the pass's
response carried it. Two nullable columns hold the vendor's name, never the key:

* ``source_own_key`` -- for the note;
* ``essay_own_key`` -- for its letter.

**No backfill.** Nobody recorded it for older rows, so they stay ``NULL``, which
is shown as nothing at all and never as "no key was used".

``downgrade`` drops the CHECKs and the columns; every note survives.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f1c6a8e3d2b9"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "a4d7e2c91b56"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "marginalia"
# Width and vocabulary, frozen at this revision (mirrored by models.marginalia).
_LENGTH = 20
FROZEN_VENDORS = ("anthropic", "openai")
_COLUMNS = ("source_own_key", "essay_own_key")


def _check_name(column: str) -> str:
    return f"ck_marginalia_{column}_valid"


def upgrade() -> None:
    """Add the two nullable columns, each with its vocabulary CHECK."""
    quoted = ", ".join(f"'{vendor}'" for vendor in FROZEN_VENDORS)
    with op.batch_alter_table(_TABLE) as batch_op:
        for column in _COLUMNS:
            batch_op.add_column(sa.Column(column, sa.String(length=_LENGTH), nullable=True))
            batch_op.create_check_constraint(
                _check_name(column), f"{column} IS NULL OR {column} IN ({quoted})"
            )


def downgrade() -> None:
    """Drop each CHECK, then its column; every note survives."""
    with op.batch_alter_table(_TABLE) as batch_op:
        for column in reversed(_COLUMNS):
            batch_op.drop_constraint(_check_name(column), type_="check")
            batch_op.drop_column(column)
