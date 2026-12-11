"""A Seed run and a whole-corpus pass do not fight over one small vault (#3855).

The 2026-11-29 incident: "Try to fix now" admitted a whole-corpus LLM
classification at 17:04:50Z, a 122-document Seed run started beside it at
17:09Z, and the two together starved a 1 GB shared-CPU vault and then ran it
out of memory.

Pinned here, from both sides:

- while an account's Seed run is still sending, as its own rows say,
  ``POST /vault/pipeline/run`` answers ``409 seed_run_active`` and queues
  nothing, without waking the vault;
- a run that drained (its bulk pass was pressed), or one long quiet, no longer
  blocks the press;
- every vault import answers ``vault_pass_running``, so a Seed run started
  while a pass is going learns to slow down.
"""

from __future__ import annotations

import base64
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import VaultPipelineStage
from main import app
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
)
from services.creek_vault_upload import upload_external_id
from services.seed_run_activity import SEED_RUN_QUIET_WINDOW, seed_run_sending
from services.vault_pipeline_run_now import RunNowRefusal
from tests.support.tick_vault import settle_served_vault, tick_while_bulk_runs_wait
from tests.test_corpus_import_complete import _signup
from tests.test_document_upload_to_a_vault import ScriptedUploadClient
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

_RUN_PATH = "/vault/pipeline/run"
_IMPORT_PATH = "/corpus/import"
_FILENAME = "seed-notes.md"
_CONTENT_B64 = base64.b64encode(b"# a note from a big seed run").decode("ascii")
_NOW = datetime(2026, 11, 29, 17, 10, tzinfo=UTC)


async def _receipt(session: AsyncSession, user_id: int, created_at: datetime) -> None:
    """One settled document of a run, written when it settled."""
    session.add(
        UploadReceipt(
            user_id=user_id,
            filename=_FILENAME,
            batch=None,
            external_id=upload_external_id(user_id, _FILENAME),
            vault_ref="frag-seed",
            destination="vault",
            vault_status="accepted",
            created_at=created_at,
        )
    )
    await session.commit()


async def _drained(session: AsyncSession, user_id: int, started_at: datetime) -> None:
    """The bulk run a drained Seed run's press records."""
    session.add(
        VaultBulkImportRun(
            user_id=user_id,
            batch_id="seedrun-drained",
            landed=1,
            state=BulkImportRunState.COMPLETED.value,
            started_at=started_at,
            finished_at=started_at,
        )
    )
    await session.commit()


def _active_classification(user_id: int) -> VaultPipelineRun:
    """A whole-corpus classification still awaiting its answer."""
    return VaultPipelineRun(
        user_id=user_id,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.ON_DEMAND.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        attempt_count=1,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


@pytest_asyncio.fixture(autouse=True)
async def _settle(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    """Tick a run's pass while its driver waits, and leave no driver alive past the test."""
    tick_while_bulk_runs_wait(monkeypatch)
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest.fixture
def pipeline_vault() -> Iterator[_PipelineVaultDouble]:
    """Serve a pipeline-capable vault."""
    double = _PipelineVaultDouble()
    app.dependency_overrides[get_creek_vault_client] = lambda: double
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


class TestWhenASeedRunIsSending:
    """:func:`seed_run_sending` reads the run from the account's own rows."""

    @pytest.mark.asyncio
    async def test_an_account_that_never_sent_has_no_run(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """No receipt, no run."""
        _headers, user_id = await _signup(async_client, "seed-none")
        assert await seed_run_sending(db_session, user_id, now=_NOW) is False

    @pytest.mark.asyncio
    async def test_a_receipt_inside_the_quiet_window_is_a_run_still_sending(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """Up to the window's edge, a run backing off a slow vault is still going."""
        _headers, user_id = await _signup(async_client, "seed-recent")
        await _receipt(db_session, user_id, _NOW - SEED_RUN_QUIET_WINDOW + timedelta(seconds=1))
        assert await seed_run_sending(db_session, user_id, now=_NOW) is True

    @pytest.mark.asyncio
    async def test_a_receipt_older_than_the_window_is_a_run_long_gone(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """A run that went quiet past the window (a closed tab) blocks nothing."""
        _headers, user_id = await _signup(async_client, "seed-old")
        await _receipt(db_session, user_id, _NOW - SEED_RUN_QUIET_WINDOW - timedelta(seconds=1))
        assert await seed_run_sending(db_session, user_id, now=_NOW) is False

    @pytest.mark.asyncio
    async def test_a_run_that_drained_after_its_last_receipt_has_settled(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """Its press of ``/import/complete`` is the run saying it is done."""
        _headers, user_id = await _signup(async_client, "seed-drained")
        await _receipt(db_session, user_id, _NOW - timedelta(minutes=2))
        await _drained(db_session, user_id, _NOW - timedelta(minutes=1))
        assert await seed_run_sending(db_session, user_id, now=_NOW) is False

    @pytest.mark.asyncio
    async def test_a_new_run_after_an_old_drain_is_sending_again(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """An earlier run's drain says nothing about the run going now."""
        _headers, user_id = await _signup(async_client, "seed-again")
        await _drained(db_session, user_id, _NOW - timedelta(minutes=5))
        await _receipt(db_session, user_id, _NOW - timedelta(minutes=1))
        assert await seed_run_sending(db_session, user_id, now=_NOW) is True

    @pytest.mark.asyncio
    async def test_another_accounts_run_is_not_this_ones(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """Read for the caller's own account alone."""
        _a, sender = await _signup(async_client, "seed-sender")
        _b, other = await _signup(async_client, "seed-other")
        await _receipt(db_session, sender, _NOW - timedelta(minutes=1))
        assert await seed_run_sending(db_session, other, now=_NOW) is False


class TestTryToFixNowWaitsForTheRun:
    """``POST /vault/pipeline/run`` defers a whole-corpus pass while a run is sending."""

    @pytest.mark.asyncio
    async def test_a_press_during_a_run_is_refused_and_queues_nothing(
        self,
        async_client: AsyncClient,
        db_session: AsyncSession,
        pipeline_vault: _PipelineVaultDouble,
    ) -> None:
        """409 ``seed_run_active``; no row, and the vault is never asked."""
        headers, user_id = await _signup(async_client, "fix-during-run")
        await _receipt(db_session, user_id, datetime.now(UTC))

        resp = await async_client.post(_RUN_PATH, headers=headers)

        assert resp.status_code == HTTPStatus.CONFLICT
        assert resp.json()["detail"] == RunNowRefusal.SEED_RUN_ACTIVE.value
        rows = await db_session.execute(
            select(VaultPipelineRun).where(col(VaultPipelineRun.user_id) == user_id)
        )
        assert rows.scalars().all() == []
        assert pipeline_vault.classification_calls == 0

    @pytest.mark.asyncio
    async def test_a_press_after_the_run_drained_is_queued(
        self,
        async_client: AsyncClient,
        db_session: AsyncSession,
        pipeline_vault: _PipelineVaultDouble,
    ) -> None:
        """Once the run has settled, the press goes through as before."""
        headers, user_id = await _signup(async_client, "fix-after-run")
        now = datetime.now(UTC)
        await _receipt(db_session, user_id, now - timedelta(minutes=2))
        await _drained(db_session, user_id, now - timedelta(minutes=1))

        resp = await async_client.post(_RUN_PATH, headers=headers)

        assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
        await settle_served_vault()
        assert pipeline_vault.classification_calls == 1


class TestTheImportSaysWhenAPassIsGoing:
    """Every vault import carries ``vault_pass_running`` for the run to read."""

    async def _import(
        self, async_client: AsyncClient, headers: dict[str, str]
    ) -> dict[str, object]:
        """Send one document of a run through the real route."""
        vault = ScriptedUploadClient()
        app.dependency_overrides[get_creek_vault_client] = lambda: vault
        resp = await async_client.post(
            _IMPORT_PATH,
            json={
                "filename": _FILENAME,
                "content_base64": _CONTENT_B64,
                "classification": "personal",
                "upload_run": "seedrun0123456789abcdef0123456789",
            },
            headers=headers,
        )
        assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
        body: dict[str, object] = resp.json()
        return body

    @pytest.mark.asyncio
    async def test_an_import_while_a_pass_is_going_says_so(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """The run's cue to start in its slow mode."""
        headers, user_id = await _signup(async_client, "import-pass-going")
        db_session.add(_active_classification(user_id))
        await db_session.commit()
        assert (await self._import(async_client, headers))["vault_pass_running"] is True

    @pytest.mark.asyncio
    async def test_an_import_with_no_pass_going_says_not(self, async_client: AsyncClient) -> None:
        """Nothing in flight, nothing to slow for."""
        headers, _user_id = await _signup(async_client, "import-pass-idle")
        assert (await self._import(async_client, headers))["vault_pass_running"] is False
