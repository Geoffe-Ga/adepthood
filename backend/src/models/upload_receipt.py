"""A receipt for each document an account sent to its vault: where it went, how it settled.

``POST /corpus/import`` answers a vault upload with ``destination``,
``vault_status`` and ``vault_ref``, and until #3775 nothing kept them: the
answer was rendered once and forgotten, so "did my files land?" had no answer
after the request that asked. One row here is written for every import that
reached the vault branch and settled -- landed or not -- and ``GET /vault/pipeline``
reads them back newest first.

**Names and refs, never content.** ``filename`` is the name the writer gave the
file and ``batch`` a digest of the folder import's namespace -- enough to
group one import's receipts together without keeping the folder's name, which
the import path treats as private and never logs; ``external_id``
is the digest adepthood addressed the upload by (:func:`
services.creek_vault_upload.upload_external_id`), which is how a receipt is
matched to the stages Creek reports for that upload; ``vault_ref`` is Creek's
opaque handle; ``upload_run`` is the client's opaque id for the upload run the
document came in, so a run whose client went away can still be given its pass
(#3810). No byte of the document is stored, and an Intimate document --
which never leaves adepthood -- earns no receipt at all.

The receipt is the account's own record of what it sent, so it is carried in the
data export and erased with the account (``domain.data_export`` and
``domain.account_deletion``).
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Final

from sqlalchemy import CheckConstraint, Column, DateTime, Index, text
from sqlmodel import Field, SQLModel

from domain.corpus_import import ImportDestination
from domain.creek_vault import VaultUploadStatus

# Widths: the request schema's own filename bound, the batch digest's fixed length
# (``services.upload_receipts.BATCH_DIGEST_CHARS``), the digest id's prefix plus
# 32 hex characters with headroom, and Creek's published external id bound for
# the vault's opaque ref. The two vocabularies get the
# ``corpusconsentevent`` convention rather than today's longest member.
_FILENAME_WIDTH = 255
_BATCH_WIDTH = 16
_EXTERNAL_ID_WIDTH = 64
_VAULT_REF_WIDTH = 512
_VOCABULARY_WIDTH = 32
#: The client's ``upload_run`` id, whose schema caps it at 64 characters -- the
#: width ``vaultbulkimportrun.batch_id`` keeps it at, since a run's press names it.
_UPLOAD_RUN_WIDTH = 64


#: Outcomes that are not yet an answer, so no receipt is kept for them. A busy
#: vault (#3770) kept nothing, and an unresponsive one (#3852) never answered:
#: in both cases the client sends the same document again after the wait named.
#: A name conflict (#3869) kept nothing either, and waits on the writer's
#: choice; its receipt would also sit under the identity of the different
#: document that still holds the name. A receipt per wait would list one file
#: several times, and the resend that lands is the one worth keeping. A staged
#: upload (#4006) is pending: its receipt is written when its job succeeds
#: (:mod:`services.staged_uploads`), never before.
UNSETTLED_VAULT_STATUSES: Final = frozenset(
    {
        VaultUploadStatus.VAULT_BUSY,
        VaultUploadStatus.VAULT_UNRESPONSIVE,
        VaultUploadStatus.NAME_CONFLICT,
        VaultUploadStatus.STAGED,
    }
)

#: Every status a receipt may carry, in the enum's order: each settled outcome,
#: ``unsupported_source`` (#3771) included -- resending is refused the same way,
#: so it is as final as ``accepted``. The table's CHECK admits exactly these, and
#: the migration that deploys it freezes the same tuple
#: (``tests/test_upload_receipt_vocabulary.py`` holds the three together).
RECEIPT_VAULT_STATUSES: Final = tuple(
    status.value for status in VaultUploadStatus if status not in UNSETTLED_VAULT_STATUSES
)


#: The account's receipts in id order: both reads of the table walk it -- the
#: paged list, newest first before a cursor, and the whole-account totals,
#: which take each document's newest receipt from it (#3883).
ACCOUNT_RECEIPTS_INDEX: Final = "ix_uploadreceipt_user_id_id"

#: The receipts of upload runs by when they were written, for the recovery
#: loop's sweep (#3810), which reads only the recent ones on every tick. Partial,
#: so a document sent on its own costs the index nothing.
UPLOAD_RUN_SWEEP_INDEX: Final = "ix_uploadreceipt_upload_run_created_at"

#: The rows :data:`UPLOAD_RUN_SWEEP_INDEX` covers.
UPLOAD_RUN_CONDITION: Final = "upload_run IS NOT NULL"


def _quoted(values: tuple[str, ...]) -> str:
    """Render enum values as the quoted SQL literal list a CHECK reads."""
    return ", ".join(f"'{value}'" for value in values)


class UploadReceipt(SQLModel, table=True):
    """One settled vault import: what was sent, how it settled, and its ref."""

    __tablename__ = "uploadreceipt"

    # Both reads are "this account's receipts" -- newest first before a cursor,
    # or every one for the totals -- so the composite carries the filter and
    # the ordering key; ``user_id`` gets no index of its own because the
    # composite serves it as a prefix.
    __table_args__ = (
        Index(ACCOUNT_RECEIPTS_INDEX, "user_id", "id"),
        Index(
            UPLOAD_RUN_SWEEP_INDEX,
            "created_at",
            postgresql_where=text(UPLOAD_RUN_CONDITION),
            sqlite_where=text(UPLOAD_RUN_CONDITION),
        ),
        CheckConstraint(
            f"destination IN ({_quoted(tuple(d.value for d in ImportDestination))})",
            name="ck_uploadreceipt_destination_valid",
        ),
        CheckConstraint(
            f"vault_status IN ({_quoted(RECEIPT_VAULT_STATUSES)})",
            name="ck_uploadreceipt_vault_status_valid",
        ),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", ondelete="CASCADE")
    #: The writer's own name for the file. Stored in the clear and classified as
    #: user-authored (``tests/test_column_classification.py``), like a habit's
    #: name: encrypting it is an owner decision that moves the privacy copy too.
    filename: str = Field(max_length=_FILENAME_WIDTH)
    batch: str | None = Field(default=None, max_length=_BATCH_WIDTH)
    external_id: str = Field(max_length=_EXTERNAL_ID_WIDTH)
    vault_ref: str | None = Field(default=None, max_length=_VAULT_REF_WIDTH)
    destination: str = Field(max_length=_VOCABULARY_WIDTH)
    vault_status: str = Field(max_length=_VOCABULARY_WIDTH)
    #: The client's opaque id for the upload run the document was sent in, or
    #: ``None`` for a document sent on its own (#3810). It lets the server tell
    #: which runs exist and which went quiet without their press.
    upload_run: str | None = Field(default=None, max_length=_UPLOAD_RUN_WIDTH)
    created_at: datetime = Field(
        default_factory=lambda: datetime.now(UTC),
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
