"""Record which version of an entry's text its vault last ingested (#3881).

Revision ID: c3f9a1d7e5b2
Revises: c8e4f1a7d2b9
Create Date: 2026-12-01 20:00:00.000000

A journal entry's vault copy used to be "current" whenever it had a
``vault_ref``, so an edit whose re-send failed left the vault holding the old
text with nothing recording it. Two columns on ``journalentry`` (see
``models.journal_entry``) make the gap durable:

* ``content_version`` -- bumped each time the entry's text or tier changes;
  ``1`` for every row that exists today (``NOT NULL``, server default ``1``);
* ``vault_ingested_version`` -- the ``content_version`` the vault last ingested;
  ``NULL`` until a send lands.

An entry is owed a send when it has no ``vault_ref`` or its ingested version is
behind its current one (or unrecorded). A row that already has a ``vault_ref``
is backfilled as ingested at version ``1``: its copy is taken to be current, so
the deploy does not re-send every replicated entry at once to vaults that shed
load under a burst (#3856). A copy that went stale before this revision is not
detected; editing the entry again, or a Sort, re-sends it. Inside
``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops both columns; an older build never read either.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c3f9a1d7e5b2"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c8e4f1a7d2b9"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "journalentry"
_CONTENT_VERSION = "content_version"
_INGESTED_VERSION = "vault_ingested_version"
#: A copy that already exists is taken as current: ingested at version 1.
_BACKFILL = (
    "UPDATE journalentry SET vault_ingested_version = content_version WHERE vault_ref IS NOT NULL"
)


def upgrade() -> None:
    """Add the entry's text version and the version its vault last ingested; backfill copies."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(
            sa.Column(_CONTENT_VERSION, sa.Integer(), nullable=False, server_default="1")
        )
        batch_op.add_column(sa.Column(_INGESTED_VERSION, sa.Integer(), nullable=True))
    op.execute(_BACKFILL)


def downgrade() -> None:
    """Drop both columns."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_INGESTED_VERSION)
        batch_op.drop_column(_CONTENT_VERSION)
