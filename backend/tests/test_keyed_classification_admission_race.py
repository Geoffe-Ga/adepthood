"""A keyed request and a tick never both admit one classification, and the tick is keyless.

A request that starts a pass takes one step on its row under a lease of its own
(#3994); the tick takes the same lease. Whichever holds the row admits it: a
request's admission relays the writer's key, a tick's never does, and the job
handle either one commits is followed by the tick alone, keyless.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Final
from uuid import UUID

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import select

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekVaultPipelineClient,
    VaultKeyProvider,
    VaultPipelineStage,
    VaultProviderKey,
)
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import vault_pass_step
from services.account_egress_barrier import hold_account
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import _RESUME_CLAIM_STALE_AFTER as RESUME_CLAIM_STALE_AFTER
from services.creek_vault_pipeline import _RunResult as RunResult
from services.creek_vault_pipeline import _start_queued_run as start_queued_run
from services.creek_vault_pipeline_scope import VaultPipelineTrigger
from services.creek_vault_relay import PROVIDER_KEY_HEADER, forwarding_provider_key
from services.vault_pass_start import drive_vault_pipeline
from services.vault_pass_tick import tick_vault_passes
from tests.provider_transport import ANTHROPIC_KEY
from tests.support.tick_vault import recover_on_ticks

_OWNER: Final = 701
_CLASSIFY: Final = "/v1/classifications"
_JOB_PREFIX: Final = "/v1/jobs/"
_FIRST_JOB: Final = str(UUID(int=1, version=4))
_OLD_CLAIM: Final = str(UUID(int=73, version=4))
_SETTLE_SECONDS: Final = 10.0
#: The linker rungs a document import climbs after its classification (#3817:
#: no ``temporal``), each one ``POST /v1/links`` on this vault.
_LINKERS: Final = ("embeddings", "eddies", "threads")


@dataclass
class _RaceGates:
    """Hold the first classification submit open until the test lets it answer."""

    submit_started: asyncio.Event = field(default_factory=asyncio.Event)
    release_submit: asyncio.Event = field(default_factory=asyncio.Event)

    def release(self) -> None:
        """Unblock every waiter even when an intermediate assertion fails."""
        self.release_submit.set()


def _classified() -> dict[str, object]:
    """A terminal classification result with the real wire vocabulary."""
    return {
        "status": "ok",
        "tier_ceiling": "personal",
        "method": "llm",
        "total": 1,
        "classified": 1,
        "preserved_manual": 0,
        "preserved_llm": 0,
        "privacy_tiers_assigned": 0,
        "retiered": 0,
        "praxis_marked": 0,
        "tags_extracted": 1,
        "complete": True,
    }


@dataclass
class _RacingVault:
    """Pause the keyed admission and make any duplicate receive a different handle."""

    gates: _RaceGates
    posts: list[httpx.Request] = field(default_factory=list)
    polls: list[httpx.Request] = field(default_factory=list)
    polled: asyncio.Event = field(default_factory=asyncio.Event)
    links: list[httpx.Request] = field(default_factory=list)
    hold_polls: asyncio.Event | None = None

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record actual adapter headers and return durable, terminal job answers."""
        path = request.url.path
        if path == "/v1/capabilities":
            minor = ".".join(CONTRACT_VERSION.split(".")[:2])
            return httpx.Response(
                HTTPStatus.OK,
                json={
                    "vault": {"available": True},
                    "capabilities": ["capabilities", "pipeline"],
                    "contract_version": CONTRACT_VERSION,
                    "contract_minor": minor,
                    "supported_contract_minors": [minor],
                    "request_key_providers": ["anthropic"],
                    "ontology_version": "1.0.0",
                    "attestation": None,
                },
            )
        if path == _CLASSIFY:
            self.posts.append(request)
            if len(self.posts) == 1:
                self.gates.submit_started.set()
                await self.gates.release_submit.wait()
            return httpx.Response(
                HTTPStatus.ACCEPTED,
                json={
                    "status": "accepted",
                    "job_id": str(UUID(int=len(self.posts), version=4)),
                    "state": "queued",
                },
            )
        if path.startswith(_JOB_PREFIX):
            self.polls.append(request)
            self.polled.set()
            if self.hold_polls is not None:
                await self.hold_polls.wait()
            return httpx.Response(
                HTTPStatus.OK,
                json={
                    "status": "ok",
                    "job_id": path.removeprefix(_JOB_PREFIX),
                    "state": "succeeded",
                    "result": _classified(),
                },
            )
        if path == "/v1/links":
            self.links.append(request)
            return httpx.Response(
                HTTPStatus.OK,
                json={
                    "status": "ok",
                    "tier_ceiling": "personal",
                    "method": str(json.loads(request.content)["method"]),
                    "fragment_count": 1,
                    "link_count": 1,
                    "largest_cluster_fragments": 1,
                    "clusters_split": 0,
                    "oversized_discarded": 0,
                },
            )
        raise AssertionError(f"unexpected vault request: {request.method} {path}")


async def _seed_queue(factory: async_sessionmaker[AsyncSession]) -> int:
    """Create a live account and the unstarted promise both contenders can observe."""
    async with factory() as session:
        session.add(
            User(id=_OWNER, email="keyed-admission-race@example.com", password_hash=str(_OWNER))
        )
        run = VaultPipelineRun(
            user_id=_OWNER,
            stage=VaultPipelineStage.CLASSIFY.value,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            outcome=VaultPipelineOutcome.QUEUED.value,
            attempt_count=0,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
        session.add(run)
        await session.commit()
        assert run.id is not None
        return run.id


async def _read_run(factory: async_sessionmaker[AsyncSession], run_id: int) -> VaultPipelineRun:
    """Read committed truth independently of either contender's ORM identity map."""
    async with factory() as session:
        result = await session.execute(
            select(VaultPipelineRun).where(VaultPipelineRun.id == run_id)
        )
        return result.scalars().one()


async def _keyed_request(
    factory: async_sessionmaker[AsyncSession], client: HttpCreekVaultClient
) -> None:
    """Use the production request's account barrier and request-scoped relay context."""
    async with factory() as session, hold_account(session, _OWNER):
        with forwarding_provider_key(
            VaultProviderKey(provider=VaultKeyProvider.ANTHROPIC, _secret=ANTHROPIC_KEY)
        ):
            await drive_vault_pipeline(
                session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
            )


async def _vault_client(http: httpx.AsyncClient) -> HttpCreekVaultClient:
    """Handshake one worker's real adapter against the local wire fixture."""
    client = HttpCreekVaultClient(
        "https://vault.example.test", str(_OWNER), http_client=http, pin_destination=False
    )
    await client.handshake()
    return client


def _resolver(client: HttpCreekVaultClient) -> pipeline.VaultClientResolver:
    """The tick resolves only the one live account's vault."""

    async def resolve(_session: AsyncSession, user_id: int) -> CreekVaultPipelineClient:
        assert user_id == _OWNER
        return client

    return resolve


@dataclass
class _HeldAdmission:
    """A tick's step paused on its queued snapshot, under its own lease."""

    loaded: asyncio.Event = field(default_factory=asyncio.Event)
    release: asyncio.Event = field(default_factory=asyncio.Event)


def _pause_the_ticks_admission(monkeypatch: pytest.MonkeyPatch, run_id: int) -> _HeldAdmission:
    """Hold the tick's admission of ``run_id`` until the test releases it."""
    held = _HeldAdmission()

    async def pause_then_cas(
        session: AsyncSession,
        client: CreekVaultPipelineClient,
        run: VaultPipelineRun,
        stage: VaultPipelineStage,
        *,
        budget: float | None = None,
    ) -> RunResult | None:
        """Commit the step's read, signal it, and wait before the real compare-and-set."""
        if run.id == run_id and not held.loaded.is_set():
            await session.commit()
            held.loaded.set()
            await held.release.wait()
        return await start_queued_run(session, client, run, stage, budget=budget)

    monkeypatch.setattr(vault_pass_step, "_start_queued_run", pause_then_cas)
    return held


@pytest.mark.asyncio
async def test_a_keyed_request_leaves_a_row_a_tick_is_stepping_to_that_tick(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The tick's lease holds the row: the request sends nothing, and the tick admits it keyless."""
    wire = _RacingVault(_RaceGates())
    wire.gates.release_submit.set()
    run_id = await _seed_queue(concurrent_session_factory)
    held = _pause_the_ticks_admission(monkeypatch, run_id)
    async with httpx.AsyncClient(transport=httpx.MockTransport(wire)) as http:
        tick_client, request_client = await _vault_client(http), await _vault_client(http)
        now = datetime.now(UTC)
        await pipeline.resume_vault_pipeline_runs(concurrent_session_factory, now=now)
        stepping = asyncio.create_task(
            tick_vault_passes(concurrent_session_factory, _resolver(tick_client), now=now)
        )
        try:
            await asyncio.wait_for(held.loaded.wait(), _SETTLE_SECONDS)
            leased = await _read_run(concurrent_session_factory, run_id)
            assert leased.resume_claim_id is not None

            await _keyed_request(concurrent_session_factory, request_client)

            assert wire.posts == []
            untouched = await _read_run(concurrent_session_factory, run_id)
            assert untouched.resume_claim_id == leased.resume_claim_id
        finally:
            held.release.set()
        await asyncio.wait_for(stepping, _SETTLE_SECONDS)
        await recover_on_ticks(concurrent_session_factory, _resolver(tick_client))

    finished = await _read_run(concurrent_session_factory, run_id)
    assert len(wire.posts) == 1
    assert PROVIDER_KEY_HEADER not in wire.posts[0].headers
    assert finished.outcome == VaultPipelineOutcome.COMPLETED.value
    assert (finished.resume_claim_id, finished.resume_claimed_at) == (None, None)


async def _abandon_lease(factory: async_sessionmaker[AsyncSession], run_id: int) -> None:
    """Represent a dead worker past the production stale-claim horizon."""
    async with factory() as session:
        run = await session.get(VaultPipelineRun, run_id)
        assert run is not None
        run.resume_claim_id = _OLD_CLAIM
        run.resume_claimed_at = datetime.now(UTC) - RESUME_CLAIM_STALE_AFTER - timedelta(seconds=1)
        session.add(run)
        await session.commit()


@pytest.mark.asyncio
async def test_a_keyed_request_takes_a_dead_owners_row_and_the_tick_follows_its_handle(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A stale lease is the request's to take: it admits keyed, and ticks poll keyless."""
    wire = _RacingVault(_RaceGates())
    wire.gates.release_submit.set()
    run_id = await _seed_queue(concurrent_session_factory)
    await _abandon_lease(concurrent_session_factory, run_id)
    async with httpx.AsyncClient(transport=httpx.MockTransport(wire)) as http:
        client = await _vault_client(http)
        await _keyed_request(concurrent_session_factory, client)

        admitted = await _read_run(concurrent_session_factory, run_id)
        assert admitted.job_id == _FIRST_JOB
        assert admitted.resume_claim_id is None
        assert wire.polls == []

        await recover_on_ticks(concurrent_session_factory, _resolver(client))

    finished = await _read_run(concurrent_session_factory, run_id)
    assert len(wire.posts) == 1
    assert wire.posts[0].headers.get(PROVIDER_KEY_HEADER) == ANTHROPIC_KEY
    assert {request.url.path for request in wire.polls} == {_JOB_PREFIX + _FIRST_JOB}
    assert all(PROVIDER_KEY_HEADER not in request.headers for request in wire.polls)
    assert finished.outcome == VaultPipelineOutcome.COMPLETED.value
    assert finished.attempt_count == 1
    assert (finished.resume_claim_id, finished.resume_claimed_at) == (None, None)


async def _seed_known_handle(factory: async_sessionmaker[AsyncSession]) -> int:
    """Leave linking due after one already admitted classification snapshot.

    A document import's, because a journal save climbs no linker after its
    classification (#3817): only the whole ladder has successors to climb.
    """
    run_id = await _seed_queue(factory)
    async with factory() as session:
        run = await session.get(VaultPipelineRun, run_id)
        assert run is not None
        run.trigger = VaultPipelineTrigger.DOCUMENT_IMPORT.value
        run.outcome = VaultPipelineOutcome.ATTEMPTED.value
        run.attempt_count = 1
        run.job_id = _FIRST_JOB
        session.add(run)
        await session.commit()
    return run_id


@pytest.mark.asyncio
async def test_two_workers_ticking_one_known_handle_poll_it_once_and_climb_once(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """The durable lease, not an in-process task map, picks the one worker that steps a row."""
    wire = _RacingVault(_RaceGates())
    run_id = await _seed_known_handle(concurrent_session_factory)
    async with httpx.AsyncClient(transport=httpx.MockTransport(wire)) as http:
        first, second = await _vault_client(http), await _vault_client(http)
        now = datetime.now(UTC)
        await pipeline.resume_vault_pipeline_runs(concurrent_session_factory, now=now)
        await asyncio.wait_for(
            asyncio.gather(
                tick_vault_passes(concurrent_session_factory, _resolver(first), now=now),
                tick_vault_passes(concurrent_session_factory, _resolver(second), now=now),
            ),
            _SETTLE_SECONDS,
        )
        await recover_on_ticks(concurrent_session_factory, _resolver(first))

    assert not wire.posts
    assert len(wire.polls) == 1
    assert len(wire.links) == len(_LINKERS)
    assert PROVIDER_KEY_HEADER not in wire.polls[0].headers
    assert all(PROVIDER_KEY_HEADER not in request.headers for request in wire.links)
    async with concurrent_session_factory() as session:
        result = await session.execute(
            select(VaultPipelineRun).where(VaultPipelineRun.user_id == _OWNER)
        )
        rows = result.scalars().all()
    assert len(rows) == 1 + len(_LINKERS)
    assert all(row.outcome == VaultPipelineOutcome.COMPLETED.value for row in rows)
    assert all(row.resume_claim_id is None for row in rows)
    assert run_id == rows[0].id
