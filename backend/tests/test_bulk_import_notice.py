"""One notice per finished upload run, left for the writer in Prompts (#3878).

An upload of years of writing takes the Corpus until tomorrow to work
through, and the writer is told they can close the app. So the server, not
the app, has to say when it is done: when a ``vaultbulkimportrun`` row
reaches a terminal state it records a notice on that row, whether or not any
app is open, and ``GET /corpus/import/notices`` lists the ones not yet set
aside.

The properties pinned here:

* **One per run.** The one transition to a terminal state records it; a
  repeated press, or a run resumed by recovery, never adds a second.
* **Done or stopped.** A run whose pass settled is ``done``; a pass that ended
  with a stage unfinished, or a run that stopped or failed, is ``stopped``.
* **Content-free.** A notice carries the batch, the outcome, the count and two
  instants, nothing a document said.
* **Set aside once, gone.** Dismissing a notice takes it off the list; a batch
  with no notice of this account's is a 404.
* **Older runs stay quiet.** A run that finished before notices existed has
  none, so the first deploy does not flood the list.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime
from http import HTTPStatus

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from main import app
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from services import corpus_sort_run, vault_bulk_import_run
from tests.support.tick_vault import tick_while_bulk_runs_wait
from tests.test_corpus_import_complete import (
    _BATCH,
    _FOREIGN_OWNER,
    _LANDED,
    _LONG_AGO,
    _OTHER_BATCH,
    _bulk_row,
    _complete,
    _RefusingVault,
    _resolver,
    _serve,
    _settled,
    _signup,
    _UnreachableVault,
)
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

_NOTICES_PATH = "/corpus/import/notices"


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
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _notices(client: AsyncClient, headers: dict[str, str]) -> list[dict[str, object]]:
    """The caller's notices still waiting, as the Prompts screen reads them."""
    resp = await client.get(_NOTICES_PATH, headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text
    items = resp.json()["notices"]
    assert isinstance(items, list)
    return items


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_run_whose_pass_settled_leaves_one_done_notice(
    async_client: AsyncClient,
) -> None:
    """The notice counts what was sent and says when; nothing else."""
    headers, _ = await _signup(async_client, "notice-done")

    await _complete(async_client, headers)
    run = await _settled(async_client, headers)
    notices = await _notices(async_client, headers)

    assert notices == [
        {
            "batch_id": _BATCH,
            "outcome": "done",
            "landed": _LANDED,
            "sent_at": run["started_at"],
            "finished_at": run["finished_at"],
        }
    ]


@pytest.mark.asyncio
async def test_a_pass_that_ended_unfinished_leaves_a_stopped_notice(
    async_client: AsyncClient,
) -> None:
    """A stage that did not finish is said as stopped, and the dashboard shows where."""
    _serve(_RefusingVault())
    headers, _ = await _signup(async_client, "notice-unfinished")

    await _complete(async_client, headers)
    run = await _settled(async_client, headers)

    assert run["pass_settled"] is False
    assert [n["outcome"] for n in await _notices(async_client, headers)] == ["stopped"]


@pytest.mark.asyncio
async def test_a_run_that_could_not_reach_its_vault_leaves_a_stopped_notice(
    async_client: AsyncClient,
) -> None:
    """A stopped run is a notice too: the writer was told to expect one."""
    _serve(_UnreachableVault())
    headers, _ = await _signup(async_client, "notice-outage")

    await _complete(async_client, headers)
    run = await _settled(async_client, headers)

    assert run["state"] == BulkImportRunState.STOPPED.value
    assert [n["outcome"] for n in await _notices(async_client, headers)] == ["stopped"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_repeated_press_of_a_finished_run_adds_no_second_notice(
    async_client: AsyncClient,
) -> None:
    """Pressing a finished batch again is only answered; its one notice stays one."""
    headers, _ = await _signup(async_client, "notice-repress")

    await _complete(async_client, headers)
    await _settled(async_client, headers)
    await _complete(async_client, headers)
    await _settled(async_client, headers)

    assert len(await _notices(async_client, headers)) == 1


@pytest.mark.asyncio
async def test_a_run_resumed_by_recovery_leaves_exactly_one_notice(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """A driver that died before its run ended leaves the notice to the one that finishes it."""
    headers, user_id = await _signup(async_client, "notice-resume")
    db_session.add(
        _bulk_row(
            user_id,
            _BATCH,
            state=BulkImportRunState.RUNNING.value,
            owner_id=_FOREIGN_OWNER,
            heartbeat_at=datetime.now(UTC) - _LONG_AGO,
        )
    )
    await db_session.commit()

    factory = vault_bulk_import_run.factory_for(db_session)
    await vault_bulk_import_run.resume_bulk_import_runs(factory, _resolver(vault))
    await _settled(async_client, headers)
    await vault_bulk_import_run.resume_bulk_import_runs(factory, _resolver(vault))
    await _settled(async_client, headers)

    assert [n["outcome"] for n in await _notices(async_client, headers)] == ["done"]


@pytest.mark.asyncio
async def test_a_run_still_going_has_no_notice_yet(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Queued and running rows wait; only an ended run is a notice."""
    headers, user_id = await _signup(async_client, "notice-running")
    db_session.add(_bulk_row(user_id, _OTHER_BATCH, state=BulkImportRunState.QUEUED.value))
    await db_session.commit()

    assert await _notices(async_client, headers) == []


@pytest.mark.asyncio
async def test_a_run_finished_before_notices_existed_stays_quiet(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """An older terminal row has no notice recorded, so deploying does not flood the list."""
    headers, user_id = await _signup(async_client, "notice-older")
    db_session.add(
        _bulk_row(
            user_id,
            _OTHER_BATCH,
            state=BulkImportRunState.COMPLETED.value,
            pass_settled=True,
            finished_at=datetime.now(UTC) - _LONG_AGO,
        )
    )
    await db_session.commit()

    assert await _notices(async_client, headers) == []


async def _dismiss(client: AsyncClient, headers: dict[str, str], through: object) -> int:
    """Set aside the notices left at or before ``through``; the status."""
    resp = await client.post(f"{_NOTICES_PATH}/dismiss", json={"through": through}, headers=headers)
    return resp.status_code


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_dismissing_takes_the_shown_notices_off_the_list_and_keeps_the_run(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Set aside once, gone; a repeat is harmless and the run itself is unchanged."""
    headers, user_id = await _signup(async_client, "notice-dismiss")
    await _complete(async_client, headers)
    await _settled(async_client, headers)
    [shown] = await _notices(async_client, headers)

    first = await _dismiss(async_client, headers, shown["finished_at"])
    again = await _dismiss(async_client, headers, shown["finished_at"])

    assert first == HTTPStatus.NO_CONTENT
    assert again == HTTPStatus.NO_CONTENT
    assert await _notices(async_client, headers) == []
    row = (
        await db_session.execute(
            select(VaultBulkImportRun)
            .where(col(VaultBulkImportRun.user_id) == user_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert row.state == BulkImportRunState.COMPLETED.value
    assert row.notice_dismissed_at is not None


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_a_notice_left_after_what_was_shown_stays_waiting(
    async_client: AsyncClient,
) -> None:
    """A run that ended after Prompts read its list is never set aside unseen."""
    headers, _ = await _signup(async_client, "notice-later")
    await _complete(async_client, headers)
    await _settled(async_client, headers)
    [shown] = await _notices(async_client, headers)
    await _complete(async_client, headers, batch_id=_OTHER_BATCH)
    await _settled(async_client, headers, _OTHER_BATCH)

    assert await _dismiss(async_client, headers, shown["finished_at"]) == HTTPStatus.NO_CONTENT

    assert [n["batch_id"] for n in await _notices(async_client, headers)] == [_OTHER_BATCH]


@pytest.mark.asyncio
async def test_dismissing_with_nothing_waiting_is_the_same_204(
    async_client: AsyncClient,
) -> None:
    """Nothing to set aside is not an error: the screen it came from is already empty."""
    headers, _ = await _signup(async_client, "notice-none")

    assert await _dismiss(async_client, headers, datetime.now(UTC).isoformat()) == (
        HTTPStatus.NO_CONTENT
    )
