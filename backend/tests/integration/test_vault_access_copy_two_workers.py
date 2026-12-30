"""Two workers on PostgreSQL take one owed access-log copy between them (#4151).

Every web worker runs the recovery loop, so two of them finding one owed copy in
the same instant is the ordinary case. The claim is a compare-and-set, and the
scripted vault records every request, so a second copy would show.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from typing import Final
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlmodel import col, select

from models.user import User
from models.vault_access_copy import VaultAccessCopy
from services.user_vault_config import store_vault_config
from services.vault_access_due import QUIET_BEFORE_COPY, VaultContacts, claim, record_contacts
from services.vault_access_ingest import ingest_vault_access_logs
from tests.support.access_log_vault import (
    ACCESS_LOG_VAULT_KEY,
    ACCESS_LOG_VAULT_URL,
    AccessLogVault,
    TickClock,
    resolving,
)

pytestmark = pytest.mark.integration

_WORKERS: Final = 2


@pytest_asyncio.fixture
async def account(pg_engine: AsyncEngine) -> AsyncIterator[int]:
    """One committed account with a vault, erased afterwards."""
    async with AsyncSession(pg_engine, expire_on_commit=False) as session:
        user = User(
            email=f"two-copiers-{uuid4()}@example.com",
            password_hash="x",  # pragma: allowlist secret
        )
        session.add(user)
        await session.flush()
        assert user.id is not None
        user_id = user.id
        await store_vault_config(
            session, user_id, vault_url=ACCESS_LOG_VAULT_URL, api_key=ACCESS_LOG_VAULT_KEY
        )
        await session.commit()
    yield user_id
    async with AsyncSession(pg_engine) as session:
        await session.execute(delete(User).where(col(User.id) == user_id))
        await session.commit()


def _worker(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    """One worker's own sessions."""
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def _state(engine: AsyncEngine, user_id: int) -> VaultAccessCopy:
    """The account's copy row."""
    async with AsyncSession(engine) as session:
        result = await session.execute(
            select(VaultAccessCopy).where(col(VaultAccessCopy.user_id) == user_id)
        )
        return result.scalar_one()


@pytest.mark.asyncio
async def test_only_one_of_two_claims_made_at_once_is_granted(
    pg_engine: AsyncEngine, account: int
) -> None:
    """The row's lock orders the two updates, and the second finds a live lease."""
    clock = TickClock()
    contacts = VaultContacts(clock=clock)
    with contacts.calling(account):
        pass
    await record_contacts(_worker(pg_engine), contacts)
    clock.advance(QUIET_BEFORE_COPY)

    async def _claim() -> bool:
        async with _worker(pg_engine)() as session:
            return await claim(session, account, clock()) is not None

    assert sorted(await asyncio.gather(*(_claim() for _ in range(_WORKERS)))) == [False, True]


@pytest.mark.asyncio
async def test_two_workers_that_saw_one_call_copy_once_and_then_leave_the_vault_alone(
    pg_engine: AsyncEngine, account: int
) -> None:
    """Both note the call and tick together, twice: one handshake, one log read."""
    clock = TickClock()
    vault = AccessLogVault([])
    noted = [VaultContacts(clock=clock) for _ in range(_WORKERS)]
    for contacts in noted:
        with contacts.calling(account):
            pass

    for _ in range(2):
        clock.advance(QUIET_BEFORE_COPY)
        await asyncio.gather(
            *(
                ingest_vault_access_logs(
                    _worker(pg_engine), resolving({account: vault}), contacts=contacts, now=clock()
                )
                for contacts in noted
            )
        )

    assert vault.received == ["/v1/capabilities", "/v1/access-log"]
    state = await _state(pg_engine, account)
    assert state.due_by is None
    assert state.claimed_until is None
