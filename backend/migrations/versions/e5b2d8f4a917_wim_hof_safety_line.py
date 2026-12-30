"""Give the seeded Wim Hof practice the Course's safety warning (#3072).

Revision ID: e5b2d8f4a917
Revises: f1c6a8e3d2b9
Create Date: 2026-12-30 00:00:00.000000

Data only, no schema change. The preset seeder inserts what is missing and never
rewrites a row, so a database seeded before this keeps instructions that lead a
person through breath-holds without saying where not to do them.

Only the app's own row (no submitter) still holding the exact old words is
updated. A practice somebody made or saved as their own, or a catalog row edited
since, is not touched. Both texts are frozen here rather than imported, so this
step always does what it did the day it was written.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e5b2d8f4a917"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "f1c6a8e3d2b9"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_STAGE_NUMBER = 5
_NAME = "Wim Hof method"

_BREATHS = (
    "Take 30-40 deep, full breaths in through the nose or mouth, exhaling "
    "passively. After the final exhale, hold without breath until the "
    "natural urge returns; then inhale fully and hold for 15 seconds. "
)
_ROUNDS = "Repeat three rounds, then rest in the stillness that follows."

_WITHOUT_WARNING = _BREATHS + _ROUNDS
_WITH_WARNING = (
    "Sit comfortably on a cushion or lie on your back. This breathing can "
    "cause lightheadedness, tingling in the extremities, or—rarely—temporary "
    "loss of motor control. For this reason, you must NOT practice in water, "
    "while standing, or anywhere you could injure yourself if you lose "
    "consciousness. "
    + _BREATHS
    + "Ease off and breathe normally if you feel lightheaded; resume only when it passes. "
    + _ROUNDS
)

_practice = sa.table(
    "practice",
    sa.column("stage_number", sa.Integer),
    sa.column("name", sa.String),
    sa.column("instructions", sa.String),
    sa.column("submitted_by_user_id", sa.Integer),
)


def _reword(old: str, new: str) -> None:
    """Swap ``old`` for ``new`` on the app's own row, if it still reads exactly ``old``."""
    op.execute(
        _practice.update()
        .where(
            _practice.c.submitted_by_user_id.is_(None),
            _practice.c.stage_number == _STAGE_NUMBER,
            _practice.c.name == _NAME,
            _practice.c.instructions == old,
        )
        .values(instructions=new)
    )


def upgrade() -> None:
    """Add the warning, and the line that says when to ease off."""
    _reword(_WITHOUT_WARNING, _WITH_WARNING)


def downgrade() -> None:
    """Put the seeded text back as it was."""
    _reword(_WITH_WARNING, _WITHOUT_WARNING)
