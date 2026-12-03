"""A journal write whose answer was lost can never outlive a later withdrawal (#3917).

#3905 orders a cut-short save's ingest before a later withdrawal, but only while
adepthood still holds the ingest's answer. An answer lost to adepthood's own
deadline or a broken connection leaves nothing to order after, while Creek's
write thread still waits, unordered, on the journal mutation lock a withdrawal
also takes. Creek 0.52 closes that window for a consumer that stamps every
``PUT`` and ``DELETE`` of an entry with a rising per-entry ``revision``: a write
at or below the entry's tombstone or last applied revision is refused
``409 stale_revision``.

These drive the journal routes and the landing recovery against
:class:`tests.creek_revision_vault.RevisionedCreek`, a double faithful to the
merged Creek implementation, through the real HTTP adapter.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Final

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultClient
from main import app
from models.journal_entry import JournalEntry
from routers import journal as journal_router
from services.journal_vault_landing import LANDING_SETTLE
from services.journal_vault_landing_recovery import resume_journal_vault_landings
from services.journal_vault_write import (
    close_deferred_journal_writes,
    wait_for_deferred_journal_writes,
)
from tests.creek_revision_vault import CONTRACT_HEADER, RevisionedCreek, capabilities
from tests.test_journal_vault_write import _signup
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

_SECRET: Final = "Something that later became Intimate."
_EDITED: Final = "A newer body."
#: A budget a test can wait past in a moment.
_TEST_BUDGET: Final = 0.05
#: The base pin's minor, declared on every call that sends no revision.
_PINNED_MINOR: Final = "0.22"
_REVISION_MINOR: Final = "0.52"


@pytest_asyncio.fixture
async def creek(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[RevisionedCreek]:
    """A revision-honouring Creek bound as every account's recorded vault."""
    bind_every_account_to_a_recorded_vault(monkeypatch)
    vault = RevisionedCreek()
    client = vault.client()
    app.dependency_overrides[get_creek_vault_client] = lambda: client
    yield vault
    app.dependency_overrides.pop(get_creek_vault_client, None)
    await wait_for_deferred_journal_writes()
    await vault.aclose()


async def _row(session: AsyncSession, entry_id: int) -> JournalEntry:
    """The persisted entry, read fresh."""
    session.expire_all()
    result = await session.execute(select(JournalEntry).where(col(JournalEntry.id) == entry_id))
    return result.scalar_one()


async def _create(async_client: AsyncClient, headers: dict[str, str], message: str) -> int:
    """Save a Personal entry and return its id."""
    created = await async_client.post(
        "/journal/", json={"message": message, "classification": "personal"}, headers=headers
    )
    assert created.status_code == HTTPStatus.CREATED
    return int(created.json()["id"])


async def _patch(
    async_client: AsyncClient, headers: dict[str, str], entry_id: int, body: dict[str, str]
) -> None:
    """PATCH one entry, requiring success."""
    patched = await async_client.patch(f"/journal/{entry_id}", json=body, headers=headers)
    assert patched.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_a_lost_write_queued_behind_a_later_withdrawal_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, creek: RevisionedCreek
) -> None:
    """Save, lose the answer, move to Intimate, then the write lands: Creek refuses it."""
    creek.lose_answers = True
    creek.lock_free.clear()
    headers = await _signup(async_client, "rev_race")
    entry_id = await _create(async_client, headers, _SECRET)
    assert creek.stored == {}, "the write is still queued on Creek's mutation lock"

    await _patch(async_client, headers, entry_id, {"classification": "intimate"})
    creek.lock_free.set()
    await creek.settled()

    assert creek.stored == {}, "Intimate text reached the vault after its withdrawal"
    assert creek.put_revisions() == [1]
    assert creek.delete_revisions() == [2]
    assert creek.refused == [(str(entry_id), 1)]
    row = await _row(db_session, entry_id)
    assert row.vault_revision == 2
    assert (row.vault_ref, row.vault_destination) == (None, None)


@pytest.mark.asyncio
async def test_a_resend_after_a_lost_answer_carries_the_next_revision(
    async_client: AsyncClient, db_session: AsyncSession, creek: RevisionedCreek
) -> None:
    """The first write landed though its answer was lost; the resend is N+1 and accepted."""
    creek.lose_answers = True
    headers = await _signup(async_client, "rev_resend")
    entry_id = await _create(async_client, headers, _SECRET)
    await creek.settled()
    assert creek.applied == {str(entry_id): 1}

    creek.lose_answers = False
    await _patch(async_client, headers, entry_id, {"message": _EDITED})

    assert creek.put_revisions() == [1, 2]
    assert creek.refused == []
    assert creek.stored == {str(entry_id): _EDITED}
    row = await _row(db_session, entry_id)
    assert row.vault_revision == 2
    assert row.vault_ref is not None


@pytest.mark.parametrize(
    "handshake",
    [
        capabilities(minors=["0.51", "0.50", _PINNED_MINOR]),
        capabilities(flag=False),
    ],
    ids=["vault_below_0_52", "vault_without_the_flag"],
)
@pytest.mark.asyncio
async def test_an_older_vault_hears_no_revision_and_behaves_as_before(
    async_client: AsyncClient,
    db_session: AsyncSession,
    creek: RevisionedCreek,
    handshake: dict[str, object],
) -> None:
    """Below 0.52, or without the flag, every write is exactly the pre-0.52 request."""
    creek.handshake = handshake
    headers = await _signup(async_client, "rev_old")
    entry_id = await _create(async_client, headers, _SECRET)
    assert creek.stored == {str(entry_id): _SECRET}

    await _patch(async_client, headers, entry_id, {"classification": "intimate"})

    assert creek.stored == {}
    assert creek.put_revisions() == [None]
    assert creek.delete_revisions() == [None]
    journal = creek.journal_requests("PUT") + creek.journal_requests("DELETE")
    assert {request.headers[CONTRACT_HEADER] for request in journal} == {_PINNED_MINOR}
    assert all(request.url.query == b"" for request in journal)
    row = await _row(db_session, entry_id)
    assert (row.vault_ref, row.vault_destination) == (None, None)


@pytest.mark.asyncio
async def test_a_revisioned_write_declares_0_52_and_the_published_shape(
    async_client: AsyncClient, creek: RevisionedCreek
) -> None:
    """A revision rides only with a 0.52 declaration, on both verbs."""
    headers = await _signup(async_client, "rev_minor")
    entry_id = await _create(async_client, headers, _SECRET)
    await _patch(async_client, headers, entry_id, {"classification": "intimate"})

    (put,) = creek.journal_requests("PUT")
    (delete,) = creek.journal_requests("DELETE")
    assert put.headers[CONTRACT_HEADER] == delete.headers[CONTRACT_HEADER] == _REVISION_MINOR
    assert json.loads(put.content)["revision"] == 1
    assert delete.url.query == b"revision=2"


@pytest.mark.asyncio
async def test_each_account_s_revisions_are_its_own(
    async_client: AsyncClient, db_session: AsyncSession, creek: RevisionedCreek
) -> None:
    """One writer's edits move only their own entry's counter; another cannot touch it."""
    alice = await _signup(async_client, "rev_alice")
    bob = await _signup(async_client, "rev_bob")
    alice_entry = await _create(async_client, alice, _SECRET)
    bob_entry = await _create(async_client, bob, "Bob's own page.")
    await _patch(async_client, alice, alice_entry, {"message": _EDITED})

    foreign = await async_client.patch(
        f"/journal/{alice_entry}", json={"classification": "intimate"}, headers=bob
    )

    assert foreign.status_code == HTTPStatus.NOT_FOUND
    assert creek.delete_revisions() == []
    assert (await _row(db_session, alice_entry)).vault_revision == 2
    assert (await _row(db_session, bob_entry)).vault_revision == 1
    assert creek.applied == {str(alice_entry): 2, str(bob_entry): 1}


# --- The #3918 landing recovery carries fresh revisions too -------------------------


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine, as the lifespan's recovery uses."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


async def _recover(session: AsyncSession, creek: RevisionedCreek) -> None:
    """Run the recovery loop's landing step once, past the settle window."""
    client = creek.client()

    async def _client(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        return client

    later = datetime.now(UTC) + LANDING_SETTLE + timedelta(seconds=1)
    await resume_journal_vault_landings(_factory(session), _client, now=later)


async def _cut_short_save(
    async_client: AsyncClient, creek: RevisionedCreek, monkeypatch: pytest.MonkeyPatch, name: str
) -> tuple[dict[str, str], int]:
    """Save while Creek holds its lock, so the budget hands the dial to a continuation."""
    monkeypatch.setattr(journal_router, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", _TEST_BUDGET)
    creek.lock_free.clear()
    headers = await _signup(async_client, name)
    return headers, await _create(async_client, headers, _SECRET)


@pytest.mark.asyncio
async def test_recovery_withdraws_again_with_a_fresh_revision(
    async_client: AsyncClient,
    db_session: AsyncSession,
    creek: RevisionedCreek,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Shutdown mid-landing, then Intimate: the late write is refused; recovery withdraws at 3."""
    headers, entry_id = await _cut_short_save(async_client, creek, monkeypatch, "rev_rec_int")
    await _patch(async_client, headers, entry_id, {"classification": "intimate"})
    await close_deferred_journal_writes()
    creek.lock_free.set()
    await creek.settled()
    assert creek.stored == {}

    await _recover(db_session, creek)

    assert creek.put_revisions() == [1]
    assert creek.delete_revisions() == [2, 3]
    row = await _row(db_session, entry_id)
    assert row.vault_revision == 3
    assert row.vault_landing_at is None


@pytest.mark.asyncio
async def test_recovery_resends_a_live_entry_with_a_fresh_revision(
    async_client: AsyncClient,
    db_session: AsyncSession,
    creek: RevisionedCreek,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A shutdown mid-landing of a live entry: recovery's resend is N+1, never a replay of N."""
    _headers, entry_id = await _cut_short_save(async_client, creek, monkeypatch, "rev_rec_live")
    await close_deferred_journal_writes()
    creek.lock_free.set()
    await creek.settled()

    await _recover(db_session, creek)

    assert creek.put_revisions() == [1, 2]
    assert creek.refused == []
    assert creek.stored == {str(entry_id): _SECRET}
    row = await _row(db_session, entry_id)
    assert row.vault_revision == 2
    assert row.vault_landing_at is None
