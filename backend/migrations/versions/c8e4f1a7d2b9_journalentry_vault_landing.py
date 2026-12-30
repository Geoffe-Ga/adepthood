"""Remember a dialled journal ingest whose landing may still be in flight (#3905).

Revision ID: c8e4f1a7d2b9
Revises: b5d2f8a4c7e3
Create Date: 2026-12-02 12:00:00.000000

A journal save that outlasts its foreground budget hands its in-flight ingest to
an off-request continuation, which waits for the answer and then reconciles it
(adopt, resend, or withdraw again). A shutdown cancels that continuation and the
process exits, so the reconciliation would never run while Creek may still apply
the write after a withdrawal. Two nullable, content-free columns on
``journalentry`` (see ``models.journal_entry``) make the obligation durable:

* ``vault_landing_at`` -- stamped, under the entry's lock, before the dial, and
  cleared once the answer is reconciled; the recovery loop works a stamp older
  than its settle window;
* ``vault_landing_destination`` -- the opaque fingerprint of the vault that dial
  went to, which a confirmed withdrawal meanwhile cannot clear.

``ix_journalentry_vault_landing_at`` keeps the recovery loop's every-tick query
off a full scan. Every row written before this revision reads ``NULL`` for both:
no landing is in flight. Inside ``batch_alter_table`` so SQLite rebuilds the
table once.

``downgrade`` drops the index and both columns. A stamp left then is forgotten;
an older build never read it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c8e4f1a7d2b9"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b5d2f8a4c7e3"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "journalentry"
_AT = "vault_landing_at"
_DESTINATION = "vault_landing_destination"
_INDEX = "ix_journalentry_vault_landing_at"
#: ``models.journal_entry.VAULT_DESTINATION_WIDTH``, frozen here so this
#: revision means the same thing forever.
_DESTINATION_WIDTH = 32


def upgrade() -> None:
    """Add the stamp, its destination and the index the recovery loop reads."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_AT, sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(
            sa.Column(_DESTINATION, sa.String(length=_DESTINATION_WIDTH), nullable=True)
        )
        batch_op.create_index(_INDEX, [_AT])


def downgrade() -> None:
    """Drop the index, then both columns."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_index(_INDEX)
        batch_op.drop_column(_DESTINATION)
        batch_op.drop_column(_AT)
