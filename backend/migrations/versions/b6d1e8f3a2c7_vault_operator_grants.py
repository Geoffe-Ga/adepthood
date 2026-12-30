"""Operator access to a writer's vault: the grant lifecycle, its note and notices (#3887).

Revision ID: b6d1e8f3a2c7
Revises: f2b8d4a6c1e9
Create Date: 2026-12-02 18:00:00.000000

Three tables (see ``models.vault_operator_grant``):

* ``vaultoperatorgrantevent`` -- each grant's lifecycle as events, append-only
  on Postgres exactly as ``vaultaccessrow`` is (revision ``f2b8d4a6c1e9``):
  ``UPDATE``, ``DELETE`` and ``TRUNCATE`` revoked from the migrating role, a
  trigger refusing every ``UPDATE`` and every ``DELETE`` not made as
  ``vault_access_eraser``, and that role granted ``SELECT`` and ``DELETE`` for
  account deletion's one sanctioned removal. The role already exists: the
  earlier revision created it;
* ``vaultoperatorgrantnote`` -- the operator's note, encrypted;
* ``vaultoperatorgrantnotice`` -- the owner's in-app notices.

``downgrade`` drops the trigger, its function and the three tables.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "b6d1e8f3a2c7"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "f2b8d4a6c1e9"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_EVENTS = "vaultoperatorgrantevent"
_NOTES = "vaultoperatorgrantnote"
_NOTICES = "vaultoperatorgrantnotice"
_GRANT_ID_WIDTH = 34
_WORD_WIDTH = 32
_EVENT_KINDS = "'requested', 'opened', 'ended', 'declined', 'revoked'"
_REASONS = "'owner_requested_support', 'security_incident', 'owner_data_recovery'"

_PRIVILEGES = (
    "GRANT SELECT, DELETE ON vaultoperatorgrantevent TO vault_access_eraser",
    "REVOKE UPDATE, DELETE, TRUNCATE ON vaultoperatorgrantevent FROM CURRENT_USER",
)

_GUARD_FUNCTION = """
CREATE FUNCTION vaultoperatorgrantevent_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_user = 'vault_access_eraser' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'vaultoperatorgrantevent is append-only'
        USING ERRCODE = 'insufficient_privilege';
END
$$
"""

_GUARD_TRIGGER = (
    "CREATE TRIGGER vaultoperatorgrantevent_append_only BEFORE UPDATE OR DELETE "
    "ON vaultoperatorgrantevent FOR EACH ROW "
    "EXECUTE FUNCTION vaultoperatorgrantevent_append_only()"
)


def _instant(name: str, *, nullable: bool = False) -> sa.Column[object]:
    """A timezone-aware instant column."""
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable)


def _user_id() -> sa.Column[object]:
    """The owning account, removed with it."""
    return sa.Column(
        "user_id", sa.Integer(), sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False
    )


def _grant_id(*, unique: bool = False) -> sa.Column[object]:
    """An opaque grant id."""
    return sa.Column("grant_id", sa.String(length=_GRANT_ID_WIDTH), nullable=False, unique=unique)


def _create_tables() -> None:
    """The event, note and notice tables and their indexes."""
    op.create_table(
        _EVENTS,
        sa.Column("id", sa.Integer(), primary_key=True),
        _grant_id(),
        _user_id(),
        sa.Column("event", sa.String(length=_WORD_WIDTH), nullable=False),
        sa.Column("reason", sa.String(length=_WORD_WIDTH), nullable=False),
        sa.Column("requester_id", sa.Integer(), nullable=True),
        sa.Column("hours", sa.Integer(), nullable=False),
        _instant("at"),
        _instant("opens_at", nullable=True),
        _instant("ends_at", nullable=True),
        sa.CheckConstraint(f"event IN ({_EVENT_KINDS})", name="ck_vaultoperatorgrantevent_event"),
        sa.CheckConstraint(f"reason IN ({_REASONS})", name="ck_vaultoperatorgrantevent_reason"),
    )
    op.create_index("ix_vaultoperatorgrantevent_user_grant", _EVENTS, ["user_id", "grant_id"])
    op.create_index(
        "ix_vaultoperatorgrantevent_grant_event", _EVENTS, ["grant_id", "event"], unique=True
    )
    op.create_table(
        _NOTES,
        sa.Column("id", sa.Integer(), primary_key=True),
        _grant_id(unique=True),
        _user_id(),
        sa.Column("note", sa.Text(), nullable=False),
    )
    op.create_table(
        _NOTICES,
        sa.Column("id", sa.Integer(), primary_key=True),
        _grant_id(),
        _user_id(),
        sa.Column("event", sa.String(length=_WORD_WIDTH), nullable=False),
        sa.Column("emailed", sa.Boolean(), nullable=False),
        _instant("created_at"),
    )
    op.create_index("ix_vaultoperatorgrantnotice_user_grant", _NOTICES, ["user_id", "grant_id"])


def upgrade() -> None:
    """Create the three tables; on Postgres, make the lifecycle append-only."""
    _create_tables()
    if op.get_bind().dialect.name == "postgresql":
        for statement in _PRIVILEGES:
            op.execute(statement)
        op.execute(_GUARD_FUNCTION)
        op.execute(_GUARD_TRIGGER)


def downgrade() -> None:
    """Drop the guard, its function and the three tables."""
    if op.get_bind().dialect.name == "postgresql":
        op.execute(
            "DROP TRIGGER IF EXISTS vaultoperatorgrantevent_append_only ON vaultoperatorgrantevent"
        )
        op.execute("DROP FUNCTION IF EXISTS vaultoperatorgrantevent_append_only()")
    op.drop_index("ix_vaultoperatorgrantnotice_user_grant", table_name=_NOTICES)
    op.drop_table(_NOTICES)
    op.drop_table(_NOTES)
    op.drop_index("ix_vaultoperatorgrantevent_grant_event", table_name=_EVENTS)
    op.drop_index("ix_vaultoperatorgrantevent_user_grant", table_name=_EVENTS)
    op.drop_table(_EVENTS)
