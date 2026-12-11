"""Give every vault pipeline row a time the pass tick advances it at.

Revision ID: c8ef15bb879e
Revises: e1dfa6a8feb7
Create Date: 2026-12-10 12:00:00.000000

A vault pass is advanced one bounded step at a time from its durable row (#3879)
rather than by one long-lived task in whichever web worker took the request.
``next_check_at`` is when a tick, in any worker, next reads the row's job,
resubmits it after a cooldown, or submits it if it is queued. It is nullable:
``NULL`` is a row no tick has been handed yet, which is every row written
before this revision. A partial index serves the tick's one read, active rows
that have a check time.

``admission_unanswered`` is the one fact a run's retries used to carry in
memory between attempts: an admission went unanswered, so the vault may have
landed it, and a run that spends its attempts must close ``ambiguous``. It
defaults false, which is what every older row was.

The literals are frozen here rather than imported from ``src``, so this
revision means the same thing forever. Inside ``batch_alter_table`` so SQLite
rebuilds the table once.

``downgrade`` drops the index and both columns; every run row stays.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c8ef15bb879e"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e1dfa6a8feb7"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_NEXT_CHECK = "next_check_at"
_UNANSWERED = "admission_unanswered"
_INDEX = "ix_vaultpipelinerun_due_next_check_at"
_DUE_ROW_CONDITION = "outcome IN ('queued', 'attempted') AND next_check_at IS NOT NULL"


def upgrade() -> None:
    """Add the check time, the doubt flag, and the index over due-able rows."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.add_column(sa.Column(_NEXT_CHECK, sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(
            sa.Column(_UNANSWERED, sa.Boolean(), nullable=False, server_default=sa.false())
        )
    op.create_index(
        _INDEX,
        _TABLE,
        [_NEXT_CHECK],
        unique=False,
        postgresql_where=sa.text(_DUE_ROW_CONDITION),
        sqlite_where=sa.text(_DUE_ROW_CONDITION),
    )


def downgrade() -> None:
    """Drop the index, then both columns."""
    op.drop_index(_INDEX, table_name=_TABLE)
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_UNANSWERED)
        batch_op.drop_column(_NEXT_CHECK)
