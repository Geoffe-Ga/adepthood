"""Let an account hold a link to a Workshop (Clerk) account (#4055, ADR 0016).

Revision ID: b9d2f6a1c475
Revises: e4b7d1c9a6f3
Create Date: 2026-12-26 00:00:00.000000

``authidentity.provider`` is a ``VARCHAR(16)`` guarded by a CHECK, not a
database enum, so nothing but that CHECK needs to move; ``e6f7a8b9c0d1`` last
wrote it. This revision drops and recreates it with ``clerk`` added, inside
``batch_alter_table`` so SQLite rebuilds the table once. No row is touched,
and the existing unique rule on ``(provider, subject)`` already ties one Clerk
user to one account. The literals are frozen here rather than imported from
``src``, so this revision means the same thing forever; they match the model's
derived CHECK.

``downgrade`` deletes the ``clerk`` links before narrowing the CHECK back. The
narrower table cannot hold them and there is no other provider they could
honestly be relabelled as. Each person still has the sign-in they had before
linking, and can link again after a later upgrade.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b9d2f6a1c475"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e4b7d1c9a6f3"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "authidentity"
_CHECK = "ck_authidentity_provider_valid"
_CLERK = "clerk"

# Frozen at this revision (mirrors models.auth_identity.AuthProvider).
_PREVIOUS_PROVIDERS = ("google", "apple")
_WIDENED_PROVIDERS = (*_PREVIOUS_PROVIDERS, _CLERK)


def _check_clause(providers: Sequence[str]) -> str:
    """The CHECK body admitting exactly ``providers``."""
    return "provider IN ({})".format(", ".join(f"'{provider}'" for provider in providers))


def _replace_check(providers: Sequence[str]) -> None:
    """Drop and recreate the provider CHECK over ``providers``."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.create_check_constraint(_CHECK, _check_clause(providers))


def upgrade() -> None:
    """Admit ``clerk`` as an identity provider."""
    _replace_check(_WIDENED_PROVIDERS)


def downgrade() -> None:
    """Delete every Workshop link, then narrow the CHECK."""
    op.execute(
        sa.text("DELETE FROM authidentity WHERE provider = :dropped").bindparams(dropped=_CLERK)
    )
    _replace_check(_PREVIOUS_PROVIDERS)
