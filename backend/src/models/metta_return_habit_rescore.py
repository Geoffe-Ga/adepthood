"""A habit marked during the Return's triage to be re-weighed when it ends (#3953).

Entering the Return asks what each unlocked habit should do. "Re-score on
resume" changes nothing now: it leaves a ``MettaReturnHabitRescore`` row so that,
once the Return completes or relaunches at Beige, the client opens the energy
re-score and the re-order for just those habits. :attr:`settled_at` is stamped
when that re-score has run, so the pending marks are exactly the rows where it is
null.

A mark outlives its arc on purpose: it waits for the end of the Return, and the
arc is closed by then. A ``(arc_id, habit_id)`` unique constraint keeps a repeat
answer in one arc from duplicating it; an owner index keeps "this person's
pending marks" a range scan.
"""

from datetime import datetime

from sqlalchemy import Column, DateTime, Index, UniqueConstraint
from sqlmodel import Field, SQLModel


class MettaReturnHabitRescore(SQLModel, table=True):
    """One habit's re-score-on-resume mark within a single Return arc."""

    __table_args__ = (
        UniqueConstraint(
            "arc_id",
            "habit_id",
            name="uq_metta_return_habit_rescore_arc_habit",
        ),
        Index("ix_metta_return_habit_rescore_user_id", "user_id"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    arc_id: int = Field(foreign_key="mettareturnarc.id", ondelete="CASCADE")
    habit_id: int = Field(foreign_key="habit.id", ondelete="CASCADE")
    marked_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    settled_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
