"""A timed-out eddies or threads call waits for the vault before it is sent again (#3866).

``eddies`` and ``threads`` are synchronous whole-vault passes under a 45 s
deadline, and Creek does not stop one when its caller goes away. On a large
vault ``threads`` cannot meet the deadline at all, and the bounded retry used to
send it again after one second and two: three whole-vault clustering passes in
about two minutes, each landing on a vault still computing the first.

Pinned here: after a linker call outlives its deadline, the next attempt waits a
cooldown no shorter than a lost job's, and then for the vault to report no pass
going, before it is sent. A call the vault refuses fast and by name keeps its
short retry. And a vault that admits these stages as jobs has them polled like
``embeddings`` -- the synchronous deadline never decides their fate.

Every clock here is zero: nothing sleeps, and each wait is read back from the
schedule it asked for rather than measured.
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, Callable
from typing import Any, Final

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import creek_vault_pipeline_hold as hold
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import _MAX_STAGE_ATTEMPTS as MAX_STAGE_ATTEMPTS
from services.creek_vault_pipeline import VaultPipelineTrigger, drive_vault_pipeline
from services.creek_vault_pipeline import _retry_delay_seconds as retry_delay_seconds
from tests.test_creek_vault_pipeline import _OWNER, _link_body, _seed_owner
from tests.test_vault_pipeline_ladder_order import _BUSY_503, _LadderVault

_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "linker-timeout-test-key"  # pragma: allowlist secret
_LINKS: Final = "/v1/links"
_STATUS: Final = "/v1/pipeline/status"
_NO_WAIT: Final = 0.0
_THREADS_JOB: Final = "55555555-5555-4555-8555-555555555555"


class _SlowThreadsVault(_LadderVault):
    """A 0.34 vault whose ``threads`` call outlives the deadline, and keeps running.

    Every timed-out call leaves the vault busy for one more status read, as a
    pass the caller abandoned would. ``events`` is the order the wire saw the
    linker submits and the status reads in.
    """

    def __init__(self, threads: Callable[[], httpx.Response]) -> None:
        """Answer ``threads`` with ``threads()``, which may raise a timeout."""
        super().__init__(link=self._answer)
        self._threads = threads
        self.events: list[str] = []
        self.job_answers: dict[str, dict[str, Any]] = {}

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        """Note the linker submits and status reads, then serve them as the ladder vault does."""
        if request.url.path == _STATUS:
            self.events.append("status")
        return await super().__call__(request)

    def _job(self, job_id: str) -> httpx.Response:
        """A job this vault admitted for a linker, or the ladder vault's own."""
        if job_id in self.job_answers:
            return httpx.Response(200, json=self.job_answers[job_id])
        return super()._job(job_id)

    def _answer(self, method: str) -> httpx.Response:
        self.events.append(method)
        if method != "threads":
            return httpx.Response(200, json=_link_body(method))
        try:
            return self._threads()
        except httpx.TimeoutException:
            # Creek does not stop a write when its caller goes away.
            self.going += 1
            raise

    @property
    def threads_sent(self) -> int:
        """How many times the threads pass reached the vault."""
        return self.events.count("threads")


def _times_out() -> httpx.Response:
    raise httpx.ReadTimeout("the threads pass outlived the deadline")


def _refused_busy() -> httpx.Response:
    return httpx.Response(503, json=_BUSY_503)


def _accepted_as_a_job() -> httpx.Response:
    return httpx.Response(
        202, json={"status": "accepted", "job_id": _THREADS_JOB, "state": "queued"}
    )


@pytest_asyncio.fixture(autouse=True)
async def _owner_and_an_empty_registry(db_session: AsyncSession) -> AsyncGenerator[None, None]:
    """A live owner row for the detached ladder, and no continuation left from another test."""
    await _seed_owner(db_session)
    await pipeline.close_vault_pipeline_tasks()
    try:
        yield
    finally:
        await pipeline.close_vault_pipeline_tasks()


@pytest.fixture(autouse=True)
def _zero_clocks(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every wait in these scenarios is a yield, never a sleep."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(hold, "FOREIGN_PASS_POLL_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(hold, "FOREIGN_PASS_POLL_MAX_SECONDS", _NO_WAIT)


@pytest.fixture
def delays_asked(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, bool]]:
    """Record each ``(attempt, lost-sized)`` back-off asked for, calling through unchanged."""
    asked: list[tuple[int, bool]] = []

    def _recording(attempt_count: int, *, lost: bool) -> float:
        asked.append((attempt_count, lost))
        return retry_delay_seconds(attempt_count, lost=lost)

    monkeypatch.setattr(pipeline, "_retry_delay_seconds", _recording)
    return asked


async def _press(session: AsyncSession, vault: _SlowThreadsVault) -> VaultPipelineRun:
    """One on-demand pass and the continuation it leaves, to the end; the threads row."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.ON_DEMAND
        )
        await pipeline.wait_for_vault_pipeline_tasks()
    session.expire_all()
    threads = await session.scalar(
        select(VaultPipelineRun).where(
            col(VaultPipelineRun.stage) == VaultPipelineStage.THREADS.value
        )
    )
    assert threads is not None
    return threads


@pytest.mark.asyncio
async def test_a_timed_out_threads_call_is_resent_only_after_a_cooldown_and_an_idle_vault(
    db_session: AsyncSession, delays_asked: list[tuple[int, bool]]
) -> None:
    """Each resubmit waits a lost-job cooldown, then reads the vault idle first."""
    vault = _SlowThreadsVault(_times_out)

    threads = await _press(db_session, vault)

    assert delays_asked == [(attempt, True) for attempt in range(1, MAX_STAGE_ATTEMPTS)]
    assert retry_delay_seconds(1, lost=True) >= retry_delay_seconds(1, lost=False)
    after_first = vault.events[vault.events.index("threads") :]
    # The vault was still busy with the abandoned call at each first read, so
    # the next send waited for a second read that found it idle.
    assert after_first == ["threads", "status", "status"] * (MAX_STAGE_ATTEMPTS - 1) + ["threads"]
    assert vault.link_while_going == []
    assert (threads.outcome, threads.attempt_count) == (
        VaultPipelineOutcome.AMBIGUOUS.value,
        MAX_STAGE_ATTEMPTS,
    )


@pytest.mark.asyncio
async def test_a_threads_call_refused_busy_keeps_its_short_retry(
    db_session: AsyncSession, delays_asked: list[tuple[int, bool]]
) -> None:
    """A named, fast refusal is an answer; it is retried in seconds, as before."""
    vault = _SlowThreadsVault(_refused_busy)

    threads = await _press(db_session, vault)

    assert delays_asked == [(attempt, False) for attempt in range(1, MAX_STAGE_ATTEMPTS)]
    assert vault.threads_sent == MAX_STAGE_ATTEMPTS
    assert threads.outcome == VaultPipelineOutcome.FAILED.value


@pytest.mark.asyncio
async def test_a_vault_that_admits_threads_as_a_job_has_it_polled_to_its_end(
    db_session: AsyncSession, delays_asked: list[tuple[int, bool]]
) -> None:
    """A 202 to threads is a durable handle, followed like embeddings, never resent."""
    vault = _SlowThreadsVault(_accepted_as_a_job)
    succeeded: dict[str, Any] = {
        "status": "ok",
        "job_id": _THREADS_JOB,
        "state": "succeeded",
        "result": _link_body("threads"),
    }
    vault.job_answers = {_THREADS_JOB: succeeded}

    threads = await _press(db_session, vault)

    assert delays_asked == []
    assert vault.threads_sent == 1
    assert (threads.outcome, threads.job_id) == (VaultPipelineOutcome.COMPLETED.value, _THREADS_JOB)
