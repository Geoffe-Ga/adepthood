"""When each account's vault access log is owed a copy, and when it last had one (#4151).

One row per account whose vault has been reached. A managed vault stops itself
after five quiet minutes and is woken by any request, so the recovery loop may
not ask a vault whether there is anything to copy: it copies only when this
table says something reached the vault since the last copy
(:mod:`services.vault_access_due`).

Content-free: an account id, instants and a count. Which vault it is, and what
was called, are not recorded here.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Column, DateTime
from sqlmodel import Field, SQLModel


class VaultAccessCopy(SQLModel, table=True):
    """One account's place in the access-log copy: owed or not, and by when.

    Attributes:
        due_by: The latest a copy waits for the vault to go quiet; ``NULL`` when
            none is owed, which is where every idle vault's row rests.
        reached_until: The latest instant a call is known to have reached the
            vault, or may still, so a copy that began before it is not the last.
        in_call_until: Until when a call seen in progress is presumed to be, so
            no copy starts beside it.
        retry_at: When a copy the vault did not answer may be tried again.
        settled_at: When the last finished copy began. A contact at or before
            it is already in the copy.
        claimed_until: The lease of the worker taking the copy now.
        attempts: Copies in a row the vault did not answer.
    """

    __tablename__ = "vaultaccesscopy"

    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE", primary_key=True)
    due_by: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True, index=True)
    )
    reached_until: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    in_call_until: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    retry_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    settled_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    claimed_until: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    attempts: int = Field(default=0, ge=0)
