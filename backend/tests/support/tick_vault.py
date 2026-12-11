"""A scriptable contract vault for driving a vault pass with nothing but ticks (#3879).

Classification and embedding preparation are admitted as durable jobs, eddies
and threads answer inline, every status read takes the next state off the job's
script, and every request is recorded. A script state ``"hang"`` never answers,
which is how a test stands in for a cold vault that holds a slot.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

import httpx
import pytest
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from conftest import test_session_factory
from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from main import app
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import vault_bulk_import_pass
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultClientResolver, resume_vault_pipeline_runs
from services.vault_pass_tick import tick_vault_passes

VAULT_URL: Final = "https://vault.example.test"
API_KEY: Final = "test-key"  # pragma: allowlist secret
CLASSIFICATION_JOB: Final = "11111111-1111-4111-8111-111111111111"
EMBEDDING_JOB: Final = "22222222-2222-4222-8222-222222222222"

CLASSIFICATIONS_PATH: Final = "/v1/classifications"
LINKS_PATH: Final = "/v1/links"
JOBS_PREFIX: Final = "/v1/jobs/"
CAPABILITIES_PATH: Final = "/v1/capabilities"

#: Fragment and link counts every landed answer reports.
FRAGMENTS: Final = 12
LINKS: Final = 7

_BUNDLE = Path(__file__).resolve().parents[1] / "fixtures" / "creek_v1"
_UNAVAILABLE: Final = 503
_ACCEPTED: Final = 202
_OK: Final = 200
_NOT_FOUND: Final = 404


def example(capability: str, cell: str) -> dict[str, Any]:
    """Load one vendored example body."""
    path = _BUNDLE / "examples" / capability / f"{cell}.json"
    loaded: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


def _link_body(stage: str) -> dict[str, Any]:
    """A LinkResponse shaped like the vendored one, echoing ``stage``."""
    body = example("pipeline", "empty")
    body["method"] = stage
    body["fragment_count"] = FRAGMENTS
    body["link_count"] = LINKS
    return body


class TickVault:
    """A vault whose every job answers from a per-job script, ``succeeded`` once it runs out."""

    def __init__(
        self,
        *,
        script: dict[str, list[str]] | None = None,
        refuse_classifications: int = 0,
        failure_code: str | None = None,
    ) -> None:
        """``refuse_classifications`` admissions are answered 503 before any is accepted."""
        self.script = {job: list(states) for job, states in (script or {}).items()}
        self.refuse_classifications = refuse_classifications
        self.failure_code = failure_code
        self.paths: list[str] = []
        self.bodies: list[Any] = []
        #: Set once a status read has begun its ``"hang"``: the read is in flight.
        self.hung = asyncio.Event()

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        """Serve the handshake, the two admissions, inline links and job status."""
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        self.paths.append(path)
        self.bodies.append(body)
        if path == CAPABILITIES_PATH:
            return httpx.Response(_OK, json=example("capabilities", "success"))
        if path == CLASSIFICATIONS_PATH:
            return self._classification()
        if path == LINKS_PATH:
            return self._link(body)
        if path.startswith(JOBS_PREFIX):
            return await self._status(path.removeprefix(JOBS_PREFIX))
        return httpx.Response(
            _NOT_FOUND, json={"code": "not_found", "message": "no", "request_id": "r"}
        )

    def _classification(self) -> httpx.Response:
        """Accept an LLM pass, after the scripted refusals."""
        if self.refuse_classifications:
            self.refuse_classifications -= 1
            return httpx.Response(_UNAVAILABLE, json=example("pipeline", "unavailable-service"))
        return _accepted(CLASSIFICATION_JOB)

    @staticmethod
    def _link(body: object) -> httpx.Response:
        """Admit embedding preparation; answer eddies and threads inline."""
        assert isinstance(body, dict)
        if body == {"method": "embeddings"}:
            return _accepted(EMBEDDING_JOB)
        return httpx.Response(_OK, json=_link_body(body["method"]))

    async def _status(self, job_id: str) -> httpx.Response:
        """Answer the job's next scripted state."""
        states = self.script.get(job_id, [])
        state = states.pop(0) if states else "succeeded"
        if state == "hang":
            self.hung.set()
            await asyncio.Event().wait()
        if state == "succeeded":
            return _status(job_id, state, result=self._result(job_id))
        extra = {"failure_code": self.failure_code} if state == "failed" else {}
        return _status(job_id, state, **extra)

    @staticmethod
    def _result(job_id: str) -> dict[str, Any]:
        """A landed job's counts-only result."""
        if job_id == CLASSIFICATION_JOB:
            result = example("pipeline", "success")
            result["method"] = "llm"
            return result
        return _link_body("embeddings")

    def count(self, path: str) -> int:
        """How many requests reached ``path``."""
        return self.paths.count(path)

    @property
    def link_methods(self) -> list[str]:
        """Every link method submitted, in order."""
        return [
            body["method"]
            for path, body in zip(self.paths, self.bodies, strict=True)
            if path == LINKS_PATH
        ]


def _accepted(job_id: str) -> httpx.Response:
    """The published durable-admission shape."""
    return httpx.Response(
        _ACCEPTED, json={"status": "accepted", "job_id": job_id, "state": "queued"}
    )


def _status(job_id: str, state: str, **fields: object) -> httpx.Response:
    """One job-status document."""
    return httpx.Response(
        _OK, json={"status": "ok", "job_id": job_id, "state": state, "result": None, **fields}
    )


@asynccontextmanager
async def tick_vault_client(vault: TickVault) -> AsyncIterator[HttpCreekVaultClient]:
    """An adapter that dials ``vault``, closed afterwards."""
    http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
    try:
        yield HttpCreekVaultClient(VAULT_URL, API_KEY, http_client=http)
    finally:
        await http.aclose()


#: Enough ticks for any pass these suites drive, with its retries; past it is a hang.
MAX_TICKS: Final = 60


async def _next_check(factory: async_sessionmaker[AsyncSession]) -> datetime | None:
    """The earliest time any still-going row is due, if one is scheduled at all."""
    async with factory() as session:
        earliest = await session.scalar(
            select(func.min(col(VaultPipelineRun.next_check_at))).where(
                col(VaultPipelineRun.outcome).in_(
                    (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
                )
            )
        )
    if earliest is None:
        return None
    return earliest if earliest.tzinfo else earliest.replace(tzinfo=UTC)


async def recover_on_ticks(
    factory: async_sessionmaker[AsyncSession],
    resolve: VaultClientResolver,
    *,
    now: datetime | None = None,
    concurrency: int = 1,
) -> datetime:
    """Hand every orphan to the tick, then tick on a clock that jumps to each next check.

    What a restarted process does with an abandoned pass, without a sleep: the
    recovery scan makes each orphan due, and ticks carry it until no row is
    scheduled. Returns the clock the last tick ran at. One slot by default,
    because the in-memory test database shares a single connection between
    sessions, and two slots' transactions on it would interleave.
    """
    await resume_vault_pipeline_runs(factory, now=now)
    clock = datetime.now(UTC) if now is None else now
    for _ in range(MAX_TICKS):
        await tick_vault_passes(factory, resolve, now=clock, concurrency=concurrency)
        due = await _next_check(factory)
        if due is None:
            return clock
        clock = max(clock, due)
    return clock


#: The real pause between ticks while a live peer's job runs on the wall clock.
WALL_CLOCK_TICK_PAUSE_SECONDS: Final = 0.25

#: Past this many real seconds a wall-clock settle is a hang, not a slow job.
WALL_CLOCK_SETTLE_DEADLINE_SECONDS: Final = 60.0


async def settle_on_a_wall_clock(
    factory: async_sessionmaker[AsyncSession], resolve: VaultClientResolver
) -> None:
    """Tick on the jumping clock, but pause a real interval between ticks.

    For a live-server peer whose job finishes on real time rather than on its
    script: each tick still schedules from the jumped clock, so no test sleeps
    out a check interval, while the pause between ticks gives the peer's own
    clock room to run. Raises ``TimeoutError`` past the deadline.
    """
    clock = datetime.now(UTC)
    async with asyncio.timeout(WALL_CLOCK_SETTLE_DEADLINE_SECONDS):
        while True:
            await tick_vault_passes(factory, resolve, now=clock)
            due = await _next_check(factory)
            if due is None:
                return
            clock = max(clock, due)
            await asyncio.sleep(WALL_CLOCK_TICK_PAUSE_SECONDS)


def factory_for(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Sessions on the same engine as ``session``, as the tick opens its own."""
    if session.bind is None:
        raise RuntimeError("test session is not bound")
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


async def settle_on_ticks(
    session: AsyncSession,
    client: CreekVaultPipelineClient,
    *,
    now: datetime | None = None,
) -> datetime:
    """Carry every pass a request started to its end with ticks alone, on a jumping clock.

    What every worker's tick does after the request has returned (#3994): the
    one vault ``client`` answers for every row, as a test's single account has
    one vault. Returns the clock the last tick ran at.
    """

    async def _resolve(_session: AsyncSession, _user_id: int) -> CreekVaultPipelineClient:
        return client

    return await recover_on_ticks(factory_for(session), _resolve, now=now)


async def settle_served_vault(
    factory: async_sessionmaker[AsyncSession] | None = None,
    *,
    now: datetime | None = None,
) -> datetime:
    """Carry every pass to its end with ticks, each step reaching the vault the app serves.

    For route tests, which hand the app its vault as a dependency override: the
    tick resolves the same double for every row, as production resolves each
    account's own vault. ``factory`` defaults to the database the routes use --
    the concurrency fixture's, when a test runs on it, else the shared one.
    """
    provider = app.dependency_overrides[get_creek_vault_client]

    async def _resolve(_session: AsyncSession, _user_id: int) -> CreekVaultPipelineClient:
        served: CreekVaultPipelineClient = provider()
        return served

    if factory is None:
        concurrent: async_sessionmaker[AsyncSession] | None = getattr(
            app.state, "concurrent_session_factory", None
        )
        factory = test_session_factory if concurrent is None else concurrent
    return await recover_on_ticks(factory, _resolve, now=now)


def tick_while_bulk_runs_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    """Let every pause a bulk run's driver takes between reads be the ticks that end its pass.

    In production the driver reads durable rows while workers' ticks carry the
    pass (#3994); a test has no tick running beside it, so each pause the
    driver would sleep becomes a settle through the vault the app serves.
    """

    async def _ticks_instead_of_a_sleep(_seconds: float) -> None:
        await settle_served_vault()

    monkeypatch.setattr(vault_bulk_import_pass, "_pause", _ticks_instead_of_a_sleep)


def held_by_bobs_worker(run: VaultPipelineRun) -> VaultPipelineRun:
    """``run`` as another account's own worker holds it right now, with no check scheduled.

    A settle carries every row of every account it finds due; a test asserting
    that one account's press leaves another's pass alone seeds that pass with a
    live lease and no ``next_check_at``, so the settle's recovery scan finds it
    owned and none of its ticks reaches it.
    """
    run.resume_claim_id = "another-worker"
    run.resume_claimed_at = datetime.now(UTC)
    run.next_check_at = None
    return run
