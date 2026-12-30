"""One finished daily Metta sit inside a Return arc (#3951).

The Return's daily practice is a timed loving-kindness sit on the current week's
focus. A ``MettaReturnSit`` row remembers that the person finished one on a given
day in their own time zone, so the arc can show whether today's sit is done.
Nothing here is a streak or a score: a missed day writes nothing and costs
nothing, and no stage progress is read or written.

At most one row per arc per local day: the ``(arc_id, sat_on)`` unique
constraint makes a second finished sit the same day an idempotent no-op.
"""

from datetime import date, datetime

from sqlalchemy import Column, Date, DateTime, Index, UniqueConstraint
from sqlmodel import Field, SQLModel


class MettaReturnSit(SQLModel, table=True):
    """A finished sit on one local day of one Return arc.

    ``sat_on`` is the day the sit ended, in the person's own time zone.
    ``minutes`` is the whole minutes between ``started_at`` and ``ended_at``,
    derived on the server rather than trusted from the client.
    """

    __table_args__ = (
        UniqueConstraint("arc_id", "sat_on", name="uq_metta_return_sit_arc_day"),
        Index("ix_metta_return_sit_user_id", "user_id"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    arc_id: int = Field(foreign_key="mettareturnarc.id", ondelete="CASCADE")
    sat_on: date = Field(sa_column=Column(Date(), nullable=False))
    started_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    ended_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    minutes: int
