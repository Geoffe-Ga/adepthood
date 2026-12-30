"""Order the *detached* ontologization ladder against this account's erasure.

The boundary this file pins is the one a request-scoped guard cannot see.
Every step of a pass after the request's first is the vault pass tick's
(:mod:`services.vault_pass_tick`, #3994): it opens its **own** session and
dials Creek after the request that started the pass has already returned. A
handler-scoped ``async with`` and a route-level dependency have both exited by
then, so a test shaped around either passes while the account's corpus is
still being handed outward under a deletion receipt.

So this test lets the ticks run *across* the deletion response and asserts
that no vault dial is recorded past it.
"""

from __future__ import annotations

import asyncio
import base64
import logging
from datetime import UTC, datetime
from http import HTTPStatus
from typing import cast
from uuid import uuid4

import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultPipelineClient,
    VaultClassificationPass,
    VaultIngestAction,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
    VaultUploadRequest,
    VaultUploadResult,
)
from domain.vault_access_log import VaultAccessPage
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import VaultPraxisList, VaultPraxisRead
from main import app
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import vault_pass_tick
from services.creek_vault_pipeline import VaultPipelineTrigger
from tests.support.tick_vault import settle_served_vault
from tests.test_account_egress_barrier import (
    DELETION_RESPONSE,
    delete_account_recording_order,
    signup,
)
from tests.test_journal_vault_write import SequencedVaultClient

#: The window the deletion is given to overtake a paused tick. See
#: ``tests.test_account_egress_barrier`` for why it is a probe and not a join.
_OVERTAKE_PROBE_SECONDS = 1.0
_SETTLE_TIMEOUT_SECONDS = 20.0

#: Markers for the dials this ladder makes, named once.
CLASSIFY_SUBMISSION = "classify-corpus"
JOB_READ = "pipeline-job-read"
TICK_POLL = "pipeline-job-tick"

#: What a step logs when it stands down for an account that is gone.
_STOOD_DOWN = "creek vault pipeline stood down: the account no longer exists"

_EMPTY_PASS = VaultClassificationPass(
    total=0,
    classified=0,
    preserved_manual=0,
    preserved_llm=0,
    privacy_tiers_assigned=0,
    retiered=0,
    praxis_marked=0,
    tags_extracted=0,
    complete=True,
)


def _empty_link(stage: VaultLinkStage) -> VaultLinkPass:
    """A linker stage that ran over an empty corpus and lost nothing."""
    return VaultLinkPass(
        stage=stage,
        fragment_count=0,
        link_count=0,
        largest_cluster_fragments=0,
        clusters_split=0,
        oversized_discarded=0,
    )


class PausedContinuationVaultClient(SequencedVaultClient):
    """A pipeline-capable double that holds the detached ladder's first dial.

    Every pipeline call is appended to ``order``, which the test also stamps the
    deletion response onto, so the assertion is a single read of one list.
    """

    def __init__(self) -> None:
        """Advertise the pipeline capability and arm the continuation's pause."""
        super().__init__(
            capabilities=frozenset(
                {
                    CreekCapability.JOURNAL,
                    CreekCapability.JOURNAL_WITHDRAW,
                    CreekCapability.CLASSIFY,
                    CreekCapability.PIPELINE,
                    CreekCapability.UPLOAD,
                }
            )
        )
        self.order: list[str] = []
        self.continuation_dialled = asyncio.Event()
        self.release = asyncio.Event()
        self.job_polls = 0

    async def upload(self, _request: VaultUploadRequest, /) -> VaultUploadResult:
        """Store the imported document: the write that climbs the ladder (#3859)."""
        return VaultUploadResult(
            stored=True, vault_ref="vault-fragment-1", action=VaultIngestAction.CREATED, tags=()
        )

    async def classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Accept a durable job rather than answering counts inline."""
        self.order.append(CLASSIFY_SUBMISSION)
        return VaultPipelineJob(
            job_id=uuid4(),
            stage=VaultPipelineStage.CLASSIFY,
            state=VaultPipelineJobState.RUNNING,
        )

    async def pipeline_job(
        self, job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Pause the tick's first read, then land.

        The tick's read is recorded **after** its pause, exactly as
        ``PausedFirstIngest`` records ``ingest-sent`` after its own: what the
        assertion is about is the instant content crosses the seam, not the
        instant the coroutine was entered. No request reads a job (#3994), so
        every read here is a tick's.
        """
        del job
        self.job_polls += 1
        if not self.continuation_dialled.is_set():
            self.continuation_dialled.set()
            await self.release.wait()
        self.order.append(TICK_POLL)
        return _EMPTY_PASS

    async def pipeline_status(self, _limit: int, /) -> VaultPipelineStatus:
        """Refuse, as a vault predating contract 0.34's status read does."""
        raise CreekCapabilityUnsupportedError("pipeline status is not served by this double")

    async def list_praxis(self) -> VaultPraxisList:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def get_praxis(self, _praxis_id: str, /) -> VaultPraxisRead:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def access_log(self, _after: int, _limit: int, /) -> VaultAccessPage:
        """Refuse, as a vault predating contract 0.53's access log does."""
        raise CreekCapabilityUnsupportedError("the access log is not served by this double")

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass:
        """Record the linker rung this continuation climbed."""
        self.order.append(f"link-corpus-{stage.value}")
        return _empty_link(stage)


@pytest.mark.asyncio
async def test_no_pipeline_rung_is_climbed_after_the_deletion_response(
    concurrent_async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The tick does not dial Creek for an account already erased.

    Occasioned by a document import: since #3859 a journal save climbs no
    ladder, and the import is the write that still does. The request submits
    the classification and returns (#3994); the tick follows its job.
    """
    fake = PausedContinuationVaultClient()
    monkeypatch.setitem(app.dependency_overrides, get_creek_vault_client, lambda: fake)
    headers, email = await signup(concurrent_async_client, "continuation_race")

    written = await concurrent_async_client.post(
        "/corpus/import",
        json={
            "filename": "forget-me.md",
            "content_base64": base64.b64encode(b"Ontologize me, then forget me.").decode(),
            "classification": "personal",
        },
        headers=headers,
    )
    assert written.status_code == HTTPStatus.ACCEPTED
    assert fake.order == [CLASSIFY_SUBMISSION], (
        f"the request did not leave exactly one classification job to the tick: {fake.order}"
    )
    ticking = asyncio.create_task(settle_served_vault())
    await asyncio.wait_for(fake.continuation_dialled.wait(), timeout=_SETTLE_TIMEOUT_SECONDS)

    deleting = asyncio.create_task(
        delete_account_recording_order(concurrent_async_client, headers, email, fake.order)
    )
    await asyncio.wait({deleting}, timeout=_OVERTAKE_PROBE_SECONDS)
    fake.release.set()
    deleted = await asyncio.wait_for(deleting, timeout=_SETTLE_TIMEOUT_SECONDS)
    try:
        # Raw rather than exception-tolerant: a tick that climbs an erased
        # account does not merely dial late, it also crashes writing the run row
        # it can no longer find, and both are this defect.
        await asyncio.wait_for(ticking, timeout=_SETTLE_TIMEOUT_SECONDS)
    finally:
        # In ``finally`` so the ordering verdict is what the test reports even
        # when the drain itself blew up: the dial list is the primary fact, and
        # a crash inside the drain would otherwise hide it.
        after = fake.order[fake.order.index(DELETION_RESPONSE) :]
        assert after == [DELETION_RESPONSE], (
            f"a pipeline rung was climbed after the account-deletion response: {fake.order}"
        )

    assert deleted.status_code == HTTPStatus.OK


class _CountingPipelineClient(SequencedVaultClient):
    """A pipeline-capable double that records every dial and answers instantly."""

    def __init__(self) -> None:
        """Advertise the pipeline capability and start with nothing dialled."""
        super().__init__(
            capabilities=frozenset({CreekCapability.JOURNAL, CreekCapability.PIPELINE})
        )
        self.dials: list[str] = []

    async def classify_corpus(self) -> VaultClassificationPass:
        """Record a classification pass that found nothing to classify."""
        self.dials.append(CLASSIFY_SUBMISSION)
        return _EMPTY_PASS

    async def pipeline_status(self, _limit: int, /) -> VaultPipelineStatus:
        """Refuse, as a vault predating contract 0.34's status read does."""
        raise CreekCapabilityUnsupportedError("pipeline status is not served by this double")

    async def list_praxis(self) -> VaultPraxisList:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def get_praxis(self, _praxis_id: str, /) -> VaultPraxisRead:
        """Refuse, as a vault predating contract 0.49's praxis reads does."""
        raise CreekCapabilityUnsupportedError("praxis pages are not served by this double")

    async def access_log(self, _after: int, _limit: int, /) -> VaultAccessPage:
        """Refuse, as a vault predating contract 0.53's access log does."""
        raise CreekCapabilityUnsupportedError("the access log is not served by this double")

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass:
        """Record a linker rung that found nothing to link."""
        self.dials.append(stage.value)
        return _empty_link(stage)

    async def pipeline_job(self, job: VaultPipelineJob, /) -> VaultPipelineJob:
        """Record a status read and answer that the job is still running."""
        self.dials.append(JOB_READ)
        return job


async def _signed_up_with_a_due_row(
    client: AsyncClient, factory: async_sessionmaker[AsyncSession], now: datetime
) -> int:
    """Sign one account up and leave one classification job of theirs due for a tick."""
    await signup(client, "ladder_fault")
    user_id = await _sole_user_id(factory)
    async with factory() as session:
        session.add(
            VaultPipelineRun(
                user_id=user_id,
                stage=VaultPipelineStage.CLASSIFY.value,
                trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
                outcome=VaultPipelineOutcome.ATTEMPTED.value,
                attempt_count=1,
                fragments_seen=0,
                fragments_touched=0,
                fragments_lost=0,
                job_id=str(uuid4()),
                next_check_at=now,
            )
        )
        await session.commit()
    return user_id


@pytest.mark.asyncio
async def test_a_tick_for_a_gone_account_never_starts_climbing(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """The tick's admission read stops the step, not just the first dial.

    Asserting "no dial happened" would pass with this read deleted: the per-dial
    ordering behind it raises ``_AccountErasedMidClimbError`` at the first rung
    and the stand-down swallows it, so nothing reaches the wire either way. That
    is precisely why the admission read was unasserted -- a sibling mechanism
    covers its most visible consequence.

    What it is actually for is that a step for an account that no longer exists
    does no work at all: no vault resolved, no run rows advanced, no barrier
    taken per dial. So this asserts the vault is never even *resolved*, which is
    the only claim that distinguishes an admission gate from a late refusal.
    """
    now = datetime.now(UTC)
    gone = await _signed_up_with_a_due_row(concurrent_async_client, concurrent_session_factory, now)
    async with concurrent_session_factory() as session:
        await session.execute(update(User).where(col(User.id) == gone).values(deleted_at=now))
        await session.commit()
    vault = _CountingPipelineClient()
    resolved: list[int] = []

    async def _resolve(_session: AsyncSession, user_id: int) -> CreekVaultPipelineClient:
        """Stand in for the vault resolver, recording that it was reached at all."""
        resolved.append(user_id)
        return cast("CreekVaultPipelineClient", vault)

    await vault_pass_tick.tick_vault_passes(concurrent_session_factory, _resolve, now=now)

    assert resolved == [], (
        "a step for an account that does not exist was admitted and resolved "
        "its vault; the stand-down read is not being consulted"
    )
    assert vault.dials == [], (
        f"a step for an account that does not exist still dialled Creek: {vault.dials}"
    )


@pytest.mark.asyncio
async def test_a_live_accounts_database_fault_is_still_a_fault(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The stand-down reads liveness; it does not swallow every database error.

    The tick's step turns a database failure into a stand-down only when the
    account behind it has been erased -- the missing rows are then the erasure
    sweep doing its job. For an account that is still there, the same failure is
    a real fault: it leaves the step and is reported as a failed step. Deleting
    that liveness read leaves both cases silent, and silence is how a broken
    pass looks exactly like a finished one.
    """
    now = datetime.now(UTC)
    await _signed_up_with_a_due_row(concurrent_async_client, concurrent_session_factory, now)
    vault = _CountingPipelineClient()

    async def _resolve(_session: AsyncSession, _user_id: int) -> CreekVaultPipelineClient:
        """Serve the live account's vault."""
        return cast("CreekVaultPipelineClient", vault)

    async def _explode(*_args: object, **_kwargs: object) -> None:
        """Fail the way a dropped connection fails, mid-step."""
        raise SQLAlchemyError("the connection went away mid-step")

    monkeypatch.setattr(vault_pass_tick, "advance_claimed_run", _explode)
    caplog.set_level(logging.INFO)

    await vault_pass_tick.tick_vault_passes(concurrent_session_factory, _resolve, now=now)

    messages = [record.getMessage() for record in caplog.records]
    assert vault_pass_tick.STEP_FAILED_EVENT in messages, (
        f"a live account's database fault was swallowed by the stand-down: {messages}"
    )
    assert _STOOD_DOWN not in messages


async def _sole_user_id(factory: async_sessionmaker[AsyncSession]) -> int:
    """The id of the one account this test signed up."""
    async with factory() as session:
        found = (await session.execute(select(col(User.id)))).scalars().first()
        assert found is not None, "the signup did not persist an account"
        return int(found)
