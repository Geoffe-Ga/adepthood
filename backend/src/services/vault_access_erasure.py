"""The one sanctioned removal from the vault access-log copy: account deletion (#3886).

``vaultaccessrow`` is append-only in the database (migration ``f2b8d4a6c1e9``):
the application's role holds no ``DELETE`` on it, and a trigger refuses any
``DELETE`` not made as the ``vault_access_eraser`` role. Erasing an account
assumes that role for its one statement on the table and drops it again, so
nothing else the deletion runs is done as the eraser, and nothing outside a
deletion ever runs as it.

Only Postgres has roles; elsewhere (the SQLite unit lane) the statement runs as
it is, because there is no guard to step past.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Final

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from models.vault_access_row import VAULT_ACCESS_ROW_TABLE

#: The role the migration grants ``DELETE`` on the copy to, and to nothing else.
VAULT_ACCESS_ERASER_ROLE: Final = "vault_access_eraser"

_ASSUME: Final = text(f"SET LOCAL ROLE {VAULT_ACCESS_ERASER_ROLE}")
_RELEASE: Final = text("RESET ROLE")


def _guarded(session: AsyncSession, table_name: str) -> bool:
    """Whether a delete from ``table_name`` on this session must be made as the eraser."""
    return table_name == VAULT_ACCESS_ROW_TABLE and session.get_bind().dialect.name == "postgresql"


@asynccontextmanager
async def as_vault_access_eraser(session: AsyncSession, table_name: str) -> AsyncIterator[None]:
    """Run the block as ``vault_access_eraser`` when it deletes from the guarded copy.

    Any other table, or any database without roles, runs the block unchanged.
    The role is released however the block ends.
    """
    if not _guarded(session, table_name):
        yield
        return
    await session.execute(_ASSUME)
    try:
        yield
    finally:
        await session.execute(_RELEASE)
