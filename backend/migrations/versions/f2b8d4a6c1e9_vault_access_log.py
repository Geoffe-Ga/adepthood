"""The app's append-only copy of each vault's access log (#3886).

Revision ID: f2b8d4a6c1e9
Revises: d4a9c2e6f1b3
Create Date: 2026-12-02 12:00:00.000000

Two content-free tables (see ``models.vault_access_row``):

* ``vaultaccessrow`` -- one row per row of an account's vault access log
  (Creek contract 0.53), copied only after its batch was checked to extend the
  stored chain;
* ``vaultaccesschainbreak`` -- one row per (account, vault, stored head) whose
  next batch did not extend it, so the owner can be told.

**Append-only on Postgres, by the database.** ``vaultaccessrow`` is the record
the writer is promised the app cannot quietly rewrite, so on Postgres this
revision also:

1. creates the ``NOLOGIN`` role ``vault_access_eraser`` (once per cluster; a
   role is not per database) with ``SELECT`` and ``DELETE`` on the table, and
   makes the migrating role a member of it;
2. revokes ``UPDATE``, ``DELETE`` and ``TRUNCATE`` on the table from the
   migrating role -- the application's own role, whatever it is named, which is
   why this names ``CURRENT_USER`` rather than a role (DEPLOYMENT.md, "Wallet
   Audit Hardening", for why a hard-coded name breaks one environment);
3. installs a trigger refusing every ``UPDATE``, and every ``DELETE`` not made
   as ``vault_access_eraser``. A superuser bypasses privileges but not
   triggers, so the rule holds for one too. Account deletion is the one
   sanctioned removal: it assumes the eraser role for its ``DELETE`` alone
   (``services.vault_access_erasure``).

Creating the role needs ``CREATEROLE`` (or a superuser). A deployment whose
migrating role has neither must create it first (``CREATE ROLE
vault_access_eraser NOLOGIN``); the upgrade otherwise stops with that
instruction rather than leaving the table writable.

``downgrade`` drops the trigger, its function and both tables. The role is left
in place: it is cluster-wide and may hold grants in another database.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "f2b8d4a6c1e9"  # pragma: allowlist secret
down_revision: str | Sequence[str] | None = "d4a9c2e6f1b3"  # pragma: allowlist secret
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_ROWS = "vaultaccessrow"
_BREAKS = "vaultaccesschainbreak"
_DESTINATION_WIDTH = 64
_HASH_WIDTH = 64
_CLOSED_WORD_WIDTH = 32
_ON_BEHALF_OF_WIDTH = 128
_CONSUMER_WIDTH = 256
_TOOL_WIDTH = 128

_ENSURE_ROLE = """
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vault_access_eraser') THEN
        IF NOT (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) THEN
            RAISE EXCEPTION 'create the role first: CREATE ROLE vault_access_eraser NOLOGIN';
        END IF;
        CREATE ROLE vault_access_eraser NOLOGIN;
    END IF;
EXCEPTION WHEN duplicate_object THEN
    NULL;
END
$$
"""

_PRIVILEGES = (
    "GRANT SELECT, DELETE ON vaultaccessrow TO vault_access_eraser",
    "GRANT vault_access_eraser TO CURRENT_USER",
    "REVOKE UPDATE, DELETE, TRUNCATE ON vaultaccessrow FROM CURRENT_USER",
)

_GUARD_FUNCTION = """
CREATE FUNCTION vaultaccessrow_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_user = 'vault_access_eraser' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'vaultaccessrow is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$
"""

_GUARD_TRIGGER = (
    "CREATE TRIGGER vaultaccessrow_append_only BEFORE UPDATE OR DELETE ON vaultaccessrow "
    "FOR EACH ROW EXECUTE FUNCTION vaultaccessrow_append_only()"
)


def _is_postgres() -> bool:
    """Whether this migration runs against Postgres, the only dialect with roles."""
    return op.get_bind().dialect.name == "postgresql"


def _timestamp(name: str) -> sa.Column[object]:
    """A non-null, timezone-aware instant column."""
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False)


def _user_id() -> sa.Column[object]:
    """The owning account, removed with it."""
    return sa.Column(
        "user_id", sa.Integer(), sa.ForeignKey("user.id", ondelete="CASCADE"), nullable=False
    )


def _create_tables() -> None:
    """Both tables and their unique per-account, per-vault sequence indexes."""
    op.create_table(
        _ROWS,
        sa.Column("id", sa.Integer(), primary_key=True),
        _user_id(),
        sa.Column("destination", sa.String(length=_DESTINATION_WIDTH), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        _timestamp("at"),
        sa.Column("consumer", sa.String(length=_CONSUMER_WIDTH), nullable=False),
        sa.Column("tool", sa.String(length=_TOOL_WIDTH), nullable=False),
        sa.Column("outcome", sa.String(length=_CLOSED_WORD_WIDTH), nullable=False),
        sa.Column("returns_content", sa.Boolean(), nullable=False),
        sa.Column("on_behalf_of", sa.String(length=_ON_BEHALF_OF_WIDTH), nullable=True),
        sa.Column("operator_reason", sa.String(length=_CLOSED_WORD_WIDTH), nullable=True),
        sa.Column("prev", sa.String(length=_HASH_WIDTH), nullable=False),
        sa.Column("hash", sa.String(length=_HASH_WIDTH), nullable=False),
        _timestamp("copied_at"),
    )
    op.create_index(
        "ix_vaultaccessrow_user_destination_seq",
        _ROWS,
        ["user_id", "destination", "seq"],
        unique=True,
    )
    op.create_table(
        _BREAKS,
        sa.Column("id", sa.Integer(), primary_key=True),
        _user_id(),
        sa.Column("destination", sa.String(length=_DESTINATION_WIDTH), nullable=False),
        sa.Column("stored_seq", sa.Integer(), nullable=False),
        _timestamp("detected_at"),
        sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index(
        "ix_vaultaccesschainbreak_user_destination_seq",
        _BREAKS,
        ["user_id", "destination", "stored_seq"],
        unique=True,
    )


def _lock_append_only() -> None:
    """Postgres: the eraser role, the revoked privileges and the guard trigger."""
    op.execute(_ENSURE_ROLE)
    for statement in _PRIVILEGES:
        op.execute(statement)
    op.execute(_GUARD_FUNCTION)
    op.execute(_GUARD_TRIGGER)


def upgrade() -> None:
    """Create both tables; on Postgres, make the access-log copy append-only."""
    _create_tables()
    if _is_postgres():
        _lock_append_only()


def downgrade() -> None:
    """Drop the guard, its function and both tables; leave the cluster-wide role."""
    if _is_postgres():
        op.execute("DROP TRIGGER IF EXISTS vaultaccessrow_append_only ON vaultaccessrow")
        op.execute("DROP FUNCTION IF EXISTS vaultaccessrow_append_only()")
    op.drop_index("ix_vaultaccesschainbreak_user_destination_seq", table_name=_BREAKS)
    op.drop_table(_BREAKS)
    op.drop_index("ix_vaultaccessrow_user_destination_seq", table_name=_ROWS)
    op.drop_table(_ROWS)
