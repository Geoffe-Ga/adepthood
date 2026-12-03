"""An operator grant's lifecycle is append-only in Postgres itself (#3887).

On a schema built by ``alembic upgrade head``: an event can be inserted and
read, but rewriting one -- turning a ``revoked`` into an ``ended``, say -- or
deleting one fails, whoever runs it. Account deletion's removal, made as
``vault_access_eraser``, succeeds.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from models.user import User
from models.vault_operator_grant import VaultOperatorGrantEvent
from services.vault_access_erasure import as_vault_access_eraser

pytestmark = pytest.mark.integration


async def _account_with_one_row(session: AsyncSession) -> int:
    """Persist an account and the first event of one grant; the account id."""
    user = User(email="grants-only@example.com", password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.flush()
    assert user.id is not None
    session.add(
        VaultOperatorGrantEvent(
            grant_id="g_" + "a" * 32,
            user_id=user.id,
            event="requested",
            reason="owner_requested_support",
            requester_id=None,
            hours=2,
            at=datetime(2026, 12, 1, 10, tzinfo=UTC),
        )
    )
    await session.flush()
    return user.id


async def _count(session: AsyncSession, user_id: int) -> int:
    """How many copied rows the account has."""
    result = await session.execute(
        text("SELECT COUNT(*) FROM vaultoperatorgrantevent WHERE user_id = :u"), {"u": user_id}
    )
    return int(result.scalar_one())


@pytest.mark.asyncio
async def test_an_update_fails(pg_session: AsyncSession) -> None:
    """A rewritten lifecycle step is refused by the database."""
    user_id = await _account_with_one_row(pg_session)

    with pytest.raises(DBAPIError, match="append-only"):
        async with pg_session.begin_nested():
            await pg_session.execute(
                text("UPDATE vaultoperatorgrantevent SET event = 'ended' WHERE user_id = :u"),
                {"u": user_id},
            )


@pytest.mark.asyncio
async def test_a_delete_by_the_application_fails(pg_session: AsyncSession) -> None:
    """Removing a row as the application, not the eraser, is refused."""
    user_id = await _account_with_one_row(pg_session)

    with pytest.raises(DBAPIError, match="append-only"):
        async with pg_session.begin_nested():
            await pg_session.execute(
                text("DELETE FROM vaultoperatorgrantevent WHERE user_id = :u"), {"u": user_id}
            )

    assert await _count(pg_session, user_id) == 1


@pytest.mark.asyncio
async def test_the_eraser_role_removes_the_rows_and_is_released(pg_session: AsyncSession) -> None:
    """Account deletion's removal succeeds, and the session is the application again after."""
    user_id = await _account_with_one_row(pg_session)
    before = (await pg_session.execute(text("SELECT current_user"))).scalar_one()

    async with as_vault_access_eraser(pg_session, "vaultoperatorgrantevent"):
        await pg_session.execute(
            text("DELETE FROM vaultoperatorgrantevent WHERE user_id = :u"), {"u": user_id}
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
            "SELECT has_table_privilege('vault_access_eraser', "
            "'vaultoperatorgrantevent', 'DELETE'), "
            "has_table_privilege('vault_access_eraser', 'vaultoperatorgrantevent', 'UPDATE')"
        )
    )
    eraser_deletes, eraser_updates = result.one()
    assert eraser_deletes is True
    assert eraser_updates is False
    grants = await pg_session.execute(
        text(
            "SELECT privilege_type FROM information_schema.role_table_grants "
            "WHERE table_name = 'vaultoperatorgrantevent' AND grantee = current_user"
        )
    )
    assert {"UPDATE", "DELETE", "TRUNCATE"}.isdisjoint(set(grants.scalars().all()))
