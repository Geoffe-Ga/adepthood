"""Hold the highest stage the Course had open at a reset on ``stageprogress``.

Revision ID: 4d8b2f6e1a93
Revises: ddd68fb82743
Create Date: 2026-12-22 00:00:00.000000

A reset kept the Course open through ``highest_stage_reached``, the highest
stage the person ENTERED. The calendar opens stages they never entered, and
those were shut again by the reset (issue #3753). ``course_held_through`` is the
highest stage the Course had open when a reset last held it; the Course reads
the further of the two, and ``highest_drip_day`` describes that stage.

``upgrade`` adds it NOT NULL with a temporary ``server_default='1'`` and
backfills:

- every row starts from its own ``highest_stage_reached``, which is what the
  Course held until now;
- a row whose closed passes reached further -- ``programpass.reached_stage`` is
  measured by the calendar, so it names the stages a reset shut -- is raised to
  the furthest of them. How far that stage had dripped was never recorded, so
  its full length is held: the Course must not take back reading the person had.

It then drops the server default (the model owns the default, keeping
``alembic check`` drift-free) and installs a CHECK pinning the value ``>= 1``,
mirroring the model's ``__table_args__``.

``downgrade`` drops both. ``highest_drip_day`` goes back to describing
``highest_stage_reached``, so a row holding a later stage has the whole of the
entered mark held instead: it was fully open below the later one.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "4d8b2f6e1a93"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "ddd68fb82743"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "stageprogress"
_COLUMN = "course_held_through"
_CHECK = "ck_stageprogress_course_held_through_positive"
_CONDITION = "course_held_through >= 1"
# Days each stage lasts, in stage order. Inlined so the migration stays
# self-contained: equals ``domain.constants.STAGE_DURATIONS_DAYS``.
_STAGE_DURATIONS_DAYS = (21, 21, 21, 21, 21, 21, 21, 21, 42, 42)


def _stage_length(stage_number: int) -> int:
    """Days ``stage_number`` lasts, clamped to the ten stages."""
    index = min(max(stage_number, 1), len(_STAGE_DURATIONS_DAYS)) - 1
    return _STAGE_DURATIONS_DAYS[index]


def _backfill(bind: sa.Connection) -> None:
    """Start from the entered mark, then restore the stages a reset shut."""
    bind.execute(sa.text("UPDATE stageprogress SET course_held_through = highest_stage_reached"))
    rows = (
        bind.execute(
            sa.text(
                "SELECT stageprogress.id AS id, MAX(programpass.reached_stage) AS reached"
                " FROM stageprogress"
                " JOIN programpass ON programpass.user_id = stageprogress.user_id"
                " WHERE programpass.reached_stage > stageprogress.highest_stage_reached"
                " GROUP BY stageprogress.id"
            )
        )
        .mappings()
        .all()
    )
    for row in rows:
        bind.execute(
            sa.text(
                "UPDATE stageprogress SET course_held_through = :stage, highest_drip_day = :day"
                " WHERE id = :id"
            ),
            {"stage": row["reached"], "day": _stage_length(row["reached"]), "id": row["id"]},
        )


def _hold_the_entered_mark_whole(bind: sa.Connection) -> None:
    """Point ``highest_drip_day`` back at the entered mark before the later one goes."""
    rows = (
        bind.execute(
            sa.text(
                "SELECT id, highest_stage_reached FROM stageprogress"
                " WHERE course_held_through > highest_stage_reached"
            )
        )
        .mappings()
        .all()
    )
    for row in rows:
        bind.execute(
            sa.text("UPDATE stageprogress SET highest_drip_day = :day WHERE id = :id"),
            {"day": _stage_length(row["highest_stage_reached"]), "id": row["id"]},
        )


def upgrade() -> None:
    """Add ``course_held_through`` (NOT NULL, backfilled) and its CHECK."""
    op.add_column(
        _TABLE,
        sa.Column(_COLUMN, sa.Integer(), nullable=False, server_default="1"),
    )
    _backfill(op.get_bind())
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.alter_column(
            _COLUMN, existing_type=sa.Integer(), existing_nullable=False, server_default=None
        )
        batch_op.create_check_constraint(_CHECK, _CONDITION)


def downgrade() -> None:
    """Drop the CHECK and the column; the Course then holds entered stages only."""
    _hold_the_entered_mark_whole(op.get_bind())
    with op.batch_alter_table(_TABLE) as batch_op:
        batch_op.drop_constraint(_CHECK, type_="check")
        batch_op.drop_column(_COLUMN)
