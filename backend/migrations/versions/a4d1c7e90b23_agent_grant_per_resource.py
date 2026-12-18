"""Let one agent hold a vault grant and a Habit Goblin grant for one account.

Revision ID: a4d1c7e90b23
Revises: c8ef15bb879e
Create Date: 2026-12-18 12:00:00.000000

``agent_grant`` was one row per (account, client): one agent, one standing
approval. ADR 0015 gives this authorization server a second kind of address,
Habit Goblin's, and Claude presents the same client id for every connector a
person adds. Under the old constraint, approving Habit Goblin would have
overwritten the audience of the same person's vault approval, and revoking
either would have ended both.

The uniqueness becomes (account, client, resource). The application keeps one
row per *kind* of address (a vault grant still follows the account's vault when
its address changes), which this constraint permits and does not by itself
enforce.

The literals are frozen here rather than imported from ``src``, so this
revision means the same thing forever. Inside ``batch_alter_table`` so SQLite
rebuilds the table once.

``downgrade`` restores one row per (account, client). Where an account holds
more than one grant for a client, the earliest is kept and the others are
deleted first; their refresh tokens go with them through the foreign key. That
is the safe direction: the agent asks the person again.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a4d1c7e90b23"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c8ef15bb879e"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "agent_grant"
_PER_CLIENT = "uq_agent_grant_user_client"
_PER_RESOURCE = "uq_agent_grant_user_client_resource"
_KEEP_THE_EARLIEST = (
    "DELETE FROM agent_grant WHERE id NOT IN "
    "(SELECT MIN(id) FROM agent_grant GROUP BY user_id, client_id)"
)


def upgrade() -> None:
    """Widen the uniqueness from (account, client) to (account, client, resource)."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_PER_CLIENT, type_="unique")
        batch_op.create_unique_constraint(_PER_RESOURCE, ["user_id", "client_id", "resource"])


def downgrade() -> None:
    """Keep each account's earliest grant per client, then narrow the uniqueness again."""
    op.execute(sa.text(_KEEP_THE_EARLIEST))
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_PER_RESOURCE, type_="unique")
        batch_op.create_unique_constraint(_PER_CLIENT, ["user_id", "client_id"])
