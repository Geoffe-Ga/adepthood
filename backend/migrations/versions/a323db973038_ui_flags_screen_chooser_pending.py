"""Owe the screen chooser, once, to accounts that predate it (#4047 follow-up).

Revision ID: a323db973038
Revises: 4d8b2f6e1a93
Create Date: 2026-12-22 12:00:00.000000

#4047 (#4017) put the screen chooser inside the first-run welcome, so it
reaches only accounts that have not seen the welcome yet. Accounts that saw the
welcome before then are now offered the chooser once, on its own.

``useruiflags`` gains ``screen_chooser_pending``, ``NOT NULL`` with a server
default of off: a new account meets the chooser inside its welcome, so it owes
nothing. This revision sets it for the rows that owe it: the welcome already
seen, and no Journal, Prompts or Map flag off. Those three flags arrived with
#4047 defaulting on, so one that is off was switched off through its chooser or
Settings -- that account has already chosen. A ring flag (Habits, Practice,
Course) that is off may predate #4047 and says nothing about the new screens,
so it does not count.

``downgrade`` drops the column; an older build never read it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a323db973038"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "4d8b2f6e1a93"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "useruiflags"
_COLUMN = "screen_chooser_pending"
#: Matches the model's ``server_default``, keeping ``alembic check`` drift-free.
_DISABLED_SERVER_DEFAULT = "0"

_ui_flags = sa.table(
    _TABLE,
    sa.column("user_id", sa.Integer()),
    sa.column("has_seen_welcome", sa.Boolean()),
    sa.column(_COLUMN, sa.Boolean()),
)
_depth_preferences = sa.table(
    "userdepthpreferences",
    sa.column("user_id", sa.Integer()),
    sa.column("enable_journal", sa.Boolean()),
    sa.column("enable_prompts", sa.Boolean()),
    sa.column("enable_map", sa.Boolean()),
)


def upgrade() -> None:
    """Add the flag, set only for accounts that saw the welcome and never chose."""
    op.add_column(
        _TABLE,
        sa.Column(_COLUMN, sa.Boolean(), nullable=False, server_default=_DISABLED_SERVER_DEFAULT),
    )
    already_chose = sa.select(_depth_preferences.c.user_id).where(
        sa.or_(
            _depth_preferences.c.enable_journal.is_(sa.false()),
            _depth_preferences.c.enable_prompts.is_(sa.false()),
            _depth_preferences.c.enable_map.is_(sa.false()),
        )
    )
    op.execute(
        _ui_flags.update()
        .where(_ui_flags.c.has_seen_welcome.is_(sa.true()))
        .where(_ui_flags.c.user_id.not_in(already_chose))
        .values({_COLUMN: sa.true()})
    )


def downgrade() -> None:
    """Drop the flag."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_column(_COLUMN)
