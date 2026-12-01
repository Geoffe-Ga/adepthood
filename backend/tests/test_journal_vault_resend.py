"""An entry whose vault copy is missing or stale is marked, and re-sent by the loop (#3881).

Postgres is the journal's system of record and the vault copy a replica. These
tests drive a scripted vault that refuses once and pin that the replica
converges with nobody pressing anything:

* **Marked, durably.** A failed first send leaves ``vault_ref`` NULL; a failed
  re-send after an edit leaves ``vault_ingested_version`` behind
  ``content_version``. Either is owed (:func:`vault_copy_owed`), and the sort
  counts it.
* **Re-sent by the loop.** One tick of
  :func:`~services.journal_vault_resend.resend_owed_journal_entries` sends the
  current text and the entry stops being owed.
* **Never for what must not go.** Intimate entries, accounts without standing
  consent, and entries whose deletion is in progress are not sent.
* **Patient.** A vault that cannot take writing is left alone for a growing
  wait, then tried again.
* **Tenant-tight.** Each account's owed entries reach its own vault and no other.

Deterministic: no sleeps, and the backoff reads an injected clock.
"""

from __future__ import annotations

from collections.abc import Iterator
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultUnavailableError,
    VaultIngestRequest,
    VaultIngestResult,
)
from main import app
from models.journal_entry import JournalEntry
from models.journal_withdrawal_obligation import JournalWithdrawalState
from services.corpus_consent import set_consent
from services.corpus_ingest import INGEST_SOURCE
from services.corpus_vault_sort import count_vault_pending
from services.journal_vault_resend import (
    RESEND_BACKOFF_BASE_SECONDS,
    ResendBackoff,
    ResolveClient,
    resend_owed_journal_entries,
)
from services.journal_withdrawal_obligation import record_obligation
from services.user_vault_config import store_vault_config
from tests.test_journal_vault_write import SequencedVaultClient

_PASSWORD = "secret12345"  # pragma: allowlist secret
_KEY = "resend-vault-key-0123456789"  # pragma: allowlist secret
_FIRST = "Eight o'clock: the first draft of this morning."
_EDITED = "Nine o'clock: what I actually meant to say."


class _RefusesNext(SequencedVaultClient):
    """A vault that ingests normally, refusing the next ``refusals`` ingests as unavailable."""

    def __init__(self) -> None:
        """Ingest everything until told to refuse."""
        super().__init__(
            capabilities=frozenset({CreekCapability.JOURNAL, CreekCapability.JOURNAL_WITHDRAW})
        )
        self.refusals = 0

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Record, then refuse while refusals remain; else store under one stable ref."""
        self.ingest_calls.append(request)
        if self.refusals > 0:
            self.refusals -= 1
            raise CreekVaultUnavailableError("creek vault call failed: creek.journal")
        return VaultIngestResult(stored=True, vault_ref=f"frag-{request.entry_id}")

    def bodies_for(self, entry_id: int) -> list[str]:
        """Every body this vault was offered for ``entry_id``, in order."""
        return [call.body for call in self.ingest_calls if call.entry_id == entry_id]


class _Clock:
    """A clock a test moves by hand."""

    def __init__(self) -> None:
        """Start at zero."""
        self.now = 0.0

    def __call__(self) -> float:
        """The current reading."""
        return self.now


async def _signup(client: AsyncClient, name: str) -> tuple[dict[str, str], int]:
    """A fresh account: its bearer header and id."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


async def _vault_bound(
    session: AsyncSession, user_id: int, name: str, *, consent: bool = True
) -> None:
    """Connect a vault of the account's own and, by default, grant standing journal consent."""
    await store_vault_config(
        session, user_id, vault_url=f"https://{name}.vaults.example", api_key=_KEY
    )
    if consent:
        await set_consent(session, user_id=user_id, source=INGEST_SOURCE, granted=True)
    await session.commit()


async def _row(session: AsyncSession, entry_id: int) -> JournalEntry:
    """The entry's row as it stands now."""
    result = await session.execute(
        select(JournalEntry)
        .where(col(JournalEntry.id) == entry_id)
        .execution_options(populate_existing=True)
    )
    return result.scalar_one()


def _owed(entry: JournalEntry) -> bool:
    """The owed predicate, read off one row."""
    return entry.vault_ref is None or (
        entry.vault_ingested_version is None or entry.vault_ingested_version < entry.content_version
    )


def _resolver(clients: dict[int, CreekVaultClient]) -> ResolveClient:
    """Resolve each account to its own scripted vault, as the per-user resolver does."""

    async def _resolve(_session: AsyncSession, user_id: int) -> CreekVaultClient:
        return clients[user_id]

    return _resolve


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


async def _write(
    client: AsyncClient, headers: dict[str, str], vault: _RefusesNext, message: str
) -> int:
    """Create a personal entry through the real route; its id."""
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    response = await client.post(
        "/journal/", json={"message": message, "classification": "personal"}, headers=headers
    )
    assert response.status_code == HTTPStatus.CREATED
    return int(response.json()["id"])


async def _edit(
    client: AsyncClient, headers: dict[str, str], vault: _RefusesNext, entry_id: int
) -> None:
    """Edit the entry's text through the real route."""
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    response = await client.patch(
        f"/journal/{entry_id}", json={"message": _EDITED}, headers=headers
    )
    assert response.status_code == HTTPStatus.OK


@pytest.fixture(autouse=True)
def _clear_overrides() -> Iterator[None]:
    """Leave the app's vault dependency as it was found."""
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest.mark.asyncio
async def test_a_failed_resend_after_an_edit_is_marked_and_the_loop_sends_the_new_text(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Edit at 09:00 fails to reach the vault; the next tick sends the 09:00 text."""
    headers, user_id = await _signup(async_client, "resend_edit")
    await _vault_bound(db_session, user_id, "resend-edit")
    vault = _RefusesNext()
    entry_id = await _write(async_client, headers, vault, _FIRST)
    assert not _owed(await _row(db_session, entry_id))

    vault.refusals = 1
    await _edit(async_client, headers, vault, entry_id)

    stale = await _row(db_session, entry_id)
    assert stale.vault_ref == f"frag-{entry_id}"
    assert _owed(stale)
    assert await count_vault_pending(db_session, user_id) == 1

    await resend_owed_journal_entries(
        _factory(db_session), _resolver({user_id: vault}), backoff=ResendBackoff()
    )

    current = await _row(db_session, entry_id)
    assert not _owed(current)
    assert vault.bodies_for(entry_id)[-1] == _EDITED
    assert await count_vault_pending(db_session, user_id) == 0


@pytest.mark.asyncio
async def test_a_failed_first_send_is_sent_by_the_loop(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A save whose only send failed is owed, and the loop lands it without a Sort press."""
    headers, user_id = await _signup(async_client, "resend_first")
    await _vault_bound(db_session, user_id, "resend-first")
    vault = _RefusesNext()
    vault.refusals = 1
    entry_id = await _write(async_client, headers, vault, _FIRST)
    assert (await _row(db_session, entry_id)).vault_ref is None

    await resend_owed_journal_entries(
        _factory(db_session), _resolver({user_id: vault}), backoff=ResendBackoff()
    )

    landed = await _row(db_session, entry_id)
    assert landed.vault_ref == f"frag-{entry_id}"
    assert not _owed(landed)


@pytest.mark.asyncio
async def test_a_title_only_edit_bumps_no_version_and_owes_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Only the text and the tier are what the vault holds; a title is not re-sent."""
    headers, user_id = await _signup(async_client, "resend_title")
    await _vault_bound(db_session, user_id, "resend-title")
    vault = _RefusesNext()
    entry_id = await _write(async_client, headers, vault, _FIRST)
    before = (await _row(db_session, entry_id)).content_version

    response = await async_client.patch(
        f"/journal/{entry_id}", json={"title": "A new title"}, headers=headers
    )

    assert response.status_code == HTTPStatus.OK
    row = await _row(db_session, entry_id)
    assert row.content_version == before
    assert not _owed(row)


@pytest.mark.asyncio
async def test_intimate_entries_and_unconsented_accounts_are_never_sent(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The loop sends nothing Intimate, and nothing of an account without standing consent."""
    headers, user_id = await _signup(async_client, "resend_intimate")
    await _vault_bound(db_session, user_id, "resend-intimate")
    _other_headers, unconsented = await _signup(async_client, "resend_unconsented")
    await _vault_bound(db_session, unconsented, "resend-unconsented", consent=False)
    vault, other = _RefusesNext(), _RefusesNext()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    response = await async_client.post(
        "/journal/", json={"message": "Mine alone.", "classification": "intimate"}, headers=headers
    )
    assert response.status_code == HTTPStatus.CREATED
    db_session.add(JournalEntry(sender="user", user_id=unconsented, message="not agreed to"))
    await db_session.commit()

    await resend_owed_journal_entries(
        _factory(db_session),
        _resolver({user_id: vault, unconsented: other}),
        backoff=ResendBackoff(),
    )

    assert vault.ingest_calls == []
    assert other.ingest_calls == []


@pytest.mark.asyncio
async def test_a_withdrawal_in_progress_wins_over_a_pending_resend(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """An entry whose deletion waits on its vault is never re-sent to it."""
    headers, user_id = await _signup(async_client, "resend_withdraw")
    await _vault_bound(db_session, user_id, "resend-withdraw")
    vault = _RefusesNext()
    entry_id = await _write(async_client, headers, vault, _FIRST)
    vault.refusals = 1
    await _edit(async_client, headers, vault, entry_id)
    assert _owed(await _row(db_session, entry_id))
    await record_obligation(
        db_session,
        user_id=user_id,
        entry_id=entry_id,
        state=JournalWithdrawalState.PENDING_DELETE,
        destination=(await _row(db_session, entry_id)).vault_destination,
    )
    await db_session.commit()
    sends_before = len(vault.ingest_calls)

    await resend_owed_journal_entries(
        _factory(db_session), _resolver({user_id: vault}), backoff=ResendBackoff()
    )

    assert len(vault.ingest_calls) == sends_before


@pytest.mark.asyncio
async def test_a_vault_that_cannot_take_writing_is_backed_off_then_tried_again(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A vault that cannot take writing is waited out, then tried again."""
    headers, user_id = await _signup(async_client, "resend_backoff")
    await _vault_bound(db_session, user_id, "resend-backoff")
    vault = _RefusesNext()
    vault.refusals = 1
    entry_id = await _write(async_client, headers, vault, _FIRST)
    vault.refusals = 2
    clock = _Clock()
    backoff = ResendBackoff(clock=clock)
    resolve = _resolver({user_id: vault})

    await resend_owed_journal_entries(_factory(db_session), resolve, backoff=backoff)
    assert len(vault.bodies_for(entry_id)) == 2
    assert user_id in backoff.waiting()

    clock.now = RESEND_BACKOFF_BASE_SECONDS - 1
    await resend_owed_journal_entries(_factory(db_session), resolve, backoff=backoff)
    assert len(vault.bodies_for(entry_id)) == 2

    clock.now = RESEND_BACKOFF_BASE_SECONDS + 1
    await resend_owed_journal_entries(_factory(db_session), resolve, backoff=backoff)
    assert len(vault.bodies_for(entry_id)) == 3
    assert user_id in backoff.waiting()

    clock.now += 2 * RESEND_BACKOFF_BASE_SECONDS + 1
    await resend_owed_journal_entries(_factory(db_session), resolve, backoff=backoff)
    assert not _owed(await _row(db_session, entry_id))
    assert user_id not in backoff.waiting()


@pytest.mark.asyncio
async def test_each_accounts_owed_entries_reach_only_its_own_vault(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Account B's owed entries are never sent to account A's vault, nor A's to B's."""
    alice_headers, alice = await _signup(async_client, "resend_alice")
    bob_headers, bob = await _signup(async_client, "resend_bob")
    await _vault_bound(db_session, alice, "resend-alice")
    await _vault_bound(db_session, bob, "resend-bob")
    alice_vault, bob_vault = _RefusesNext(), _RefusesNext()
    alice_vault.refusals = bob_vault.refusals = 1
    alice_entry = await _write(async_client, alice_headers, alice_vault, "Alice's page.")
    bob_entry = await _write(async_client, bob_headers, bob_vault, "Bob's page.")

    await resend_owed_journal_entries(
        _factory(db_session),
        _resolver({alice: alice_vault, bob: bob_vault}),
        backoff=ResendBackoff(),
    )

    assert {call.entry_id for call in alice_vault.ingest_calls} == {alice_entry}
    assert {call.entry_id for call in bob_vault.ingest_calls} == {bob_entry}
    assert not _owed(await _row(db_session, alice_entry))
    assert not _owed(await _row(db_session, bob_entry))


@pytest.mark.asyncio
async def test_an_account_with_no_vault_is_never_visited(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Writing with no vault to be in is owed to nobody; the resolver is never asked."""
    _headers, user_id = await _signup(async_client, "resend_lone")
    await set_consent(db_session, user_id=user_id, source=INGEST_SOURCE, granted=True)
    db_session.add(JournalEntry(sender="user", user_id=user_id, message="no vault for this"))
    await db_session.commit()
    asked: list[int] = []

    async def _resolve(_session: AsyncSession, asked_for: int) -> CreekVaultClient:
        asked.append(asked_for)
        return _RefusesNext()

    await resend_owed_journal_entries(_factory(db_session), _resolve, backoff=ResendBackoff())

    assert asked == []
