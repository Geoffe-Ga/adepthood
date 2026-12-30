"""A receipt keeps the upload run its document came in (#3810).

Revision ID: e1dfa6a8feb7
Revises: b7c3953e1a2f
Create Date: 2026-12-10 22:00:00.000000

A bulk upload's one vault pass is started by the client's press of
``POST /corpus/import/complete``, which never comes once the tab is closed.
So ``uploadreceipt`` gains a nullable ``upload_run`` -- the client's opaque run
id, the one a press names as ``batch_id`` -- and a partial index over the
receipts that carry one, by ``created_at``, which the recovery loop's sweep
reads on every tick to find a run that went quiet and was never pressed
(``services.upload_run_sweep``).

Every receipt written before this revision reads ``NULL``, so no earlier run is
ever swept. Inside ``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops the index and the column; an older build never read either.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e1dfa6a8feb7"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b7c3953e1a2f"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "uploadreceipt"
_COLUMN = "upload_run"
#: The client's ``upload_run`` schema bound, frozen as written.
_WIDTH = 64
_INDEX = "ix_uploadreceipt_upload_run_created_at"
_CONDITION = "upload_run IS NOT NULL"


def upgrade() -> None:
    """Add the run id and the sweep's index over the receipts that carry one."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.String(length=_WIDTH), nullable=True))
    op.create_index(
        _INDEX,
        _TABLE,
        ["created_at"],
        postgresql_where=sa.text(_CONDITION),
        sqlite_where=sa.text(_CONDITION),
    )


def downgrade() -> None:
    """Drop the index, then the column."""
    op.drop_index(_INDEX, table_name=_TABLE)
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
