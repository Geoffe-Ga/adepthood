"""Keep a pending row for each upload a busy vault staged (#4006).

Revision ID: ee40ad2b921e
Revises: be4c61750853
Create Date: 2026-12-11 12:00:00.000000

From Creek 0.59 a busy vault answers an upload ``202 staged`` with a job id.
The document has not landed, so it earns no receipt; ``stagedupload`` is the
pending record the recovery loop polls the job from until it ends. The columns
are a receipt's names and ids plus the vault's opaque job id, which is unique.
No byte of any document is kept.

The widths are frozen here rather than imported from ``src``, so this revision
means the same thing forever. ``downgrade`` drops the table: a pending upload
then settles nowhere, as it would have before this revision.
"""

from collections.abc import Sequence

import sqlalchemy as sa
import sqlmodel
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "ee40ad2b921e"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "be4c61750853"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "stagedupload"
_FILENAME_WIDTH = 255
_BATCH_WIDTH = 16
_EXTERNAL_ID_WIDTH = 64
_UPLOAD_RUN_WIDTH = 64
_JOB_ID_WIDTH = 36
_SWEEP_INDEX = "ix_stagedupload_created_at"
_USER_INDEX = "ix_stagedupload_user_id"


def upgrade() -> None:
    """Create the pending table, its unique job id and its two read indexes."""
    op.create_table(
        _TABLE,
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column(
            "filename", sqlmodel.sql.sqltypes.AutoString(length=_FILENAME_WIDTH), nullable=False
        ),
        sa.Column("batch", sqlmodel.sql.sqltypes.AutoString(length=_BATCH_WIDTH), nullable=True),
        sa.Column(
            "external_id",
            sqlmodel.sql.sqltypes.AutoString(length=_EXTERNAL_ID_WIDTH),
            nullable=False,
        ),
        sa.Column(
            "upload_run", sqlmodel.sql.sqltypes.AutoString(length=_UPLOAD_RUN_WIDTH), nullable=True
        ),
        sa.Column("job_id", sqlmodel.sql.sqltypes.AutoString(length=_JOB_ID_WIDTH), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["user.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("job_id"),
    )
    op.create_index(_SWEEP_INDEX, _TABLE, ["created_at"], unique=False)
    op.create_index(_USER_INDEX, _TABLE, ["user_id"], unique=False)


def downgrade() -> None:
    """Drop both indexes, then the table."""
    op.drop_index(_USER_INDEX, table_name=_TABLE)
    op.drop_index(_SWEEP_INDEX, table_name=_TABLE)
    op.drop_table(_TABLE)
