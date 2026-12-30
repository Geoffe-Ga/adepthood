"""Keep the past note a margin note draws on beside it.

Revision ID: c7e2a9f41b60
Revises: b3d9f1e7a5c2
Create Date: 2026-12-24 00:00:00.000000

Creek contract 0.63 (Creek-Vault#2288) names the writer's own earlier note a
margin note draws on. Two nullable columns on ``marginalia``:

* ``past_note`` -- its title, day, relation and quoted words as JSON, stored as
  ``EncryptedString`` ciphertext (a plain ``TEXT`` column at the schema level,
  as ``note`` is);
* ``past_note_entry_id`` -- the journal entry that past note is, when it is one,
  indexed so deleting that page finds and clears every copy of its words.
  ``ON DELETE SET NULL``: the margin note belongs to another page and stays.

Purely additive, with **no backfill**: ``NULL`` means the note draws on none,
which is true of every note written before 0.63. ``downgrade`` drops both and
keeps every row. Wrapped in ``batch_alter_table`` so the SQLite round trip
rebuilds the table while Postgres emits plain ``ALTER TABLE``.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c7e2a9f41b60"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "b3d9f1e7a5c2"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "marginalia"
_ENTRY_ID = "past_note_entry_id"
_FOREIGN_KEY = "fk_marginalia_past_note_entry_id"
_INDEX = "ix_marginalia_past_note_entry_id"


def upgrade() -> None:
    """Add both nullable columns, the foreign key and its index."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column("past_note", sa.Text(), nullable=True))
        batch_op.add_column(sa.Column(_ENTRY_ID, sa.Integer(), nullable=True))
        batch_op.create_foreign_key(
            _FOREIGN_KEY, "journalentry", [_ENTRY_ID], ["id"], ondelete="SET NULL"
        )
        batch_op.create_index(_INDEX, [_ENTRY_ID])


def downgrade() -> None:
    """Drop the index, the foreign key and both columns; every note survives."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_index(_INDEX)
        batch_op.drop_constraint(_FOREIGN_KEY, type_="foreignkey")
        batch_op.drop_column(_ENTRY_ID)
        batch_op.drop_column("past_note")
