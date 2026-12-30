"""Let a pass begin from a finished Return's relaunch (#3952).

Revision ID: c3a6c92a0ca9
Revises: e61c3e522855
Create Date: 2026-12-04 00:00:00.000000

Accepting the relaunch a finished Return offers begins the current cycle again
at Beige as a new pass, recorded with a new ``metta_return`` origin.

``origin`` is a ``VARCHAR(32)`` guarded by a CHECK, not a database enum, so
nothing but that CHECK needs to move. ``7c3e5a1d9b42`` wrote it as a literal
naming the four original origins; this revision drops and recreates it with
``metta_return`` added, inside ``batch_alter_table`` so SQLite rebuilds the
table once. The literals are frozen here rather than imported from ``src``, so
this revision means the same thing forever; they match the model's derived
CHECK.

``downgrade`` keeps every pass and relabels a ``metta_return`` one as
``begin_again`` before narrowing the CHECK back: both are a person choosing to
start over at stage 1 today, and a pass is history that is never deleted.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c3a6c92a0ca9"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "e61c3e522855"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "programpass"
_CHECK = "ck_programpass_origin_valid"
_METTA_RETURN = "metta_return"
_BEGIN_AGAIN = "begin_again"

# Frozen at this revision (mirrors models.program_pass.PassOrigin).
_PREVIOUS_ORIGINS = ("first_run", "rescaffold", _BEGIN_AGAIN, "backfill")
_WIDENED_ORIGINS = (*_PREVIOUS_ORIGINS, _METTA_RETURN)


def _check_clause(origins: Sequence[str]) -> str:
    """The CHECK body admitting exactly ``origins``."""
    return "origin IN ({})".format(", ".join(f"'{origin}'" for origin in origins))


def _replace_check(origins: Sequence[str]) -> None:
    """Drop and recreate the origin CHECK over ``origins``."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.create_check_constraint(_CHECK, _check_clause(origins))


def upgrade() -> None:
    """Admit ``metta_return`` as a pass origin."""
    _replace_check(_WIDENED_ORIGINS)


def downgrade() -> None:
    """Relabel every Return-opened pass as a begin-again, then narrow the CHECK."""
    op.execute(
        sa.text("UPDATE programpass SET origin = :kept WHERE origin = :dropped").bindparams(
            kept=_BEGIN_AGAIN, dropped=_METTA_RETURN
        )
    )
    _replace_check(_PREVIOUS_ORIGINS)
