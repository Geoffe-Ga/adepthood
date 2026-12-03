"""A save's cut-short ingest can never outlive a later withdrawal (#3905).

A journal save gives its vault replication a foreground budget (#3856). The
question #3905 asked is whether an ingest that budget cut short can land in the
vault *after* a later, separate withdrawal of the same entry -- a move to
Intimate, or a deletion -- leaving that entry's text in the vault for good.

It can, against Creek as it stands (the Creek-Vault checkout at the time of
writing):

- ``PUT /v1/journal-entries/{external_id}`` runs its write in a worker thread
  that a caller's cancellation does not stop:
  ``write_off_loop`` passes ``abandon_on_cancel=False``
  (``creek_mcp/httpapi/deadline.py:81-95``).
- That thread then waits for the journal mutation lock
  (``creek_mcp/tools/journal.py:560``), a ``threading.Lock.acquire(timeout=...)``
  plus ``flock`` (``creek/_fslock.py:317-329``), which grants no order between
  waiters.
- ``DELETE`` on the same path takes the same lock, purges the fragment and
  appends a provenance tombstone (``creek_mcp/httpapi/journal.py:640-686``),
  but nothing on the ingest path ever reads that tombstone, and no request
  carries a version: an ingest that wins the lock second simply recreates the
  fragment.

So the vault double here is faithful to that contract rather than to an ideal
one: an ingest, once dialled, is applied when the double's mutation lock frees,
whether or not its caller is still waiting, and a withdrawal removes only what
is stored when it runs.

What Adepthood can and does own is the order of its own calls: an ingest the
budget outlasted is never cancelled once dialled, and the continuation waits
for its answer before it reconciles under the entry's locks. An entry that may
no longer hold a copy is then withdrawn again, so the late landing is removed
by a withdrawal Creek applies after it.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Final

import pytest
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekVaultClient,
    CreekVaultUnavailableError,
    VaultIngestRequest,
    VaultIngestResult,
    VaultJournalWithdrawResult,
    VaultSendSuspendedError,
)
from main import app
from models.journal_entry import JournalEntry
from models.journal_withdrawal_obligation import (
    OPEN_STATES,
    JournalWithdrawalObligation,
)
from routers import journal as journal_router
from services import journal_vault_landing_recovery as landing_recovery
from services import journal_vault_write
from services.journal_vault_landing import LANDING_SETTLE, settle_landing
from services.journal_vault_landing_recovery import resume_journal_vault_landings
from services.journal_vault_write import (
    close_deferred_journal_writes,
    wait_for_deferred_journal_writes,
)
from tests.test_journal_vault_write import SequencedVaultClient, _signup
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

#: A budget a test can wait past in a moment.
_TEST_BUDGET: Final = 0.05
_SECRET: Final = "Something that later became Intimate."


class _CreekLikeVault(SequencedVaultClient):
    """A vault double that orders an ingest and a withdrawal as Creek ``/v1`` does.

    An ingest is applied only once :attr:`mutation_lock_free` is set -- Creek's
    write thread waiting for its journal mutation lock -- and a caller that
    stops waiting does not stop it: the application is shielded, as a worker
    thread run with ``abandon_on_cancel=False`` is. A withdrawal removes what
    is stored when it runs and records nothing a later ingest consults.
    """

    def __init__(self) -> None:
        """Start with an empty store and the mutation lock held elsewhere."""
        super().__init__()
        self.stored: dict[int, str] = {}
        self.mutation_lock_free = asyncio.Event()
        self._applying: set[asyncio.Task[VaultIngestResult]] = set()

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Receive the ingest, then answer once it has been applied."""
        self.ingest_calls.append(request)
        applying = asyncio.ensure_future(self._apply(request, len(self.ingest_calls)))
        self._applying.add(applying)
        return await asyncio.shield(applying)

    async def _apply(self, request: VaultIngestRequest, number: int) -> VaultIngestResult:
        """Store the body once the mutation lock is this ingest's."""
        await self.mutation_lock_free.wait()
        self.stored[request.entry_id] = request.body
        return VaultIngestResult(stored=True, vault_ref=f"vault-ref-{number}")

    async def withdraw_journal_entry(
        self, entry_id: int, _revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Remove what is stored now, or fail as scripted."""
        self.withdraw_calls.append(entry_id)
        if self.withdraw_error is not None:
            raise self.withdraw_error
        self.stored.pop(entry_id, None)
        return VaultJournalWithdrawResult(withdrawn=True)

    async def applied(self) -> None:
        """Wait until every received ingest has been applied or has failed."""
        await asyncio.gather(*self._applying, return_exceptions=True)


class _RefusingCreekLikeVault(_CreekLikeVault):
    """A :class:`_CreekLikeVault` whose ingest ends in a scripted error once its turn comes."""

    def __init__(self, error: Exception) -> None:
        """Script the error the ingest ends in."""
        super().__init__()
        self._error = error

    async def _apply(self, _request: VaultIngestRequest, _number: int) -> VaultIngestResult:
        """Wait for the lock like any ingest, then fail as scripted."""
        await self.mutation_lock_free.wait()
        raise self._error


class _LateContinuation:
    """Holds the off-request continuation back until the test lets it lock.

    The continuation is a task scheduled by the save; when it gets to take the
    entry's locks is the event loop's and the database's business. Holding it
    here lets a test place another request's critical section first, which in
    production a request on another worker can always do.
    """

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Wrap the continuation's account barrier behind :attr:`may_lock`."""
        self.may_lock = asyncio.Event()
        real_hold = journal_vault_write.hold_account

        @asynccontextmanager
        async def _held_back(session: AsyncSession, user_id: int) -> AsyncIterator[None]:
            await self.may_lock.wait()
            async with real_hold(session, user_id):
                yield

        monkeypatch.setattr(journal_vault_write, "hold_account", _held_back)


@pytest.fixture(autouse=True)
def _recorded_vault_and_short_budget(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Serve the double as a recorded vault, with a budget the test can outwait."""
    bind_every_account_to_a_recorded_vault(monkeypatch)
    monkeypatch.setattr(journal_router, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", _TEST_BUDGET)
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _row(session: AsyncSession, entry_id: int) -> JournalEntry:
    """The persisted entry, read fresh."""
    session.expire_all()
    result = await session.execute(select(JournalEntry).where(col(JournalEntry.id) == entry_id))
    return result.scalar_one()


async def _open_obligations(session: AsyncSession, entry_id: int) -> int:
    """How many open withdrawal obligations the entry has."""
    session.expire_all()
    result = await session.execute(
        select(JournalWithdrawalObligation).where(
            col(JournalWithdrawalObligation.journal_entry_id) == entry_id,
            col(JournalWithdrawalObligation.state).in_(OPEN_STATES),
        )
    )
    return len(result.scalars().all())


async def _save_while_the_vault_is_busy(
    async_client: AsyncClient, vault: _CreekLikeVault, username: str
) -> tuple[dict[str, str], int]:
    """Create a Personal entry whose ingest is dialled but not yet applied."""
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers = await _signup(async_client, username)
    created = await async_client.post(
        "/journal/", json={"message": _SECRET, "classification": "personal"}, headers=headers
    )
    assert created.status_code == HTTPStatus.CREATED
    assert len(vault.ingest_calls) == 1, "the ingest was dialled before the budget ran out"
    assert vault.stored == {}
    return headers, int(created.json()["id"])


async def _let_everything_land(vault: _CreekLikeVault, late: _LateContinuation) -> None:
    """Free the vault's lock, let the abandoned ingest apply, then the continuation run."""
    vault.mutation_lock_free.set()
    await vault.applied()
    late.may_lock.set()
    await wait_for_deferred_journal_writes()


@pytest.mark.asyncio
async def test_an_ingest_that_lands_after_an_intimate_withdrawal_is_withdrawn_again(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Save, budget runs out, move to Intimate, then the old ingest lands: it leaves no copy."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_intimate")

    moved = await async_client.patch(
        f"/journal/{entry_id}", json={"classification": "intimate"}, headers=headers
    )
    assert moved.status_code == HTTPStatus.OK
    assert vault.withdraw_calls == [entry_id]
    await _let_everything_land(vault, late)

    assert entry_id not in vault.stored
    assert vault.withdraw_calls == [entry_id, entry_id]
    row = await _row(db_session, entry_id)
    assert (row.vault_ref, row.vault_destination) == (None, None)
    assert len(vault.ingest_calls) == 1, "an Intimate entry is never sent again"


@pytest.mark.asyncio
async def test_an_unconfirmed_late_withdrawal_leaves_the_marker_the_sweep_retries(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A vault that cannot confirm the second withdrawal leaves a durable marker, not silence."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_unconf")
    moved = await async_client.patch(
        f"/journal/{entry_id}", json={"classification": "intimate"}, headers=headers
    )
    assert moved.status_code == HTTPStatus.OK
    vault.withdraw_error = CreekVaultUnavailableError("down")

    await _let_everything_land(vault, late)

    assert vault.stored == {entry_id: _SECRET}
    assert (await _row(db_session, entry_id)).vault_destination is not None


@pytest.mark.asyncio
async def test_an_ingest_that_lands_after_a_deletion_is_withdrawn_again(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A deleted page's abandoned ingest is withdrawn once it lands, and owes nothing after."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_delete")

    deleted = await async_client.delete(f"/journal/{entry_id}", headers=headers)
    assert deleted.status_code == HTTPStatus.NO_CONTENT
    await _let_everything_land(vault, late)

    assert entry_id not in vault.stored
    assert vault.withdraw_calls == [entry_id, entry_id]
    assert await _open_obligations(db_session, entry_id) == 0


@pytest.mark.asyncio
async def test_an_unconfirmed_late_withdrawal_of_a_deleted_page_is_owed(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The deleted page's late copy becomes an open obligation the sweep works."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_del_unc")
    deleted = await async_client.delete(f"/journal/{entry_id}", headers=headers)
    assert deleted.status_code == HTTPStatus.NO_CONTENT
    vault.withdraw_error = CreekVaultUnavailableError("down")

    await _let_everything_land(vault, late)

    assert vault.stored == {entry_id: _SECRET}
    assert await _open_obligations(db_session, entry_id) == 1


@pytest.mark.asyncio
async def test_an_abandoned_ingest_that_lands_is_adopted_not_sent_twice(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A slow vault is asked once: the continuation records the ingest it was handed."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_adopt")

    await _let_everything_land(vault, late)

    assert len(vault.ingest_calls) == 1
    assert vault.stored == {entry_id: _SECRET}
    row = await _row(db_session, entry_id)
    assert row.vault_ref == "vault-ref-1"
    assert (row.vault_landing_at, row.vault_landing_destination) == (None, None)


@pytest.mark.asyncio
async def test_an_abandoned_ingest_of_a_since_edited_body_is_sent_again(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A late landing of an older body is overwritten with the body the entry holds now."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "late_edit")
    row = await _row(db_session, entry_id)
    row.message = "A newer body."
    db_session.add(row)
    await db_session.commit()

    await _let_everything_land(vault, late)

    assert len(vault.ingest_calls) == 2
    assert vault.stored == {entry_id: "A newer body."}


@pytest.mark.parametrize(
    ("error", "withdrawals"),
    [
        (RuntimeError("an answer the seam does not translate"), 2),
        (VaultSendSuspendedError(), 1),
    ],
    ids=["unknown_failure_may_have_landed", "suspended_sent_nothing"],
)
@pytest.mark.asyncio
async def test_only_a_dial_that_may_have_landed_is_withdrawn_again(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    withdrawals: int,
) -> None:
    """A failure that proves nothing left is not chased; one that proves nothing is."""
    vault = _RefusingCreekLikeVault(error)
    late = _LateContinuation(monkeypatch)
    headers, entry_id = await _save_while_the_vault_is_busy(
        async_client, vault, f"late_fail_{withdrawals}"
    )
    moved = await async_client.patch(
        f"/journal/{entry_id}", json={"classification": "intimate"}, headers=headers
    )
    assert moved.status_code == HTTPStatus.OK

    await _let_everything_land(vault, late)

    assert vault.withdraw_calls == [entry_id] * withdrawals


# --- A shutdown between the dial and its answer (#3918 review) -------------------
#
# The lifespan's shutdown cancels every off-request continuation
# (``close_deferred_journal_writes``). A continuation parked waiting for its
# dialled ingest must neither cancel that dial nor take the reconciliation with
# it: the process is about to exit, so the durable "landing may be in flight"
# stamp the save wrote before dialling is what the recovery loop works later.


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine, as the lifespan's recovery uses."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


def _after_the_settle_window() -> datetime:
    """A recovery clock past the window a live continuation is given to reconcile."""
    return datetime.now(UTC) + LANDING_SETTLE + timedelta(seconds=1)


async def _recover(session: AsyncSession, vault: _CreekLikeVault, now: datetime) -> None:
    """Run the recovery loop's landing step once, against ``vault``."""

    async def _client(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        return vault

    await resume_journal_vault_landings(_factory(session), _client, now=now)


class _CancellationWitnessVault(_CreekLikeVault):
    """A :class:`_CreekLikeVault` that notes whether its caller's dial was ever cancelled.

    Creek applies the write either way; what this records is whether Adepthood
    abandoned the dial it promised to wait for.
    """

    def __init__(self) -> None:
        """Nothing cancelled yet."""
        super().__init__()
        self.dial_cancelled = False

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Answer as the Creek-like vault does, noting a cancelled caller."""
        try:
            return await super().ingest(request)
        except asyncio.CancelledError:
            self.dial_cancelled = True
            raise


@pytest.mark.asyncio
async def test_a_shutdown_mid_landing_leaves_an_obligation_the_recovery_withdraws(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Save, move to Intimate, shut down, then the old ingest lands: recovery removes it."""
    vault = _CreekLikeVault()
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_intimate")
    moved = await async_client.patch(
        f"/journal/{entry_id}", json={"classification": "intimate"}, headers=headers
    )
    assert moved.status_code == HTTPStatus.OK
    assert vault.withdraw_calls == [entry_id]

    await close_deferred_journal_writes()
    vault.mutation_lock_free.set()
    await vault.applied()
    assert vault.stored == {entry_id: _SECRET}, "Creek applied the ingest after the withdrawal"
    assert (await _row(db_session, entry_id)).vault_landing_at is not None

    await _recover(db_session, vault, _after_the_settle_window())

    assert entry_id not in vault.stored
    assert vault.withdraw_calls == [entry_id, entry_id]
    row = await _row(db_session, entry_id)
    assert (row.vault_landing_at, row.vault_landing_destination) == (None, None)
    assert (row.vault_ref, row.vault_destination) == (None, None)
    assert len(vault.ingest_calls) == 1, "an Intimate entry is never sent again"


@pytest.mark.asyncio
async def test_a_shutdown_mid_landing_of_a_deleted_page_is_withdrawn_by_recovery(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A page deleted while its ingest was in flight owes nothing once recovery withdraws it."""
    vault = _CreekLikeVault()
    headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_delete")
    deleted = await async_client.delete(f"/journal/{entry_id}", headers=headers)
    assert deleted.status_code == HTTPStatus.NO_CONTENT

    await close_deferred_journal_writes()
    vault.mutation_lock_free.set()
    await vault.applied()
    await _recover(db_session, vault, _after_the_settle_window())

    assert entry_id not in vault.stored
    assert await _open_obligations(db_session, entry_id) == 0
    assert (await _row(db_session, entry_id)).vault_landing_at is None


@pytest.mark.asyncio
async def test_a_shutdown_mid_landing_of_a_live_entry_is_sent_again_by_recovery(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A still-eligible entry whose answer nobody recorded is treated as owed and re-sent."""
    vault = _CreekLikeVault()
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_live")

    await close_deferred_journal_writes()
    vault.mutation_lock_free.set()
    await vault.applied()
    await _recover(db_session, vault, _after_the_settle_window())

    assert len(vault.ingest_calls) == 2
    assert vault.stored == {entry_id: _SECRET}
    row = await _row(db_session, entry_id)
    assert row.vault_ref == "vault-ref-2"
    assert row.vault_landing_at is None


@pytest.mark.asyncio
async def test_cancelling_a_continuation_does_not_cancel_its_dial(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The continuation's wait is shielded: its dial still gets its answer after shutdown."""
    vault = _CancellationWitnessVault()
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_dial")

    await close_deferred_journal_writes()
    vault.mutation_lock_free.set()
    await vault.applied()
    await asyncio.sleep(0)

    assert not vault.dial_cancelled, "shutdown cancelled the dialled ingest"
    assert vault.stored == {entry_id: _SECRET}
    assert (await _row(db_session, entry_id)).vault_landing_at is not None


@pytest.mark.asyncio
async def test_recovery_leaves_a_landing_its_continuation_may_still_reconcile(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Inside the settle window the stamp is the live continuation's, so recovery waits."""
    vault = _CreekLikeVault()
    late = _LateContinuation(monkeypatch)
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_young")

    await _recover(db_session, vault, datetime.now(UTC))

    assert len(vault.ingest_calls) == 1
    assert (await _row(db_session, entry_id)).vault_landing_at is not None
    await _let_everything_land(vault, late)
    assert (await _row(db_session, entry_id)).vault_landing_at is None


@pytest.mark.asyncio
async def test_a_save_the_vault_answers_in_time_owes_no_landing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The ordinary path clears the stamp it wrote before dialling."""
    vault = _CreekLikeVault()
    vault.mutation_lock_free.set()
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    headers = await _signup(async_client, "in_time")
    created = await async_client.post(
        "/journal/", json={"message": _SECRET, "classification": "personal"}, headers=headers
    )
    assert created.status_code == HTTPStatus.CREATED

    row = await _row(db_session, int(created.json()["id"]))
    assert row.vault_ref == "vault-ref-1"
    assert (row.vault_landing_at, row.vault_landing_destination) == (None, None)


@pytest.mark.asyncio
async def test_a_landing_recovery_cannot_reconcile_stays_for_the_next_tick(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """A vault client that cannot be resolved leaves the stamp, logged by entry id alone."""
    vault = _CreekLikeVault()
    _headers, entry_id = await _save_while_the_vault_is_busy(async_client, vault, "shut_fault")
    await close_deferred_journal_writes()
    vault.mutation_lock_free.set()
    await vault.applied()

    async def _unresolvable(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
        raise HTTPException(status_code=HTTPStatus.SERVICE_UNAVAILABLE)

    with caplog.at_level(logging.WARNING, logger=landing_recovery.__name__):
        await resume_journal_vault_landings(
            _factory(db_session), _unresolvable, now=_after_the_settle_window()
        )

    assert (await _row(db_session, entry_id)).vault_landing_at is not None
    skipped = [r for r in caplog.records if r.getMessage() == landing_recovery.SKIPPED_EVENT]
    assert [getattr(r, "entry_id", None) for r in skipped] == [entry_id]


def test_a_continuation_clears_only_its_own_landing_stamp() -> None:
    """A stamp a later dial replaced is that dial's to clear, not the earlier one's."""
    earlier = datetime(2026, 12, 2, 12, 0, tzinfo=UTC)
    later = earlier + timedelta(seconds=1)
    entry = JournalEntry(
        message="m", user_id=1, vault_landing_at=later, vault_landing_destination="d"
    )

    assert not settle_landing(entry, earlier)
    assert not settle_landing(entry, None)
    assert settle_landing(entry, later), "the replaced-stamp attempts left it in place"
    assert (entry.vault_landing_at, entry.vault_landing_destination) == (None, None)
