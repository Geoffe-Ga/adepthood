"""A Finish does not wait out a background re-send's whole vault dial.

On 2026-12-22 a Finish on a vault-bound account hung. Every journal save takes
the account barrier, and so does each background re-send of an owed entry
(:mod:`services.journal_vault_resend`) and each corpus sort send, which held it
across a vault ingest with no bound but the vault's own whole-request deadline.
A save asked for while one of those dials was out waited the whole dial, and a
busy vault's dial can outlast the phone's whole save timeout.

A background send now gives its dial the save's own foreground budget and
hands a dial that outruns it to the off-request continuation, as a save does,
so a save waits at most one such budget behind it.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterator, Sequence
from http import HTTPStatus
from typing import Final

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultUnavailableError,
    VaultClassificationPass,
    VaultIngestRequest,
    VaultIngestResult,
    VaultPipelineJob,
)
from main import app
from models.journal_entry import JournalEntry
from routers import journal as journal_router
from services import journal_finish_classify as finish_classify
from services import journal_vault_write
from services.corpus_consent import set_consent
from services.corpus_ingest import INGEST_SOURCE
from services.journal_vault_resend import (
    ResendBackoff,
    ResolveClient,
    resend_owed_journal_entries,
)
from services.journal_vault_write import wait_for_deferred_journal_writes
from services.user_vault_config import store_vault_config
from tests.test_journal_vault_write import SequencedVaultClient

_PASSWORD = "secret12345"  # pragma: allowlist secret
_KEY = "finish-behind-vault-key-0123456789"  # pragma: allowlist secret

#: How long the busy vault takes over the background re-send's ingest.
_SLOW_INGEST_SECONDS: Final = 3.0
#: The save's foreground budget, shrunk so the test runs in a second or two.
_BUDGET_SECONDS: Final = 0.2
#: What the Finish may take: its budget behind the re-send plus its own, and slack.
_FINISH_BOUND_SECONDS: Final = 1.5


class _BusyVault(SequencedVaultClient):
    """Ingests everything, slowly for the owed entry, after refusing its first send."""

    def __init__(self) -> None:
        """Refuse nothing yet; no entry is slow yet."""
        super().__init__(
            capabilities=frozenset({CreekCapability.JOURNAL, CreekCapability.JOURNAL_WITHDRAW})
        )
        self.refusals = 0
        self.slow_entry: int | None = None
        self.slow_started = asyncio.Event()
        self.own_job_running = False
        self.submits_started = asyncio.Event()
        self.scoped_passes: list[tuple[int, ...]] = []
        self.stored: dict[int, str] = {}

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Refuse while refusals remain; take a long time over the slow entry."""
        self.ingest_calls.append(request)
        if self.refusals > 0:
            self.refusals -= 1
            raise CreekVaultUnavailableError("creek vault call failed: creek.journal")
        if request.entry_id == self.slow_entry:
            self.slow_started.set()
            await asyncio.sleep(_SLOW_INGEST_SECONDS)
        self.stored[request.entry_id] = request.body
        return VaultIngestResult(stored=True, vault_ref=f"frag-{request.entry_id}")

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Hold a scoped pass while the consumer's own job runs, as Creek does."""
        self.submits_started.set()
        if self.own_job_running:
            await asyncio.sleep(_SLOW_INGEST_SECONDS)
        self.scoped_passes.append(tuple(entry_ids))
        return VaultClassificationPass(
            total=1,
            classified=1,
            preserved_manual=0,
            preserved_llm=0,
            privacy_tiers_assigned=0,
            retiered=0,
            praxis_marked=0,
            tags_extracted=0,
            complete=True,
        )


@pytest.fixture(autouse=True)
def _clear_overrides() -> Iterator[None]:
    """Leave the app's vault dependency as it was found."""
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _signup(client: AsyncClient, name: str) -> tuple[dict[str, str], int]:
    """A fresh account: its bearer header and id."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


async def _write(client: AsyncClient, headers: dict[str, str], message: str) -> int:
    """Create a personal entry through the real route; its id."""
    response = await client.post(
        "/journal/", json={"message": message, "classification": "personal"}, headers=headers
    )
    assert response.status_code == HTTPStatus.CREATED, response.text
    return int(response.json()["id"])


def _resolver(vault: CreekVaultClient) -> ResolveClient:
    """Resolve every account to the one scripted vault."""

    async def _resolve(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        return vault

    return _resolve


@pytest.mark.asyncio
async def test_a_finish_waits_at_most_a_budget_behind_a_background_resend(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A re-send dialling a busy vault no longer holds the account barrier for the whole dial."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, user_id = await _signup(concurrent_async_client, "finish_behind_resend")
    async with concurrent_session_factory() as session:
        await store_vault_config(
            session, user_id, vault_url="https://finish-behind.vaults.example", api_key=_KEY
        )
        await set_consent(session, user_id=user_id, source=INGEST_SOURCE, granted=True)
        await session.commit()
    vault.refusals = 1
    owed = await _write(concurrent_async_client, headers, "An entry whose first send failed.")
    draft = await _write(concurrent_async_client, headers, "The entry I am about to finish.")
    vault.slow_entry = owed

    resend = asyncio.create_task(
        resend_owed_journal_entries(
            concurrent_session_factory, _resolver(vault), backoff=ResendBackoff()
        )
    )
    await asyncio.wait_for(vault.slow_started.wait(), _FINISH_BOUND_SECONDS)
    started = time.monotonic()
    finished = await concurrent_async_client.patch(
        f"/journal/{draft}", json={"status": "finished"}, headers=headers
    )
    elapsed = time.monotonic() - started
    await resend
    await wait_for_deferred_journal_writes()

    assert finished.status_code == HTTPStatus.OK, finished.text
    assert elapsed < _FINISH_BOUND_SECONDS, f"the Finish waited {elapsed:.1f}s behind the re-send"
    async with concurrent_session_factory() as session:
        row = (
            await session.execute(select(JournalEntry).where(col(JournalEntry.id) == owed))
        ).scalar_one()
    assert row.vault_ref == f"frag-{owed}", "the cut-short re-send still lands"


def _patch_budgets(monkeypatch: pytest.MonkeyPatch) -> None:
    """Shrink the foreground budget and the pass's barrier hold the same way."""
    monkeypatch.setattr(
        journal_vault_write, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", _BUDGET_SECONDS
    )
    monkeypatch.setattr(journal_router, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", _BUDGET_SECONDS)
    monkeypatch.setattr(finish_classify, "FINISH_PASS_BARRIER_SECONDS", _BUDGET_SECONDS)


async def _bound_account(
    client: AsyncClient, factory: async_sessionmaker[AsyncSession], name: str
) -> tuple[dict[str, str], int]:
    """A vault-bound account with standing journal consent."""
    headers, user_id = await _signup(client, name)
    async with factory() as session:
        await store_vault_config(
            session, user_id, vault_url=f"https://{name}.vaults.example", api_key=_KEY
        )
        await set_consent(session, user_id=user_id, source=INGEST_SOURCE, granted=True)
        await session.commit()
    return headers, user_id


async def _timed_patch(
    client: AsyncClient, headers: dict[str, str], entry_id: int, body: dict[str, str]
) -> float:
    """PATCH the entry and return how long the answer took, asserting it saved."""
    started = time.monotonic()
    response = await client.patch(f"/journal/{entry_id}", json=body, headers=headers)
    elapsed = time.monotonic() - started
    assert response.status_code == HTTPStatus.OK, response.text
    return elapsed


@pytest.mark.asyncio
async def test_a_save_after_a_finish_does_not_wait_out_the_vaults_own_job(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The Finish's background pass lets the barrier go while Creek holds its submit."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    vault.own_job_running = True
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, _ = await _bound_account(
        concurrent_async_client, concurrent_session_factory, "save_after_finish"
    )
    first = await _write(concurrent_async_client, headers, "The first entry, finished.")
    second = await _write(concurrent_async_client, headers, "The second entry, still a draft.")
    await _timed_patch(concurrent_async_client, headers, first, {"status": "finished"})
    await asyncio.wait_for(vault.submits_started.wait(), _FINISH_BOUND_SECONDS)

    elapsed = await _timed_patch(
        concurrent_async_client, headers, second, {"message": "The second entry, edited."}
    )
    await wait_for_deferred_journal_writes()

    assert elapsed < _FINISH_BOUND_SECONDS, f"the save waited {elapsed:.1f}s behind the pass"
    assert vault.scoped_passes == [(first,)], "the submit Creek held still lands"


@pytest.mark.asyncio
async def test_a_finish_waits_a_bounded_time_behind_every_background_holder_at_once(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A re-send and an earlier Finish's pass both out on a busy vault: one budget each."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    vault.own_job_running = True
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, _ = await _bound_account(
        concurrent_async_client, concurrent_session_factory, "finish_behind_all"
    )
    vault.refusals = 1
    owed = await _write(concurrent_async_client, headers, "An entry whose first send failed.")
    earlier = await _write(concurrent_async_client, headers, "An entry finished a moment ago.")
    draft = await _write(concurrent_async_client, headers, "The entry I am about to finish.")
    vault.slow_entry = owed
    await _timed_patch(concurrent_async_client, headers, earlier, {"status": "finished"})
    resend = asyncio.create_task(
        resend_owed_journal_entries(
            concurrent_session_factory, _resolver(vault), backoff=ResendBackoff()
        )
    )
    await asyncio.wait_for(vault.slow_started.wait(), _FINISH_BOUND_SECONDS)

    elapsed = await _timed_patch(concurrent_async_client, headers, draft, {"status": "finished"})
    await resend
    await wait_for_deferred_journal_writes()

    # Two holders ahead of it and its own replication: three budgets and slack.
    assert elapsed < _FINISH_BOUND_SECONDS, f"the Finish waited {elapsed:.1f}s in all"
    assert sorted(vault.scoped_passes) == sorted([(earlier,), (draft,)])
    assert vault.stored[owed] == "An entry whose first send failed."


@pytest.mark.asyncio
async def test_a_cut_short_resend_never_lands_text_older_than_a_later_edit(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The re-send's continuation reconciles to the text current when it lands."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, _ = await _bound_account(
        concurrent_async_client, concurrent_session_factory, "resend_then_edit"
    )
    vault.refusals = 1
    owed = await _write(concurrent_async_client, headers, "Eight o'clock, the old text.")
    vault.slow_entry = owed
    resend = asyncio.create_task(
        resend_owed_journal_entries(
            concurrent_session_factory, _resolver(vault), backoff=ResendBackoff()
        )
    )
    await asyncio.wait_for(vault.slow_started.wait(), _FINISH_BOUND_SECONDS)
    vault.slow_entry = None

    await _timed_patch(concurrent_async_client, headers, owed, {"message": "Nine o'clock, new."})
    await resend
    await wait_for_deferred_journal_writes()

    assert vault.stored[owed] == "Nine o'clock, new."
    async with concurrent_session_factory() as session:
        row = (
            await session.execute(select(JournalEntry).where(col(JournalEntry.id) == owed))
        ).scalar_one()
    assert row.vault_ingested_version == row.content_version


@pytest.mark.asyncio
async def test_a_cut_short_resend_is_withdrawn_when_the_entry_went_intimate(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An entry made Intimate while its re-send was out ends with no vault copy."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, _ = await _bound_account(
        concurrent_async_client, concurrent_session_factory, "resend_then_intimate"
    )
    vault.refusals = 1
    owed = await _write(concurrent_async_client, headers, "Something I will take back.")
    vault.slow_entry = owed
    resend = asyncio.create_task(
        resend_owed_journal_entries(
            concurrent_session_factory, _resolver(vault), backoff=ResendBackoff()
        )
    )
    await asyncio.wait_for(vault.slow_started.wait(), _FINISH_BOUND_SECONDS)

    await _timed_patch(concurrent_async_client, headers, owed, {"classification": "intimate"})
    await resend
    await wait_for_deferred_journal_writes()

    assert owed in vault.withdraw_calls, "the late copy was withdrawn"
    async with concurrent_session_factory() as session:
        row = (
            await session.execute(select(JournalEntry).where(col(JournalEntry.id) == owed))
        ).scalar_one()
    assert row.vault_ref is None


@pytest.mark.asyncio
async def test_a_resend_stops_its_batch_after_a_cut_short_dial(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One slow dial out at a time: the tick does not open a second beside it."""
    _patch_budgets(monkeypatch)
    vault = _BusyVault()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers, _ = await _bound_account(
        concurrent_async_client, concurrent_session_factory, "resend_stops"
    )
    vault.refusals = 2
    first = await _write(concurrent_async_client, headers, "Owed one.")
    second = await _write(concurrent_async_client, headers, "Owed two.")
    # The tick sends newest first, so the newer entry is the one that dials slowly.
    vault.slow_entry = second
    before = len(vault.ingest_calls)

    await resend_owed_journal_entries(
        concurrent_session_factory, _resolver(vault), backoff=ResendBackoff()
    )
    dialled = [call.entry_id for call in vault.ingest_calls[before:]]
    await wait_for_deferred_journal_writes()

    assert dialled == [second], dialled
    assert first not in vault.stored
