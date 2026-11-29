"""One pressed stage: ``on_demand_stage`` as a pipeline trigger.

Revision ID: a7c3e9d15b42
Revises: f2b7c4e9a1d6
Create Date: 2026-11-29 00:00:00.000000

The Corpus dashboard's stage table gives each row its own "Retry" or
"Complete". ``POST /vault/pipeline/stages/{stage}/run`` records the one stage
that press runs under its own scope, ``on_demand_stage``, so a stage a person
asked for alone is never climbed past as if they had asked for the whole
ladder.

``vaultpipelinerun.trigger``, ``vaultpipelinerun.follow_up_trigger`` and
``vaultpipelinefollowup.trigger`` are ``VARCHAR(20)`` columns guarded by
literal CHECKs (last written by ``f2b7c4e9a1d6``); each is recreated with the
new member.

The CHECK SQL is frozen here rather than imported from ``src``, so this revision
means the same thing forever; it matches the models' derived CHECKs. Each table
is altered inside ``batch_alter_table`` so SQLite rebuilds it once.
``downgrade`` re-scopes every ``on_demand_stage`` stamp to ``journal_write``,
the shallowest scope an older build understands, so a single stage is never
deepened into a whole ladder by going back a revision.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a7c3e9d15b42"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "f2b7c4e9a1d6"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_RUN_TABLE = "vaultpipelinerun"
_FOLLOW_UP_TABLE = "vaultpipelinefollowup"
_RUN_TRIGGER_CHECK = "ck_vaultpipelinerun_trigger_valid"
_RUN_FOLLOW_UP_CHECK = "ck_vaultpipelinerun_follow_up_trigger_valid"
_FOLLOW_UP_CHECK = "ck_vaultpipelinefollowup_trigger_valid"

_ON_DEMAND_STAGE = "on_demand_stage"
_JOURNAL = "journal_write"

_PREVIOUS_TRIGGERS = "'journal_write', 'document_import', 'bulk_import', 'on_demand'"
_WIDENED_TRIGGERS = (
    "'journal_write', 'document_import', 'bulk_import', 'on_demand', 'on_demand_stage'"
)


def _replace_checks(triggers: str) -> None:
    """Drop and recreate the three trigger CHECKs over the given vocabulary."""
    with op.batch_alter_table(_RUN_TABLE) as batch_op:
        for name in (_RUN_TRIGGER_CHECK, _RUN_FOLLOW_UP_CHECK):
            batch_op.drop_constraint(name, type_="check")
        batch_op.create_check_constraint(
            _RUN_TRIGGER_CHECK, f"trigger IS NULL OR trigger IN ({triggers})"
        )
        batch_op.create_check_constraint(
            _RUN_FOLLOW_UP_CHECK,
            f"follow_up_trigger IS NULL OR follow_up_trigger IN ({triggers})",
        )
    with op.batch_alter_table(_FOLLOW_UP_TABLE) as batch_op:
        batch_op.drop_constraint(_FOLLOW_UP_CHECK, type_="check")
        batch_op.create_check_constraint(_FOLLOW_UP_CHECK, f"trigger IN ({triggers})")


def upgrade() -> None:
    """Admit ``on_demand_stage`` as a trigger on all three columns."""
    _replace_checks(_WIDENED_TRIGGERS)


def downgrade() -> None:
    """Re-scope single-stage stamps to the shallowest older scope, then narrow the CHECKs."""
    for statement in (
        "UPDATE vaultpipelinerun SET trigger = :journal WHERE trigger = :stage",
        "UPDATE vaultpipelinerun SET follow_up_trigger = :journal WHERE follow_up_trigger = :stage",
        "UPDATE vaultpipelinefollowup SET trigger = :journal WHERE trigger = :stage",
    ):
        op.execute(sa.text(statement).bindparams(journal=_JOURNAL, stage=_ON_DEMAND_STAGE))
    _replace_checks(_PREVIOUS_TRIGGERS)
