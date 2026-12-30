"""Operator access to a writer's vault: the lifecycle, the note and the notices (#3887).

There is exactly one sanctioned way for anyone at Adepthood to read a writer's
vault content: a time-boxed, read-only operator grant (Creek contract 0.54).
Three tables hold it:

* ``vaultoperatorgrantevent`` -- the lifecycle, **append-only** in the database
  exactly as ``vaultaccessrow`` is (migration ``b6d1e8f3a2c7``): a grant is a
  sequence of events (``requested``, ``opened``, then one of ``ended``,
  ``declined``, ``revoked``), each a new row, never an edit. Content-free: an
  opaque grant id, the account, a closed reason, the requesting operator's id,
  the instants and the length asked for.
* ``vaultoperatorgrantnote`` -- the operator's free-text note, stored
  encrypted, shown to the owner verbatim, and never logged.
* ``vaultoperatorgrantnotice`` -- the owner's in-app notice of each request and
  each opening, written in the same transaction as the event it announces, so
  no grant opens without one.

``requester_id`` deliberately has no foreign key: an append-only row cannot be
rewritten when the operator's own account goes, and the id alone names nobody
once it has.
"""

from __future__ import annotations

import enum
from datetime import UTC, datetime

from sqlalchemy import CheckConstraint, Column, DateTime, Index
from sqlmodel import Field, SQLModel

from services.journal_encryption import EncryptedString

#: The width of an opaque grant id: ``g_`` and 32 hex characters.
GRANT_ID_WIDTH = 34

#: An opaque grant id, as Creek accepts it after ``operator-grant:``.
GRANT_ID_PATTERN = "^g_[0-9a-f]{32}$"

#: Width of the closed event and reason vocabularies.
_CLOSED_WORD_WIDTH = 32

#: The table name, shared with the migration and the erasure path.
VAULT_OPERATOR_GRANT_EVENT_TABLE = "vaultoperatorgrantevent"


class GrantEventKind(enum.StrEnum):
    """One step of a grant's lifecycle."""

    REQUESTED = "requested"
    OPENED = "opened"
    ENDED = "ended"
    DECLINED = "declined"
    REVOKED = "revoked"


def _quoted(values: tuple[str, ...]) -> str:
    return ", ".join(f"'{value}'" for value in values)


_EVENTS = tuple(kind.value for kind in GrantEventKind)
_REASONS = ("owner_requested_support", "security_incident", "owner_data_recovery")


def _instant(*, nullable: bool) -> Column[datetime]:
    """A timezone-aware instant column."""
    return Column(DateTime(timezone=True), nullable=nullable)


class VaultOperatorGrantEvent(SQLModel, table=True):
    """One step in one operator grant's lifecycle; never edited, only followed."""

    __tablename__ = VAULT_OPERATOR_GRANT_EVENT_TABLE
    __table_args__ = (
        CheckConstraint(f"event IN ({_quoted(_EVENTS)})", name="ck_vaultoperatorgrantevent_event"),
        CheckConstraint(
            f"reason IN ({_quoted(_REASONS)})", name="ck_vaultoperatorgrantevent_reason"
        ),
        Index("ix_vaultoperatorgrantevent_user_grant", "user_id", "grant_id"),
        Index("ix_vaultoperatorgrantevent_grant_event", "grant_id", "event", unique=True),
    )

    id: int | None = Field(default=None, primary_key=True)
    grant_id: str = Field(max_length=GRANT_ID_WIDTH)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    event: str = Field(max_length=_CLOSED_WORD_WIDTH)
    reason: str = Field(max_length=_CLOSED_WORD_WIDTH)
    requester_id: int | None = None
    hours: int = Field(ge=1)
    at: datetime = Field(sa_column=_instant(nullable=False))
    opens_at: datetime | None = Field(default=None, sa_column=_instant(nullable=True))
    ends_at: datetime | None = Field(default=None, sa_column=_instant(nullable=True))


class VaultOperatorGrantNote(SQLModel, table=True):
    """The operator's note to the owner on one request, encrypted at rest."""

    __tablename__ = "vaultoperatorgrantnote"

    id: int | None = Field(default=None, primary_key=True)
    grant_id: str = Field(max_length=GRANT_ID_WIDTH, unique=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    note: str = Field(sa_column=Column(EncryptedString(), nullable=False))


class VaultOperatorGrantNotice(SQLModel, table=True):
    """One in-app notice to the owner: a grant was requested, or opened."""

    __tablename__ = "vaultoperatorgrantnotice"
    __table_args__ = (Index("ix_vaultoperatorgrantnotice_user_grant", "user_id", "grant_id"),)

    id: int | None = Field(default=None, primary_key=True)
    grant_id: str = Field(max_length=GRANT_ID_WIDTH)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    event: str = Field(max_length=_CLOSED_WORD_WIDTH)
    emailed: bool = False
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC), sa_column=_instant(nullable=False)
    )
