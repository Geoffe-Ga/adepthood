"""The app's append-only copy of a vault's access log (#3886).

Each row is one row of the account's vault access log (Creek contract 0.53,
``GET /v1/access-log``), copied by the recovery loop only after the batch it came
in was checked to extend the chain already stored here
(:mod:`services.vault_access_ingest`). Together with the vault's own copy and
the head the writer's device remembers, it is one of three records no single
party can rewrite unnoticed once the writer has looked.

**Append-only in the database, not just in the code.** On Postgres the
migration revokes ``UPDATE``, ``DELETE`` and ``TRUNCATE`` on this table from the
application's role and installs a trigger that refuses every ``UPDATE`` and
every ``DELETE`` not made as the ``vault_access_eraser`` role, which account
deletion assumes for the one sanctioned removal
(:func:`services.vault_access_erasure.erase_vault_access_rows`).

**Content-free.** The published fields only -- a sequence number, an instant,
an audit stamp, a tool name, a closed outcome, whether the answer could carry
writing, the opaque session id the app asserted, an operator grant's closed
reason, and the chain's two digests (each a digest of these same fields, never
of content). ``destination`` is the opaque fingerprint of the vault the row
came from, so a reconnected vault starts its own chain instead of reading as a
broken one.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import Column, DateTime, Index
from sqlmodel import Field, SQLModel

from domain.vault_access_log import (
    ACCESS_CONSUMER_MAX_LENGTH,
    ACCESS_HASH_LENGTH,
    ACCESS_TOOL_MAX_LENGTH,
    ON_BEHALF_OF_MAX_LENGTH,
)
from models.journal_entry import VAULT_DESTINATION_WIDTH

#: Width of the closed ``outcome`` and ``operator_reason`` vocabularies.
_CLOSED_WORD_WIDTH = 32

#: The table name, shared with the migration and the erasure path.
VAULT_ACCESS_ROW_TABLE = "vaultaccessrow"


class VaultAccessRow(SQLModel, table=True):
    """One row of one account's vault access log, as the vault published it."""

    __tablename__ = VAULT_ACCESS_ROW_TABLE
    __table_args__ = (
        Index(
            "ix_vaultaccessrow_user_destination_seq",
            "user_id",
            "destination",
            "seq",
            unique=True,
        ),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    destination: str = Field(max_length=VAULT_DESTINATION_WIDTH)
    seq: int = Field(ge=1)
    at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    consumer: str = Field(max_length=ACCESS_CONSUMER_MAX_LENGTH)
    tool: str = Field(max_length=ACCESS_TOOL_MAX_LENGTH)
    outcome: str = Field(max_length=_CLOSED_WORD_WIDTH)
    returns_content: bool
    on_behalf_of: str | None = Field(default=None, max_length=ON_BEHALF_OF_MAX_LENGTH)
    operator_reason: str | None = Field(default=None, max_length=_CLOSED_WORD_WIDTH)
    prev: str = Field(max_length=ACCESS_HASH_LENGTH)
    hash: str = Field(max_length=ACCESS_HASH_LENGTH)
    copied_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class VaultAccessChainBreak(SQLModel, table=True):
    """A batch from the vault that did not extend the stored chain: nothing of it was kept.

    Content-free: the account, the vault's fingerprint, the stored head's
    ``seq`` the batch failed to continue, when it was found, and when a later
    pass found the vault's log continuing the copy again (``resolved_at``). One
    row per (account, vault, stored head), so a log that stays broken is
    recorded once and shown to its owner rather than counted every tick; the
    owner is shown it only while it is unresolved.
    """

    __tablename__ = "vaultaccesschainbreak"
    __table_args__ = (
        Index(
            "ix_vaultaccesschainbreak_user_destination_seq",
            "user_id",
            "destination",
            "stored_seq",
            unique=True,
        ),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    destination: str = Field(max_length=VAULT_DESTINATION_WIDTH)
    stored_seq: int = Field(ge=0)
    detected_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    resolved_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
