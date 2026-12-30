"""The ladder's voice rung: ``voice`` as a pipeline stage (#3816).

Revision ID: b3d9f1e7a5c2
Revises: a323db973038
Create Date: 2026-12-22 00:00:00.000000

The vault pipeline drives Creek's ``POST /v1/voice-profiles`` (Creek-Vault#2153,
model-judged from 0.50) as its own rung, recorded on ``vaultpipelinerun`` like
every other. ``vaultpipelinerun.stage`` is a ``VARCHAR(20)`` guarded by the
literal CHECK ``ck_vaultpipelinerun_stage_valid`` (last written by
``d8f3a2c1b4e6``); it is recreated with ``voice`` appended, every word it ever
admitted kept, so no stored row is rewritten.

The CHECK SQL is frozen here rather than imported from ``src``, so this revision
means the same thing forever; it matches the model's derived CHECK. Inside
``batch_alter_table`` so SQLite rebuilds the table once. ``downgrade`` deletes
the voice rows, which an older build could neither read nor answer, then
narrows the CHECK -- as ``d8f3a2c1b4e6`` did for ``embeddings``.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b3d9f1e7a5c2"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "a323db973038"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "vaultpipelinerun"
_CHECK = "ck_vaultpipelinerun_stage_valid"
_VOICE = "voice"

# Frozen at this revision (mirrors models.vault_pipeline_run.STORED_STAGES).
_PREVIOUS_STAGES = ("classify", "temporal", "embeddings", "eddies", "threads")
_WIDENED_STAGES = (*_PREVIOUS_STAGES, _VOICE)


def _replace_check(stages: Sequence[str]) -> None:
    """Drop and recreate the stage CHECK over ``stages``."""
    quoted = ", ".join(f"'{stage}'" for stage in stages)
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.create_check_constraint(_CHECK, f"stage IN ({quoted})")


def upgrade() -> None:
    """Admit ``voice`` as a stage."""
    _replace_check(_WIDENED_STAGES)


def downgrade() -> None:
    """Delete every voice row an older build could not read, then narrow the CHECK."""
    op.execute(
        sa.text("DELETE FROM vaultpipelinerun WHERE stage = :stage").bindparams(stage=_VOICE)
    )
    _replace_check(_PREVIOUS_STAGES)
