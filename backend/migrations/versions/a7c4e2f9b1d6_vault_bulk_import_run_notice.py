"""Leave one notice when a bulk run ends, and keep whether it was set aside (#3878).

Revision ID: a7c4e2f9b1d6
Revises: c3f9a1d7e5b2
Create Date: 2026-12-02 05:00:00.000000

A large upload takes the Corpus until tomorrow to work through, and the writer
is told they can close the app. The server leaves a notice when the run ends,
in two nullable columns on ``vaultbulkimportrun`` (see
``models.vault_bulk_import_run``):

* ``notice_at`` -- when the run's one notice was left, set in the same write
  that ends the run;
* ``notice_dismissed_at`` -- when the writer set it aside.

Every row written before this revision reads ``NULL`` for both, so a run that
ended earlier has no notice and the first deploy does not flood the list.
Inside ``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops both columns; an older build never read either.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a7c4e2f9b1d6"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c3f9a1d7e5b2"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultbulkimportrun"
_NOTICE = "notice_at"
_DISMISSED = "notice_dismissed_at"


def upgrade() -> None:
    """Add when the notice was left and when it was set aside."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_NOTICE, sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(sa.Column(_DISMISSED, sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    """Drop both columns."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_DISMISSED)
        batch_op.drop_column(_NOTICE)
