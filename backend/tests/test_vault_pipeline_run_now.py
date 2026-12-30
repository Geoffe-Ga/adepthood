"""``POST /vault/pipeline/run``: "Try to fix now" on the Corpus dashboard.

The dashboard shows each stage's newest pass, and a stage can be left partly
done, unfinished, or unconfirmed. This is the one door that asks for the whole
ladder again now, for the caller's own vault, past every stage window: it
queues one ``on_demand`` pass on the durable pipeline and answers ``202``.

Pinned here: the pass is queued and climbed under ``on_demand``; it is
single-flight per account (a pass already going answers ``409``, and the press
queues nothing); it is the caller's own (another account's pass going blocks
nobody else); a vault that is absent, out or without the pipeline is a sentence,
not an error; and the press is rate-limited per account.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from http import HTTPStatus

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import HandshakeResult, VaultPipelineStage
from main import app
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from schemas.corpus import CONSENT_RATE_LIMIT
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
)
from tests.support.tick_vault import UNGATED_LADDER, held_by_bobs_worker, settle_served_vault
from tests.test_corpus_import_complete import _signup
from tests.test_vault_pipeline_triggers import _PipelineVaultDouble

_RUN_PATH = "/vault/pipeline/run"
_PRESSES_PER_MINUTE = int(CONSENT_RATE_LIMIT.split("/", maxsplit=1)[0])
#: The double offers no voice pass, so its whole ladder is every other rung (#3816).
_WHOLE_LADDER = [stage.value for stage in UNGATED_LADDER]


class _UnreachableVault(_PipelineVaultDouble):
    """A connected vault that does not answer its handshake."""

    async def handshake(self) -> HandshakeResult:
        """Report no usable vault, as the adapter does for an outage."""
        return HandshakeResult.unavailable()

    def is_available(self) -> bool:
        """Report unavailable."""
        return False


class _NoPipelineVault(_PipelineVaultDouble):
    """A vault that takes writing but does not advertise the batch pipeline."""

    def supports(self, _capability: object, /) -> bool:
        """Advertise nothing."""
        return False


def _serve(double: _PipelineVaultDouble | LocalFallbackCreekVaultClient) -> None:
    app.dependency_overrides[get_creek_vault_client] = lambda: double


@pytest.fixture
def vault() -> Iterator[_PipelineVaultDouble]:
    """Serve a pipeline-capable vault for one test."""
    double = _PipelineVaultDouble()
    _serve(double)
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest_asyncio.fixture(autouse=True)
async def _settle() -> AsyncIterator[None]:
    """Never leave a continuation alive past its test, nor an override behind."""
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _rows(session: AsyncSession, user_id: int) -> list[VaultPipelineRun]:
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .order_by(col(VaultPipelineRun.id))
        .execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


def _active(user_id: int) -> VaultPipelineRun:
    """A classification another trigger admitted and is still waiting on."""
    return VaultPipelineRun(
        user_id=user_id,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        attempt_count=1,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


@pytest.mark.asyncio
async def test_a_press_queues_one_on_demand_pass_over_the_whole_ladder(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """202, then every rung climbed off-request under the owner's own scope."""
    headers, user_id = await _signup(async_client, "try-now-owner")

    resp = await async_client.post(_RUN_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    assert resp.json() == {"state": "started"}
    await settle_served_vault()
    rows = await _rows(db_session, user_id)
    assert [row.stage for row in rows] == _WHOLE_LADDER
    assert {row.trigger for row in rows} == {VaultPipelineTrigger.ON_DEMAND.value}
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED.value}
    assert vault.classification_calls == 1


@pytest.mark.asyncio
async def test_a_press_while_a_pass_is_going_is_refused_and_queues_nothing(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """Single-flight: the going pass is left alone, and the page follows it instead."""
    headers, user_id = await _signup(async_client, "try-now-busy")
    db_session.add(_active(user_id))
    await db_session.commit()

    resp = await async_client.post(_RUN_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.CONFLICT
    assert resp.json()["detail"] == "pipeline_already_running"
    assert len(await _rows(db_session, user_id)) == 1
    assert vault.classification_calls == 0


@pytest.mark.asyncio
async def test_another_accounts_pass_going_blocks_nobody_else(
    async_client: AsyncClient, db_session: AsyncSession, vault: _PipelineVaultDouble
) -> None:
    """The in-flight read is the caller's own: Bob's going pass is not Alice's."""
    alice, alice_id = await _signup(async_client, "try-now-alice")
    _bob, bob_id = await _signup(async_client, "try-now-bob")
    db_session.add(held_by_bobs_worker(_active(bob_id)))
    await db_session.commit()

    resp = await async_client.post(_RUN_PATH, headers=alice)

    assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
    await settle_served_vault()
    assert [row.trigger for row in await _rows(db_session, alice_id)] == [
        VaultPipelineTrigger.ON_DEMAND.value
    ] * len(_WHOLE_LADDER)
    assert [row.outcome for row in await _rows(db_session, bob_id)] == [
        VaultPipelineOutcome.ATTEMPTED.value
    ]
    assert vault.classification_calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("double", "status", "detail"),
    [
        pytest.param(
            LocalFallbackCreekVaultClient(),
            HTTPStatus.CONFLICT,
            "vault_not_connected",
            id="no-vault",
        ),
        pytest.param(
            _UnreachableVault(), HTTPStatus.SERVICE_UNAVAILABLE, "vault_unavailable", id="out"
        ),
        pytest.param(
            _NoPipelineVault(), HTTPStatus.CONFLICT, "pipeline_unsupported", id="no-pipeline"
        ),
    ],
)
async def test_a_vault_that_cannot_run_a_pass_says_why_and_records_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    double: _PipelineVaultDouble | LocalFallbackCreekVaultClient,
    status: HTTPStatus,
    detail: str,
) -> None:
    """Each refusal is one closed token the dashboard words; no row is written."""
    headers, user_id = await _signup(async_client, f"try-now-{detail}")
    _serve(double)

    resp = await async_client.post(_RUN_PATH, headers=headers)

    assert resp.status_code == status
    assert resp.json()["detail"] == detail
    assert await _rows(db_session, user_id) == []


@pytest.mark.asyncio
@pytest.mark.usefixtures("vault")
async def test_presses_are_rate_limited_per_account(async_client: AsyncClient) -> None:
    """Each press may cost a whole clustering pass, so the budget is the bulk press's."""
    headers, _ = await _signup(async_client, "try-now-limit")
    other, _ = await _signup(async_client, "try-now-limit-other")
    for _ in range(_PRESSES_PER_MINUTE):
        resp = await async_client.post(_RUN_PATH, headers=headers)
        assert resp.status_code == HTTPStatus.ACCEPTED, resp.text
        await settle_served_vault()

    refused = await async_client.post(_RUN_PATH, headers=headers)
    others = await async_client.post(_RUN_PATH, headers=other)
    await settle_served_vault()

    assert refused.status_code == HTTPStatus.TOO_MANY_REQUESTS
    assert others.status_code == HTTPStatus.ACCEPTED


@pytest.mark.asyncio
async def test_a_press_without_a_token_is_refused(async_client: AsyncClient) -> None:
    """Owner-only: there is no anonymous pass to start."""
    resp = await async_client.post(_RUN_PATH)

    assert resp.status_code == HTTPStatus.UNAUTHORIZED
