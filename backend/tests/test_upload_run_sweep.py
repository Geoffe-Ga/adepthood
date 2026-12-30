"""The server finishes an upload run it stops hearing from (#3810).

A document sent with ``upload_run`` drives no pass of its own (#3773); the run's
one ``bulk_import`` pass is started by the client's press of
``/corpus/import/complete`` once its queue drains. A tab closed mid-run never
presses, so its landed documents were never classified or linked. Now each
receipt keeps the run it came in, and the recovery loop's sweep starts the
run's pass once its newest receipt is older than the idle window, through the
same ``start_or_join`` the press uses.

The properties pinned here:

* **The receipt names its run.** ``record_upload_receipt`` writes
  ``UploadedDocument.run_id``; a document sent on its own names none.
* **A quiet run gets its one pass,** with ``landed`` the run's accepted
  documents; a run still within the idle window is left to its client.
* **One pass per run.** A late press joins the row the sweep started; a sweep
  after a press does nothing.
* **Nothing accepted, nothing started.**
* **Per account.** One account's run id never starts or joins another's run.
* **Contained.** An account whose vault cannot be resolved is passed over in
  one ids-only line; the others are still started.

Every tick is injected and receipts carry explicit instants: nothing sleeps.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import cast

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.corpus_import import ImportDestination
from domain.creek_vault import CreekVaultClient, VaultUploadStatus
from main import app
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineRun
from services import corpus_sort_run, upload_run_sweep, vault_bulk_import_run
from services.creek_vault_pipeline import VaultPipelineTrigger
from tests.support.tick_vault import tick_while_bulk_runs_wait
from tests.test_corpus_import_complete import (
    _BATCH,
    _CONTENT_B64,
    _IMPORT_PATH,
    _OTHER_BATCH,
    _complete,
    _import,
    _signup,
)
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

#: When the scenario's last receipt was written.
_LAST_RECEIPT = datetime(2026, 12, 10, 21, 0, tzinfo=UTC)
#: A tick just past the idle window after the last receipt.
_QUIET = _LAST_RECEIPT + upload_run_sweep.UPLOAD_RUN_IDLE_WINDOW + timedelta(seconds=1)
_EARLIER = timedelta(minutes=5)
_ACCEPTED = VaultUploadStatus.ACCEPTED.value
_DEGRADED = VaultUploadStatus.DEGRADED.value
_RESOLVER_SECRET = (
    "stored connection with key sk-not-real is unreadable"  # pragma: allowlist secret
)


@pytest.fixture
def vault() -> Iterator[_PipelineVaultDouble]:
    """Serve a pipeline-capable vault for one test."""
    double = _PipelineVaultDouble()
    app.dependency_overrides[get_creek_vault_client] = lambda: double
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest_asyncio.fixture(autouse=True)
async def _settle(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    """Tick a run's pass while its driver waits, and leave no driver alive past the test."""
    tick_while_bulk_runs_wait(monkeypatch)
    yield
    await vault_bulk_import_run.close_bulk_import_tasks()
    await corpus_sort_run.close_corpus_sort_tasks()


class _Resolver:
    """Resolve accounts to the vault double, noting who was asked for; some accounts break."""

    def __init__(
        self, double: _PipelineVaultDouble, *, broken: frozenset[int] = frozenset()
    ) -> None:
        """Start with nobody resolved."""
        self.double = double
        self.broken = broken
        self.resolved: list[int] = []

    async def __call__(self, _session: AsyncSession, user_id: int) -> CreekVaultClient:
        """Hand back the double, or raise a message quoting a secret for a broken account."""
        self.resolved.append(user_id)
        if user_id in self.broken:
            raise ValueError(_RESOLVER_SECRET)
        return cast("CreekVaultClient", self.double)


def _receipt(
    user_id: int,
    upload_run: str | None,
    *,
    at: datetime = _LAST_RECEIPT,
    status: str = _ACCEPTED,
    external_id: str | None = None,
) -> UploadReceipt:
    """One settled import's receipt, written at ``at``."""
    return UploadReceipt(
        user_id=user_id,
        filename="field-notes.md",
        external_id=external_id or f"ext-{user_id}-{at.timestamp()}-{status}",
        destination=ImportDestination.VAULT.value,
        vault_status=status,
        upload_run=upload_run,
        created_at=at,
    )


async def _sweep(db_session: AsyncSession, resolver: _Resolver, now: datetime = _QUIET) -> None:
    """Run one sweep tick at ``now``, then let every driver it started finish."""
    factory = vault_bulk_import_run.factory_for(db_session)
    await upload_run_sweep.finish_quiet_upload_runs(factory, resolver, now=now)
    await vault_bulk_import_run.wait_for_bulk_import_tasks()


async def _runs(db_session: AsyncSession) -> list[VaultBulkImportRun]:
    """Every bulk run row, oldest first."""
    result = await db_session.execute(
        select(VaultBulkImportRun)
        .order_by(col(VaultBulkImportRun.id))
        .execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


async def _receipts(db_session: AsyncSession) -> list[UploadReceipt]:
    """Every receipt, oldest first."""
    result = await db_session.execute(select(UploadReceipt).order_by(col(UploadReceipt.id)))
    return list(result.scalars().all())


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_receipt_keeps_the_upload_run_its_document_came_in(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A run's document names the run; a document sent on its own names none."""
    headers, _ = await _signup(async_client, "sweep-receipt-run")

    await _import(async_client, headers, upload_run=_BATCH)
    await _import(async_client, headers, upload_run=None)

    assert [receipt.upload_run for receipt in await _receipts(db_session)] == [_BATCH, None]


@pytest.mark.asyncio
async def test_an_interrupted_run_gets_its_one_bulk_pass_once_it_goes_quiet(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Two documents landed and the tab closed: the sweep presses for it, landed 2."""
    headers, user_id = await _signup(async_client, "sweep-interrupted")
    for filename in ("first.md", "second.md"):
        resp = await async_client.post(
            _IMPORT_PATH,
            json={
                "filename": filename,
                "content_base64": _CONTENT_B64,
                "classification": "personal",
                "upload_run": _BATCH,
            },
            headers=headers,
        )
        assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    newest = max(r.created_at for r in await _receipts(db_session))
    resolver = _Resolver(vault)

    await _sweep(db_session, resolver, now=newest + upload_run_sweep.UPLOAD_RUN_IDLE_WINDOW)

    runs = await _runs(db_session)
    assert len(runs) == 1
    assert (runs[0].user_id, runs[0].batch_id, runs[0].landed) == (user_id, _BATCH, 2)
    assert runs[0].state == BulkImportRunState.COMPLETED.value
    assert vault.classification_calls == 1
    stages = (await db_session.execute(select(VaultPipelineRun))).scalars().all()
    assert stages
    assert {stage.trigger for stage in stages} == {VaultPipelineTrigger.BULK_IMPORT.value}
    assert resolver.resolved == [user_id]


@pytest.mark.asyncio
async def test_a_run_still_inside_its_idle_window_is_left_to_its_client(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A second short of the window, the client may still be sending: nothing starts."""
    _, user_id = await _signup(async_client, "sweep-not-yet")
    db_session.add(_receipt(user_id, _BATCH))
    await db_session.commit()
    just_short = _LAST_RECEIPT + upload_run_sweep.UPLOAD_RUN_IDLE_WINDOW - timedelta(seconds=1)

    await _sweep(db_session, _Resolver(vault), now=just_short)

    assert await _runs(db_session) == []
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_the_newest_receipt_decides_when_a_run_went_quiet(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """An old first receipt does not make a run quiet while its latest one is recent."""
    _, user_id = await _signup(async_client, "sweep-newest")
    db_session.add_all(
        [
            _receipt(user_id, _BATCH, at=_LAST_RECEIPT - timedelta(hours=1)),
            _receipt(user_id, _BATCH, at=_LAST_RECEIPT),
        ]
    )
    await db_session.commit()

    await _sweep(db_session, _Resolver(vault), now=_QUIET - _EARLIER)

    assert await _runs(db_session) == []


@pytest.mark.asyncio
async def test_landed_counts_each_accepted_document_of_the_run_once(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Refused documents and other runs' receipts are not counted; a resend counts once."""
    _, user_id = await _signup(async_client, "sweep-landed")
    db_session.add_all(
        [
            _receipt(user_id, _BATCH, at=_LAST_RECEIPT - _EARLIER, external_id="doc-1"),
            _receipt(user_id, _BATCH, at=_LAST_RECEIPT, external_id="doc-1"),
            _receipt(user_id, _BATCH, at=_LAST_RECEIPT, external_id="doc-2"),
            _receipt(user_id, _BATCH, status=_DEGRADED, external_id="doc-3"),
            _receipt(user_id, None, external_id="doc-4"),
        ]
    )
    await db_session.commit()

    await _sweep(db_session, _Resolver(vault))

    assert [(run.batch_id, run.landed) for run in await _runs(db_session)] == [(_BATCH, 2)]


@pytest.mark.asyncio
async def test_a_run_with_nothing_accepted_is_not_started(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Every document refused: there is nothing for a pass to weave in."""
    _, user_id = await _signup(async_client, "sweep-nothing-landed")
    db_session.add(_receipt(user_id, _BATCH, status=_DEGRADED))
    await db_session.commit()
    resolver = _Resolver(vault)

    await _sweep(db_session, resolver)

    assert await _runs(db_session) == []
    assert resolver.resolved == []


@pytest.mark.asyncio
async def test_a_late_press_joins_the_run_the_sweep_started(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The client comes back and presses: same row, no second pass."""
    headers, user_id = await _signup(async_client, "sweep-late-press")
    db_session.add(_receipt(user_id, _BATCH))
    await db_session.commit()
    await _sweep(db_session, _Resolver(vault))

    pressed = await _complete(async_client, headers)
    await vault_bulk_import_run.wait_for_bulk_import_tasks()

    runs = await _runs(db_session)
    assert len(runs) == 1
    assert pressed["batch_id"] == _BATCH
    assert pressed["landed"] == 1
    assert vault.classification_calls == 1


@pytest.mark.asyncio
async def test_a_sweep_after_a_press_does_nothing(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The client pressed as its queue drained; the sweep finds the run already owed nothing."""
    headers, user_id = await _signup(async_client, "sweep-after-press")
    db_session.add(_receipt(user_id, _BATCH))
    await db_session.commit()
    await _complete(async_client, headers)
    await vault_bulk_import_run.wait_for_bulk_import_tasks()
    resolver = _Resolver(vault)

    await _sweep(db_session, resolver)

    assert len(await _runs(db_session)) == 1
    assert vault.classification_calls == 1
    assert resolver.resolved == []


@pytest.mark.asyncio
async def test_a_run_quiet_past_the_sweep_horizon_is_left_alone(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The sweep reads only recent receipts, so its every-tick read stays bounded."""
    _, user_id = await _signup(async_client, "sweep-horizon")
    db_session.add(_receipt(user_id, _BATCH))
    await db_session.commit()
    past_horizon = _LAST_RECEIPT + upload_run_sweep.UPLOAD_RUN_SWEEP_HORIZON

    await _sweep(db_session, _Resolver(vault), now=past_horizon)

    assert await _runs(db_session) == []


@pytest.mark.asyncio
async def test_one_accounts_run_never_starts_or_joins_anothers(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """B's quiet run starts B's pass alone, under B; A's pressed run of the same id is untouched."""
    headers_a, user_a = await _signup(async_client, "sweep-tenant-a")
    _, user_b = await _signup(async_client, "sweep-tenant-b")
    db_session.add_all(
        [
            _receipt(user_a, _BATCH, at=_LAST_RECEIPT - _EARLIER),
            _receipt(user_b, _BATCH, external_id="b-1"),
            _receipt(user_b, _BATCH, external_id="b-2"),
        ]
    )
    await db_session.commit()
    await _complete(async_client, headers_a, landed=1)
    await vault_bulk_import_run.wait_for_bulk_import_tasks()
    a_run = (await _runs(db_session))[0]
    resolver = _Resolver(vault)

    await _sweep(db_session, resolver)

    runs = {run.user_id: run for run in await _runs(db_session)}
    assert set(runs) == {user_a, user_b}
    assert (runs[user_a].id, runs[user_a].landed) == (a_run.id, 1)
    assert (runs[user_b].batch_id, runs[user_b].landed) == (_BATCH, 2)
    assert resolver.resolved == [user_b]


@pytest.mark.asyncio
async def test_an_account_whose_vault_cannot_be_resolved_holds_back_nobody(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _PipelineVaultDouble,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The broken account is passed over in one ids-only line; the other run still starts."""
    _, broken = await _signup(async_client, "sweep-broken")
    _, healthy = await _signup(async_client, "sweep-healthy")
    db_session.add_all([_receipt(broken, _BATCH), _receipt(healthy, _OTHER_BATCH)])
    await db_session.commit()
    caplog.set_level(logging.INFO)

    await _sweep(db_session, _Resolver(vault, broken=frozenset({broken})))

    assert [(run.user_id, run.batch_id) for run in await _runs(db_session)] == [
        (healthy, _OTHER_BATCH)
    ]
    unresolved = [r for r in caplog.records if r.getMessage() == upload_run_sweep.UNRESOLVED_EVENT]
    assert len(unresolved) == 1
    assert unresolved[0].__dict__["user_id"] == broken
    assert unresolved[0].__dict__["error"] == "ValueError"
    for record in caplog.records:
        assert record.exc_info is None
        assert _RESOLVER_SECRET not in str(record.__dict__)
        assert _BATCH not in str(record.__dict__)
