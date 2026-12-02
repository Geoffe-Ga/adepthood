"""The press that ends a bulk upload, and the run it starts (#3773).

``batch_id`` names one drain of a queue run: for the run's first drain it is
the ``upload_run`` id the client minted and sent with every document of it,
and for each later drain -- a "Try again" that landed more after the first was
pressed -- that id with ``-<n>`` appended, so the documents a retry landed get
a pass of their own (#3870) while its uploads keep sharing the run's
handshake. It carries the same pattern and bounds as
:data:`schemas.journal_upload.UPLOAD_RUN_PATTERN`. It names no database row:
runs are looked up by the caller's own account *and* this id, so another
account's batch id reads as a batch never pressed, never as theirs.

``landed`` is how many of the run's documents the client saw land. It decides
nothing about the pass -- the vault classifies whatever it holds -- and is kept
on the run as the client's own account of the batch. A press that landed
nothing is refused: there is nothing new for a pass to weave in.
"""

from __future__ import annotations

from datetime import datetime
from typing import Final

from pydantic import BaseModel, Field

from models.vault_bulk_import_run import BulkImportRunState, BulkImportStopReason
from schemas.journal_upload import (
    MAX_UPLOAD_RUN_LENGTH,
    MIN_UPLOAD_RUN_LENGTH,
    UPLOAD_RUN_PATTERN,
)
from services.bulk_import_notice import BulkImportNoticeOutcome

#: The fewest documents a press may report: one, or there is nothing to settle.
MIN_BULK_IMPORT_LANDED: Final[int] = 1
#: A ceiling on the client's count, so the stored integer stays a count of
#: documents somebody could have uploaded rather than whatever a caller sends.
MAX_BULK_IMPORT_LANDED: Final[int] = 100_000


class BulkImportCompleteRequest(BaseModel):
    """One drained upload run: its id, and how many of its documents landed."""

    batch_id: str = Field(
        min_length=MIN_UPLOAD_RUN_LENGTH,
        max_length=MAX_UPLOAD_RUN_LENGTH,
        pattern=UPLOAD_RUN_PATTERN,
        description=(
            "The drain's id: the run's upload_run id for its first drain, "
            "that id suffixed -<n> for each later drain of it."
        ),
    )
    landed: int = Field(
        ge=MIN_BULK_IMPORT_LANDED,
        le=MAX_BULK_IMPORT_LANDED,
        description="How many of the run's documents landed in the vault.",
    )


class BulkImportRunResponse(BaseModel):
    """One batch's vault pass, as the client follows it (``models.vault_bulk_import_run``).

    ``stop_reason`` is set only on a ``stopped`` run, and ``finished_at`` on
    every run that is neither ``queued`` nor ``running``. ``pass_settled`` is
    set only on a ``completed`` run: true when every stage of its pass
    completed, false when any did not (#3867), and null on a run completed
    before that was recorded. Per-stage outcomes live on the pipeline's own
    rows, which the vault dashboard reads.
    """

    batch_id: str
    state: BulkImportRunState
    stop_reason: BulkImportStopReason | None = None
    landed: int = Field(ge=0)
    pass_settled: bool | None = None
    started_at: datetime
    finished_at: datetime | None = None


class BulkImportCompleteResponse(BaseModel):
    """The batch's run, or ``null`` for a batch this account never pressed."""

    run: BulkImportRunResponse | None = None


class BulkImportNoticeResponse(BaseModel):
    """One finished upload run's notice (#3878): counts and dates, never a document.

    ``outcome`` is ``done`` when every stage of the run's pass completed and
    ``stopped`` otherwise. ``sent_at`` is when the run was pressed, the day the
    writer sent it; ``finished_at`` when its pass ended.
    """

    batch_id: str
    outcome: BulkImportNoticeOutcome
    landed: int = Field(ge=0)
    sent_at: datetime
    finished_at: datetime


class BulkImportNoticeListResponse(BaseModel):
    """The caller's notices not yet set aside, newest first."""

    notices: list[BulkImportNoticeResponse]


class BulkImportNoticeDismissRequest(BaseModel):
    """Set aside the notices the writer was shown: every one left at or before ``through``."""

    through: datetime = Field(
        description=(
            "The newest finished_at among the notices shown; a notice left after it stays waiting."
        ),
    )
