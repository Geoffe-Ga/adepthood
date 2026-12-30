"""An upload a busy vault kept to file later, awaiting its job's end (#4006).

From Creek 0.59 a busy vault answers an upload ``202 staged`` with a job id
instead of refusing it. The document is not landed yet, so it earns no receipt
(:mod:`models.upload_receipt`); this row is the pending record instead, and the
recovery loop (:mod:`services.staged_uploads`) polls its job until it ends. A
job that succeeds turns the row into the receipt a synchronous upload would have
written; any end deletes the row.

**Names and ids, never content** -- the same columns a receipt keeps, so the
receipt can be written from the row alone, plus the vault's opaque job id. The
row is erased with the account, and is carried in the data export like the
receipt it stands in for.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Final

from sqlalchemy import Column, DateTime, Index
from sqlmodel import Field, SQLModel

#: The widths :class:`~models.upload_receipt.UploadReceipt` keeps, and a UUID's.
_FILENAME_WIDTH: Final = 255
_BATCH_WIDTH: Final = 16
_EXTERNAL_ID_WIDTH: Final = 64
_UPLOAD_RUN_WIDTH: Final = 64
_JOB_ID_WIDTH: Final = 36

#: The pending rows oldest first, which is the order the recovery loop polls in.
STAGED_UPLOAD_SWEEP_INDEX: Final = "ix_stagedupload_created_at"


class StagedUpload(SQLModel, table=True):
    """One staged upload whose job has not ended yet."""

    __tablename__ = "stagedupload"
    __table_args__ = (Index(STAGED_UPLOAD_SWEEP_INDEX, "created_at"),)

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE", index=True)
    #: The writer's own name for the file, as on the receipt it becomes.
    filename: str = Field(max_length=_FILENAME_WIDTH)
    batch: str | None = Field(default=None, max_length=_BATCH_WIDTH)
    external_id: str = Field(max_length=_EXTERNAL_ID_WIDTH)
    upload_run: str | None = Field(default=None, max_length=_UPLOAD_RUN_WIDTH)
    #: The vault's opaque handle for the job, unique: one row per staged copy.
    job_id: str = Field(max_length=_JOB_ID_WIDTH, unique=True)
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
