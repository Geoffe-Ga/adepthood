"""Keep which praxis pages were shown beside a journal entry (#4210).

Revision ID: c4b9e6d2f718
Revises: d7e1a4c92b36
Create Date: 2026-12-30 12:00:00.000000

A reflection names the writer's praxis pages that go with an entry. They were in
that one answer and nowhere else, so they were gone when the entry was reopened.
``praxis_shown`` keeps a mark for each, encrypted, never a title or an excerpt.

**No backfill.** Nobody noted which pages an older reflection showed, so older
entries stay ``NULL``: none noted.

``downgrade`` drops the column; every entry stays, and the pages themselves live
in the writer's vault either way.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c4b9e6d2f718"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "d7e1a4c92b36"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "journalentry"
_COLUMN = "praxis_shown"


def upgrade() -> None:
    """Add the marks; older entries hold ``NULL``, which is "none noted"."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.Text(), nullable=True))


def downgrade() -> None:
    """Drop the marks and keep every entry."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
