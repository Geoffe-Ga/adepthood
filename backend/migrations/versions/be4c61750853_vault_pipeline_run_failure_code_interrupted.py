"""Record ``interrupted``: a job a restarted vault abandoned (#3995).

Revision ID: be4c61750853
Revises: c8ef15bb879e
Create Date: 2026-12-11 00:00:00.000000

Creek 0.56 names a durable job its restarted worker abandoned ``interrupted``.
It is transient: the pass is resubmitted after the lost-job cooldown, and a run
that spends its attempts on it is recorded ``failed`` with that reason.
``failure_code`` is a ``VARCHAR(32)`` guarded by a literal CHECK, last written
by ``c4e8a2f6b9d1``; it is dropped and recreated with the new member, inside
``batch_alter_table`` so SQLite rebuilds the table once.

The literals are frozen here rather than imported from ``src``, so this revision
means the same thing forever; they match the model's derived CHECK.

``downgrade`` clears every ``interrupted`` reason before narrowing the CHECK
back; the rows stay ``failed`` with no reason, which is what an older build
records for the same failure.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "be4c61750853"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "c8ef15bb879e"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_CHECK = "ck_vaultpipelinerun_failure_code_valid"
_INTERRUPTED = "interrupted"

# Frozen at this revision (mirrors domain.creek_vault.VaultJobFailureCode).
_PREVIOUS_CODES = ("request_key_rejected", "busy", "inference_unavailable")
_WIDENED_CODES = (*_PREVIOUS_CODES, _INTERRUPTED)


def _check_clause(codes: Sequence[str]) -> str:
    """The CHECK body admitting ``codes`` on a failed row, and no code elsewhere."""
    quoted = ", ".join(f"'{code}'" for code in codes)
    return f"failure_code IS NULL OR (outcome = 'failed' AND failure_code IN ({quoted}))"


def _replace_check(codes: Sequence[str]) -> None:
    """Drop and recreate the failure-code CHECK over ``codes``."""
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.create_check_constraint(_CHECK, _check_clause(codes))


def upgrade() -> None:
    """Admit ``interrupted`` on a failed row."""
    _replace_check(_WIDENED_CODES)


def downgrade() -> None:
    """Forget every ``interrupted`` reason (the runs stay failed), then narrow."""
    op.execute(
        sa.text(
            "UPDATE vaultpipelinerun SET failure_code = NULL WHERE failure_code = :code"
        ).bindparams(code=_INTERRUPTED)
    )
    _replace_check(_PREVIOUS_CODES)
