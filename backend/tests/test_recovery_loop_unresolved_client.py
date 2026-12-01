"""One account whose vault client cannot be resolved holds back nobody else's run (#3904).

#3897 contained this in the vault-pipeline recovery scan. The corpus-sort and
bulk-import recovery loops had the same shape: resuming a run resolves its
account's vault client first, and a resolver that raised ended the whole tick,
so every run behind the broken one in scan order waited with it, on every tick.

Each scenario here offers three runs, the middle one's resolver raising a
message that quotes a URL and a key. The other two start in the same tick, the
broken one is set aside in one ids-only line, and it is not offered again until
its lease's stale horizon has passed. The tick is injected; nothing sleeps and
no driver really runs.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import cast

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from domain.creek_vault import CreekVaultClient
from models.corpus_sort_run import CorpusSortRun, SortLane, SortRunState
from models.user import User
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from services import corpus_sort_run, vault_bulk_import_run

#: Three accounts, each with one run to resume; the middle one's vault is broken.
_FIRST, _BROKEN, _THIRD = 1, 2, 3
_ACCOUNTS = (_FIRST, _BROKEN, _THIRD)
_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret
_VAULT_URL = "https://vault.example.test"
_API_KEY = "test-key"  # pragma: allowlist secret
#: What the broken account's resolver raises; it must never reach a log line.
_UNRESOLVABLE_DETAIL = f"stored connection for {_VAULT_URL} with key {_API_KEY} is unreadable"
#: The recovery loop's interval between ticks (``main._PROVISIONING_RECOVERY_INTERVAL_SECONDS``).
_NEXT_TICK = timedelta(seconds=30)
#: How long before the first tick the abandoned runs last heartbeat.
_LONG_AGO = timedelta(hours=1)
_ENTRIES = 3
_BATCH = "a1" * 16

#: Lays out the three runs a scenario offers recovery; their ids by account.
_Arrange = Callable[[AsyncSession, datetime], Awaitable[dict[int, int]]]


class _Recovery:
    """A fake resolver and spawner: who was resolved, and whose driver was started."""

    def __init__(self) -> None:
        """Start with nothing resolved and nothing started."""
        self.resolved: list[int] = []
        self.started: list[int] = []
        self.client = cast("CreekVaultClient", object())

    async def resolve(self, _session: AsyncSession, user_id: int) -> CreekVaultClient:
        """Hand back a client, except for the broken account, whose resolver quotes secrets."""
        self.resolved.append(user_id)
        if user_id == _BROKEN:
            raise ValueError(_UNRESOLVABLE_DETAIL)
        return self.client

    def spawn(self, _factory: object, run_id: int, _owner: str, client: object) -> None:
        """Note the run a driver would have been started for, without running it."""
        assert client is self.client
        self.started.append(run_id)


def _sessions_beside(db_session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Independent sessions over the scenario's database."""
    assert db_session.bind is not None
    return async_sessionmaker(db_session.bind, class_=AsyncSession, expire_on_commit=False)


async def _accounts(db_session: AsyncSession) -> None:
    """The three accounts whose runs recovery is offered."""
    for user_id in _ACCOUNTS:
        db_session.add(
            User(
                id=user_id, email=f"unresolved-{user_id}@example.com", password_hash=_PASSWORD_HASH
            )
        )
    await db_session.commit()


def _assert_set_aside_quietly(
    caplog: pytest.LogCaptureFixture, event: str, *, run_id: int | None, user_id: int
) -> None:
    """One ids-only line names the set-aside run; nothing anywhere quotes the resolver."""
    unresolved = [r for r in caplog.records if r.getMessage() == event]
    assert len(unresolved) == 1
    assert unresolved[0].__dict__["user_id"] == user_id
    assert unresolved[0].__dict__["run_id"] == run_id
    assert unresolved[0].__dict__["error"] == "ValueError"
    assert unresolved[0].exc_info is None
    for record in caplog.records:
        assert record.exc_info is None
        assert _API_KEY not in record.getMessage()
        assert _UNRESOLVABLE_DETAIL not in str(record.__dict__)


async def _sort_runs(db_session: AsyncSession, heartbeat_at: datetime) -> dict[int, int]:
    """One sort run per account, abandoned by a driver that last beat at ``heartbeat_at``."""
    runs = {
        user_id: CorpusSortRun(
            user_id=user_id,
            lane=SortLane.APP_PROVIDER.value,
            state=SortRunState.RUNNING.value,
            entries_total=_ENTRIES,
            owner_id="f" * 32,
            heartbeat_at=heartbeat_at,
        )
        for user_id in _ACCOUNTS
    }
    db_session.add_all(runs.values())
    await db_session.commit()
    return {user_id: cast("int", run.id) for user_id, run in runs.items()}


@pytest.mark.asyncio
async def test_a_sort_run_whose_client_cannot_be_resolved_does_not_hold_back_the_rest(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The bad sort run is logged by id and cooled down; its neighbours resume in the same tick."""
    await _accounts(db_session)
    tick = datetime.now(UTC)
    run_ids = await _sort_runs(db_session, tick - _LONG_AGO)
    recovery = _Recovery()
    monkeypatch.setattr(corpus_sort_run, "_spawn", recovery.spawn)
    factory = _sessions_beside(db_session)
    caplog.set_level(logging.INFO)

    await corpus_sort_run.resume_corpus_sort_runs(factory, recovery.resolve, now=tick)

    assert recovery.resolved == list(_ACCOUNTS)
    assert recovery.started == [run_ids[_FIRST], run_ids[_THIRD]]
    _assert_set_aside_quietly(
        caplog, corpus_sort_run.UNRESOLVED_EVENT, run_id=run_ids[_BROKEN], user_id=_BROKEN
    )

    await corpus_sort_run.resume_corpus_sort_runs(factory, recovery.resolve, now=tick + _NEXT_TICK)

    assert recovery.resolved == list(_ACCOUNTS)

    past_horizon = tick + corpus_sort_run.STALE_AFTER + timedelta(seconds=1)
    await corpus_sort_run.resume_corpus_sort_runs(factory, recovery.resolve, now=past_horizon)

    assert recovery.resolved.count(_BROKEN) == 2


async def _bulk_runs(db_session: AsyncSession, **fields: object) -> dict[int, int]:
    """One bulk-import run per account, in the state ``fields`` describe."""
    runs = {
        user_id: VaultBulkImportRun(user_id=user_id, batch_id=_BATCH, landed=_ENTRIES, **fields)
        for user_id in _ACCOUNTS
    }
    db_session.add_all(runs.values())
    await db_session.commit()
    return {user_id: cast("int", run.id) for user_id, run in runs.items()}


async def _abandoned(db_session: AsyncSession, tick: datetime) -> dict[int, int]:
    """Running rows whose driver died long before ``tick``."""
    return await _bulk_runs(
        db_session,
        state=BulkImportRunState.RUNNING.value,
        owner_id="f" * 32,
        heartbeat_at=tick - _LONG_AGO,
    )


async def _queued(db_session: AsyncSession, _tick: datetime) -> dict[int, int]:
    """Rows waiting their turn, with nothing running for their account."""
    return await _bulk_runs(db_session, state=BulkImportRunState.QUEUED.value)


@pytest.mark.parametrize("arrange", [_abandoned, _queued], ids=["stale", "queued"])
@pytest.mark.asyncio
async def test_a_bulk_import_run_whose_client_cannot_be_resolved_does_not_hold_back_the_rest(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    arrange: _Arrange,
) -> None:
    """Both recovery doors -- a stale run and a queued one -- set the bad run aside alone."""
    await _accounts(db_session)
    tick = datetime.now(UTC)
    run_ids = await arrange(db_session, tick)
    recovery = _Recovery()
    monkeypatch.setattr(vault_bulk_import_run, "_spawn", recovery.spawn)
    factory = _sessions_beside(db_session)
    caplog.set_level(logging.INFO)

    await vault_bulk_import_run.resume_bulk_import_runs(factory, recovery.resolve, now=tick)

    assert recovery.resolved == list(_ACCOUNTS)
    assert recovery.started == [run_ids[_FIRST], run_ids[_THIRD]]
    _assert_set_aside_quietly(
        caplog, vault_bulk_import_run.UNRESOLVED_EVENT, run_id=run_ids[_BROKEN], user_id=_BROKEN
    )

    await vault_bulk_import_run.resume_bulk_import_runs(
        factory, recovery.resolve, now=tick + _NEXT_TICK
    )

    assert recovery.resolved == list(_ACCOUNTS)

    past_horizon = tick + vault_bulk_import_run.STALE_AFTER + timedelta(seconds=1)
    await vault_bulk_import_run.resume_bulk_import_runs(factory, recovery.resolve, now=past_horizon)

    assert recovery.resolved.count(_BROKEN) == 2
