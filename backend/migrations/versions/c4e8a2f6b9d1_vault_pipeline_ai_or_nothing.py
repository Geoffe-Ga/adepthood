"""AI or nothing: record ``inference_unavailable``, and leave no ``temporal`` row going.

Revision ID: c4e8a2f6b9d1
Revises: a7c3e9d15b42
Create Date: 2026-11-30 00:00:00.000000

Adepthood's side of Creek-Vault#2155 (#3817). Two changes to ``vaultpipelinerun``:

**A new reason.** A pass no model could run is recorded ``failed`` with
``inference_unavailable`` (Creek-Vault#2152's code, and what adepthood records
for a classification a keyword sort answered). ``failure_code`` is a
``VARCHAR(32)`` guarded by a literal CHECK, last written by ``166523efc36e``;
it is dropped and recreated with the new member, inside ``batch_alter_table``
so SQLite rebuilds the table once.

**No ``temporal`` row left going.** ``temporal`` is no longer a rung of the
ladder: Creek's stage scored pairs by rule and wrote nothing. Nothing is
deleted and the ``stage`` CHECK keeps admitting the word, so every finished
``temporal`` row stays exactly as it is. A row an older build left in flight
would never be answered, though, and would read as a pass still going for
ever. Each is closed with the outcome that already means what happened to it:
``queued`` (never sent) becomes ``deferred``, and ``attempted`` (sent, never
answered) becomes ``ambiguous``. Both let go of any lease.

The literals are frozen here rather than imported from ``src``, so this revision
means the same thing forever; they match the model's derived CHECK.

``downgrade`` clears every ``inference_unavailable`` reason before narrowing the
CHECK back; the rows stay ``failed`` with no reason, which is what an older
build records for the same failure. The closed ``temporal`` rows stay closed:
which of them had been going is not kept, and an older build that wants the
stage again simply runs it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "c4e8a2f6b9d1"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "a7c3e9d15b42"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_CHECK = "ck_vaultpipelinerun_failure_code_valid"
_INFERENCE_UNAVAILABLE = "inference_unavailable"
_RETIRED_STAGE = "temporal"

# Frozen at this revision (mirrors domain.creek_vault.VaultJobFailureCode).
_PREVIOUS_CODES = ("request_key_rejected", "busy")
_WIDENED_CODES = (*_PREVIOUS_CODES, _INFERENCE_UNAVAILABLE)

# What each in-flight outcome is closed as: unsent stays unsent, sent stays unknown.
_CLOSED_AS = (("queued", "deferred"), ("attempted", "ambiguous"))

_CLOSE = sa.text(
    "UPDATE vaultpipelinerun SET outcome = :closed, resume_claim_id = NULL,"
    " resume_claimed_at = NULL WHERE stage = :stage AND outcome = :going"
)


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
    """Close every ``temporal`` row left going, then admit ``inference_unavailable``."""
    for going, closed in _CLOSED_AS:
        op.execute(_CLOSE.bindparams(closed=closed, stage=_RETIRED_STAGE, going=going))
    _replace_check(_WIDENED_CODES)


def downgrade() -> None:
    """Forget every ``inference_unavailable`` reason (the runs stay failed), then narrow."""
    op.execute(
        sa.text(
            "UPDATE vaultpipelinerun SET failure_code = NULL WHERE failure_code = :code"
        ).bindparams(code=_INFERENCE_UNAVAILABLE)
    )
    _replace_check(_PREVIOUS_CODES)
