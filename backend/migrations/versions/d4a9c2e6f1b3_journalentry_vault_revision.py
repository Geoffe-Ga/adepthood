"""Count each journal entry's vault writes and withdrawals (Creek contract 0.52, #3917).

Revision ID: d4a9c2e6f1b3
Revises: a7c4e2f9b1d6
Create Date: 2026-12-02 18:00:00.000000

Creek 0.52 refuses a journal write at or below the revision the entry was last
written or withdrawn at, so a write whose answer adepthood lost can no longer
land after a later withdrawal. Adepthood keeps the counter it stamps those
requests with on ``journalentry`` (see ``models.journal_entry``):

* ``vault_revision`` -- raised by one under the entry's lock and committed
  before every dial that replicates or withdraws the entry. ``BIGINT``, because
  Creek accepts up to 2**53 - 1; ``NOT NULL`` with a server default of ``0``,
  which every row written before this revision reads: nothing revisioned has
  been sent for it, and its first send is revision 1.

Inside ``batch_alter_table`` so SQLite rebuilds the table once.

``downgrade`` drops the column. An older build sends no revision, which Creek
serves exactly as before; the tombstones Creek already holds stay, and a later
upgrade starts the counter at 0 again, so writes to an entry withdrawn at a
higher revision are refused until its counter passes that tombstone. Every
entry it could refuse was withdrawn, so that errs toward withholding.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d4a9c2e6f1b3"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "a7c4e2f9b1d6"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "journalentry"
_COLUMN = "vault_revision"


def upgrade() -> None:
    """Add the counter, zero for every existing row."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(
            sa.Column(_COLUMN, sa.BigInteger(), nullable=False, server_default=sa.text("0"))
        )


def downgrade() -> None:
    """Drop the counter."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
