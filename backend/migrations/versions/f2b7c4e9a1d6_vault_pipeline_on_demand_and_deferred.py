"""An owner-pressed pass and a held-back stage: ``on_demand`` and ``deferred``.

Revision ID: f2b7c4e9a1d6
Revises: d94d894e18f8
Create Date: 2026-11-28 00:00:00.000000

Two vocabulary widenings, one feature ("Try to fix now" on the Corpus dashboard).

**``on_demand`` as a pipeline trigger.** ``POST /vault/pipeline/run`` records
the whole-ladder pass an owner presses under its own name.
``vaultpipelinerun.trigger``, ``vaultpipelinerun.follow_up_trigger`` and
``vaultpipelinefollowup.trigger`` are ``VARCHAR(20)`` columns guarded by
literal CHECKs (last written by ``e6a1d3b9c5f2``); each is recreated with the
new member.

**``deferred`` as a run outcome.** The ladder now holds a stage back rather
than sending it into a vault that would answer ``busy``, or into eddies and
threads over an embedding cache this pass never warmed. Such a row opened no
socket, so it carries no attempt: the ``attempt_count`` CHECK widens from
"only ``queued`` has zero attempts" to "only ``queued`` and ``deferred`` do".

The CHECK SQL is frozen here rather than imported from ``src``, so this revision
means the same thing forever; it matches the models' derived CHECKs. Each table
is altered inside ``batch_alter_table`` so SQLite rebuilds it once.
``downgrade`` re-scopes every ``on_demand`` stamp to ``bulk_import`` -- the same
window-free whole ladder an older build understands -- and deletes the
``deferred`` rows, which record only that nothing was sent, before narrowing.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f2b7c4e9a1d6"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "d94d894e18f8"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_RUN_TABLE = "vaultpipelinerun"
_FOLLOW_UP_TABLE = "vaultpipelinefollowup"
_RUN_TRIGGER_CHECK = "ck_vaultpipelinerun_trigger_valid"
_RUN_FOLLOW_UP_CHECK = "ck_vaultpipelinerun_follow_up_trigger_valid"
_FOLLOW_UP_CHECK = "ck_vaultpipelinefollowup_trigger_valid"
_OUTCOME_CHECK = "ck_vaultpipelinerun_outcome_valid"
_ATTEMPT_CHECK = "ck_vaultpipelinerun_attempt_count_range"

_ON_DEMAND = "on_demand"
_BULK = "bulk_import"
_DEFERRED = "deferred"

_PREVIOUS_TRIGGERS = "'journal_write', 'document_import', 'bulk_import'"
_WIDENED_TRIGGERS = "'journal_write', 'document_import', 'bulk_import', 'on_demand'"

_PREVIOUS_OUTCOMES = (
    "outcome IN ('queued', 'attempted', 'completed', 'incomplete', 'failed', 'ambiguous')"
)
_WIDENED_OUTCOMES = (
    "outcome IN ('queued', 'attempted', 'completed', 'incomplete', 'failed', 'ambiguous',"
    " 'deferred')"
)
_PREVIOUS_ATTEMPTS = (
    "(outcome = 'queued' AND attempt_count = 0) OR (outcome != 'queued' AND attempt_count >= 1)"
)
_WIDENED_ATTEMPTS = (
    "(outcome IN ('queued', 'deferred') AND attempt_count = 0) OR "
    "(outcome NOT IN ('queued', 'deferred') AND attempt_count >= 1)"
)


def _replace_checks(*, triggers: str, outcomes: str, attempts: str) -> None:
    """Drop and recreate the trigger, outcome and attempt CHECKs over the given vocabulary."""
    with op.batch_alter_table(_RUN_TABLE) as batch_op:
        for name in (_RUN_TRIGGER_CHECK, _RUN_FOLLOW_UP_CHECK, _OUTCOME_CHECK, _ATTEMPT_CHECK):
            batch_op.drop_constraint(name, type_="check")
        batch_op.create_check_constraint(
            _RUN_TRIGGER_CHECK, f"trigger IS NULL OR trigger IN ({triggers})"
        )
        batch_op.create_check_constraint(
            _RUN_FOLLOW_UP_CHECK,
            f"follow_up_trigger IS NULL OR follow_up_trigger IN ({triggers})",
        )
        batch_op.create_check_constraint(_OUTCOME_CHECK, outcomes)
        batch_op.create_check_constraint(_ATTEMPT_CHECK, attempts)
    with op.batch_alter_table(_FOLLOW_UP_TABLE) as batch_op:
        batch_op.drop_constraint(_FOLLOW_UP_CHECK, type_="check")
        batch_op.create_check_constraint(_FOLLOW_UP_CHECK, f"trigger IN ({triggers})")


def upgrade() -> None:
    """Admit ``on_demand`` as a trigger and ``deferred`` as an unattempted outcome."""
    _replace_checks(
        triggers=_WIDENED_TRIGGERS, outcomes=_WIDENED_OUTCOMES, attempts=_WIDENED_ATTEMPTS
    )


def downgrade() -> None:
    """Re-scope owner passes as bulk passes, drop held-back rows, narrow the CHECKs."""
    op.execute(
        sa.text("DELETE FROM vaultpipelinerun WHERE outcome = :deferred").bindparams(
            deferred=_DEFERRED
        )
    )
    for statement in (
        "UPDATE vaultpipelinerun SET trigger = :bulk WHERE trigger = :on_demand",
        "UPDATE vaultpipelinerun SET follow_up_trigger = :bulk"
        " WHERE follow_up_trigger = :on_demand",
        "UPDATE vaultpipelinefollowup SET trigger = :bulk WHERE trigger = :on_demand",
    ):
        op.execute(sa.text(statement).bindparams(bulk=_BULK, on_demand=_ON_DEMAND))
    _replace_checks(
        triggers=_PREVIOUS_TRIGGERS, outcomes=_PREVIOUS_OUTCOMES, attempts=_PREVIOUS_ATTEMPTS
    )
