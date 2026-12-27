"""Which of the writer's own pages a letter was read beside.

A letter remembers: it may retell what an earlier page says, in any words. So
that deleting that page, or making it Intimate, takes every retelling with it,
each kept letter records the journal pages it was shown (#4179). Ids only; the
page and the letter each hold their own words.
"""

from __future__ import annotations

from sqlalchemy import Index
from sqlmodel import Field, SQLModel


class LetterSource(SQLModel, table=True):
    """One journal page one margin note's letter was read beside."""

    __tablename__ = "lettersource"
    __table_args__ = (
        Index(
            "ix_lettersource_marginalia_entry_unique",
            "marginalia_id",
            "journal_entry_id",
            unique=True,
        ),
        Index("ix_lettersource_journal_entry_id", "journal_entry_id"),
        Index("ix_lettersource_user_id", "user_id"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    marginalia_id: int = Field(foreign_key="marginalia.id", ondelete="CASCADE")
    journal_entry_id: int = Field(foreign_key="journalentry.id", ondelete="CASCADE")
