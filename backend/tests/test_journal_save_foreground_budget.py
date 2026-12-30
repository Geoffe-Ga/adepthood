"""A journal save is not held open by a struggling vault (#3856).

The entry is committed in Postgres before replication starts, yet until #3856
the save waited out the vault's handshake and its ingest, each under a
30-second whole-request deadline. During the 2026-11-29 incident every save
spent 10-30 s on a starved vault.

Pinned here: past a short foreground budget the save answers, and the same
replication carries on off-request under the save's own locks, sending the
entry once the vault answers; a healthy vault is answered in the foreground
exactly as before; and an entry deleted before the continuation runs is never
sent.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from datetime import UTC, datetime
from http import HTTPStatus
from typing import Final

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import HandshakeResult
from main import app
from models.journal_entry import JournalEntry
from routers import journal as journal_router
from services.journal_vault_write import (
    JOURNAL_FOREGROUND_REPLICATION_SECONDS,
    _Continuation,
    _replicate_off_request,
    wait_for_deferred_journal_writes,
)
from tests.test_journal_vault_write import SequencedVaultClient, _signup
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

#: A budget a test can wait past in a moment.
_TEST_BUDGET: Final = 0.05
#: How long the save may take to answer while the vault is held. The vault is
#: released only after the save answers, so a save that waits on it never
#: answers and fails here rather than hanging the module. Generous, because it
#: bounds only a broken save: a slow runner cannot make a correct one fail.
_SAVE_ANSWER_TIMEOUT_SECONDS: Final = 30.0


class _StarvedVault(SequencedVaultClient):
    """A vault whose handshake does not answer until the test lets it."""

    def __init__(self) -> None:
        """Start held."""
        super().__init__()
        self.answer = asyncio.Event()

    async def handshake(self) -> HandshakeResult:
        """Answer only once released."""
        await self.answer.wait()
        return await super().handshake()


@pytest.fixture(autouse=True)
def _recorded_vault_and_short_budget(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Serve scripted vaults as recorded ones, with a budget the test can outwait."""
    bind_every_account_to_a_recorded_vault(monkeypatch)
    monkeypatch.setattr(journal_router, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", _TEST_BUDGET)
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _row(session: AsyncSession, entry_id: int) -> JournalEntry:
    """The persisted entry, read fresh."""
    session.expire_all()
    result = await session.execute(select(JournalEntry).where(col(JournalEntry.id) == entry_id))
    return result.scalar_one()


def test_the_production_budget_is_seconds_not_the_vaults_deadline() -> None:
    """Far under the 30 s whole-request deadline a save used to wait out."""
    assert JOURNAL_FOREGROUND_REPLICATION_SECONDS == 5.0


@pytest.mark.asyncio
async def test_a_save_answers_before_a_starved_vault_and_replicates_after(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The 201 comes first, the ingest once the vault answers."""
    vault = _StarvedVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers = await _signup(async_client, "starved_save")

    # The vault stays held until the save has answered: a wall-clock release
    # raced a slow runner's save and failed a correct one. A save that waits on
    # the vault cannot answer at all, so it fails on the timeout instead.
    try:
        resp = await asyncio.wait_for(
            async_client.post(
                "/journal/", json={"message": "Written while the vault starved."}, headers=headers
            ),
            timeout=_SAVE_ANSWER_TIMEOUT_SECONDS,
        )
    except TimeoutError:
        vault.answer.set()
        pytest.fail("the save waited for the vault")

    assert resp.status_code == HTTPStatus.CREATED
    assert vault.ingest_calls == []
    entry_id = int(resp.json()["id"])
    vault.answer.set()
    await wait_for_deferred_journal_writes()
    assert [call.entry_id for call in vault.ingest_calls] == [entry_id]
    assert (await _row(db_session, entry_id)).vault_ref == "vault-ref-1"


@pytest.mark.asyncio
async def test_a_healthy_vault_is_answered_in_the_foreground(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Nothing is deferred when the vault answers inside the budget."""
    vault = SequencedVaultClient()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers = await _signup(async_client, "healthy_save")

    resp = await async_client.post("/journal/", json={"message": "A quick one."}, headers=headers)

    entry_id = int(resp.json()["id"])
    assert len(vault.ingest_calls) == 1
    assert (await _row(db_session, entry_id)).vault_ref == "vault-ref-1"


@pytest.mark.asyncio
async def test_an_entry_deleted_before_the_continuation_runs_is_never_sent(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The continuation reloads under the entry's lock and finds nothing to send."""
    vault = SequencedVaultClient()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers = await _signup(async_client, "deleted_before_send")
    created = await async_client.post(
        "/journal/", json={"message": "Gone before it went."}, headers=headers
    )
    entry_id = int(created.json()["id"])
    row = await _row(db_session, entry_id)
    row.deleted_at = datetime.now(UTC)
    db_session.add(row)
    await db_session.commit()
    sent_before = len(vault.ingest_calls)

    await _replicate_off_request(
        _factory_for(db_session),
        vault,
        user_id=row.user_id,
        entry_id=entry_id,
        continuation=_Continuation(finished=False),
    )

    assert len(vault.ingest_calls) == sent_before


def _factory_for(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Sessions against the test's own engine, as the continuation builds them."""
    assert session.bind is not None
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)
