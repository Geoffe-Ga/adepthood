"""The vault access-log copy is append-only in Postgres itself (#3886).

On a schema built by ``alembic upgrade head``: the application's role can
insert and read a row, but an ``UPDATE`` fails and a ``DELETE`` fails, whoever
runs it -- the CI role is a superuser, which bypasses privileges but not the
guard trigger. Account deletion's one sanctioned removal, made as the
``vault_access_eraser`` role, succeeds, and the role is dropped again after it.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Final

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from models.journal_entry import VAULT_DESTINATION_WIDTH
from models.user import User
from models.vault_access_row import VaultAccessRow
from services.vault_access_erasure import as_vault_access_eraser

pytestmark = pytest.mark.integration

_ZEROES: Final = "0" * 64


async def _account_with_one_row(session: AsyncSession) -> int:
    """Persist an account and one copied row of its access log; the account id."""
    user = User(email="append-only@example.com", password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.flush()
    assert user.id is not None
    session.add(
        VaultAccessRow(
            user_id=user.id,
            destination="d" * VAULT_DESTINATION_WIDTH,
            seq=1,
            at=datetime(2026, 11, 30, 9, 14, 3, tzinfo=UTC),
            consumer="adepthood",
            tool="creek.reflect",
            outcome="admitted",
            returns_content=True,
            on_behalf_of="background",
            prev=_ZEROES,
            hash="a" * 64,
        )
    )
    await session.flush()
    return user.id


async def _count(session: AsyncSession, user_id: int) -> int:
    """How many copied rows the account has."""
    result = await session.execute(
        text("SELECT COUNT(*) FROM vaultaccessrow WHERE user_id = :u"), {"u": user_id}
    )
    return int(result.scalar_one())


@pytest.mark.asyncio
async def test_an_update_fails(pg_session: AsyncSession) -> None:
    """A rewritten tool name is refused by the database."""
    user_id = await _account_with_one_row(pg_session)

    with pytest.raises(DBAPIError, match="append-only"):
        async with pg_session.begin_nested():
            await pg_session.execute(
                text("UPDATE vaultaccessrow SET tool = 'creek.wheel' WHERE user_id = :u"),
                {"u": user_id},
            )


@pytest.mark.asyncio
async def test_a_delete_by_the_application_fails(pg_session: AsyncSession) -> None:
    """Removing a row as the application, not the eraser, is refused."""
    user_id = await _account_with_one_row(pg_session)

    with pytest.raises(DBAPIError, match="append-only"):
        async with pg_session.begin_nested():
            await pg_session.execute(
                text("DELETE FROM vaultaccessrow WHERE user_id = :u"), {"u": user_id}
            )

    assert await _count(pg_session, user_id) == 1


@pytest.mark.asyncio
async def test_the_eraser_role_removes_the_rows_and_is_released(pg_session: AsyncSession) -> None:
    """Account deletion's removal succeeds, and the session is the application again after."""
    user_id = await _account_with_one_row(pg_session)
    before = (await pg_session.execute(text("SELECT current_user"))).scalar_one()

    async with as_vault_access_eraser(pg_session, "vaultaccessrow"):
        await pg_session.execute(
            text("DELETE FROM vaultaccessrow WHERE user_id = :u"), {"u": user_id}
        )

    assert await _count(pg_session, user_id) == 0
    assert (await pg_session.execute(text("SELECT current_user"))).scalar_one() == before


@pytest.mark.asyncio
async def test_the_application_role_holds_no_update_or_delete_privilege(
    pg_session: AsyncSession,
) -> None:
    """The privilege half, beside the trigger: what the role was granted on the table."""
    result = await pg_session.execute(
        text(
            "SELECT has_table_privilege('vault_access_eraser', 'vaultaccessrow', 'DELETE'), "
            "has_table_privilege('vault_access_eraser', 'vaultaccessrow', 'UPDATE')"
        )
    )
    eraser_deletes, eraser_updates = result.one()
    assert eraser_deletes is True
    assert eraser_updates is False
    grants = await pg_session.execute(
        text(
            "SELECT privilege_type FROM information_schema.role_table_grants "
            "WHERE table_name = 'vaultaccessrow' AND grantee = current_user"
        )
    )
    assert {"UPDATE", "DELETE", "TRUNCATE"}.isdisjoint(set(grants.scalars().all()))
