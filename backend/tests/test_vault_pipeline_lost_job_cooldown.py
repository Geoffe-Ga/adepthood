"""A job lost to a dead worker is not re-admitted within seconds (#3854).

The 2026-11-29 incident: a whole-corpus LLM classification ran a 1 GB managed
vault out of memory. The kernel killed the vault's process mid-pass at 17:41:49Z,
Fly restarted it, and Creek rewrote the orphaned job ``failed``
(``failure_reason: worker_lost``, ``failure_code: null`` on the wire). The
continuation's one-second transient retry resubmitted the same whole-corpus pass
to the restarted, still-starved vault at 17:42:42Z, and that pass was itself
trending to OOM.

Pinned here: a job that was admitted and then came back failed with no reason
waits out a cooldown measured in minutes before the same pass is admitted again.
The cooldown doubles and is capped. A ``busy`` failure keeps the short retry.
"""

from __future__ import annotations

import json
import time
from collections.abc import AsyncIterator
from http import HTTPStatus
from pathlib import Path
from typing import Final
from uuid import UUID

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from models.user import User
from models.vault_pipeline_run import VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger, drive_vault_pipeline

# Bound by import rather than reached by attribute access, as the neighbouring
# retry suites bind ``_MAX_STAGE_ATTEMPTS``: the schedule is the unit under test.
from services.creek_vault_pipeline import _retry_delay_seconds as retry_delay_seconds

_FIXTURES: Final = Path(__file__).parent / "fixtures"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "lost-job-vault-credential"  # pragma: allowlist secret
_UNUSED_HASH: Final = "not-a-real-hash"  # pragma: allowlist secret
_OWNER: Final = 1
_CLASSIFICATIONS: Final = "/v1/classifications"
_JOBS: Final = "/v1/jobs/"
_FAST: Final = 0.001
#: A cooldown long enough to measure against the fast retry, short enough to wait out.
_TEST_COOLDOWN: Final = 0.25


def _capabilities() -> dict[str, object]:
    """The 0.29 handshake image, which advertises durable jobs."""
    path = _FIXTURES / "creek_jobs_v029" / "examples" / "capabilities" / "success.json"
    loaded: dict[str, object] = json.loads(path.read_bytes())
    return loaded


def _classified() -> dict[str, object]:
    """A published counts-only classification result."""
    path = _FIXTURES / "creek_v1" / "examples" / "pipeline" / "success.json"
    loaded: dict[str, object] = json.loads(path.read_bytes())
    loaded["method"] = "llm"
    return loaded


def _linked(method: str) -> dict[str, object]:
    """A published counts-only link result for ``method``."""
    path = _FIXTURES / "creek_v1" / "examples" / "pipeline" / "empty.json"
    loaded: dict[str, object] = json.loads(path.read_bytes())
    loaded["method"] = method
    return loaded


class _RestartingVault:
    """A vault whose first ``lost`` admitted jobs die with their worker.

    A lost job reads as Creek's recovery rule writes it: ``failed`` with
    ``failure_code: null``. Every admission's moment is recorded, so a test can
    measure how long the pipeline waited before handing the pass back.
    """

    def __init__(self, *, lost: int, failure_code: str | None = None) -> None:
        """Script how many jobs are lost, and the code their failure carries."""
        self.admitted_at: list[float] = []
        self._lost = lost
        self._failure_code = failure_code
        self._lost_jobs: set[str] = set()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, admissions, job polls and synchronous link stages."""
        path = request.url.path
        if path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=_capabilities())
        if path == _CLASSIFICATIONS:
            return self._admit()
        if path.startswith(_JOBS):
            return self._status(path.removeprefix(_JOBS))
        return httpx.Response(HTTPStatus.OK, json=_linked(json.loads(request.content)["method"]))

    def _admit(self) -> httpx.Response:
        """Admit one pass as its own job, losing the first ``lost`` of them."""
        self.admitted_at.append(time.monotonic())
        job_id = str(UUID(int=len(self.admitted_at)))
        if len(self._lost_jobs) < self._lost:
            self._lost_jobs.add(job_id)
        return httpx.Response(
            HTTPStatus.ACCEPTED, json={"status": "accepted", "job_id": job_id, "state": "queued"}
        )

    def _status(self, job_id: str) -> httpx.Response:
        """A lost job's recovered failure, or a surviving job's counts."""
        if job_id not in self._lost_jobs:
            succeeded = {"status": "ok", "job_id": job_id, "state": "succeeded"}
            return httpx.Response(HTTPStatus.OK, json={**succeeded, "result": _classified()})
        failed = {"status": "ok", "job_id": job_id, "state": "failed", "result": None}
        return httpx.Response(HTTPStatus.OK, json={**failed, "failure_code": self._failure_code})


@pytest.fixture
def _clocks(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fast polls and transient retries, and a cooldown a test can tell apart from them.

    Not autouse: the schedule tests read the real constants.
    """
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", _FAST)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", _FAST)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", _TEST_COOLDOWN)


@pytest_asyncio.fixture
async def _owner(db_session: AsyncSession) -> AsyncIterator[None]:
    """The account the ladder climbs for, with an empty continuation registry around it."""
    db_session.add(User(id=_OWNER, email="lost-owner@example.com", password_hash=_UNUSED_HASH))
    await db_session.commit()
    await pipeline.close_vault_pipeline_tasks()
    yield
    await pipeline.close_vault_pipeline_tasks()


async def _drive(session: AsyncSession, vault: _RestartingVault) -> None:
    """One pass and the continuation it leaves running, to the end."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.ON_DEMAND
        )
        await pipeline.wait_for_vault_pipeline_tasks()


async def _classify_outcomes(session: AsyncSession) -> list[tuple[str, int]]:
    """Every classification row as ``(outcome, attempt_count)``, oldest first."""
    session.expire_all()
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value)
        .order_by(col(VaultPipelineRun.id))
    )
    return [(row.outcome, row.attempt_count) for row in result.scalars()]


class TestTheCooldownSchedule:
    """The delay before each resubmit, read straight off the real constants."""

    @pytest.mark.parametrize(
        ("attempt", "expected"),
        [(1, 5 * 60.0), (2, 10 * 60.0), (3, 20 * 60.0), (4, 30 * 60.0), (9, 30 * 60.0)],
    )
    def test_a_lost_job_waits_minutes_doubling_to_a_cap(
        self, attempt: int, expected: float
    ) -> None:
        """Five minutes, then ten, then twenty, never past thirty."""
        assert retry_delay_seconds(attempt, lost=True) == expected

    @pytest.mark.parametrize(("attempt", "expected"), [(1, 1.0), (2, 2.0), (9, 30.0)])
    def test_a_transient_refusal_keeps_its_short_retry(self, attempt: int, expected: float) -> None:
        """A busy answer or a refused admission still retries in seconds."""
        assert retry_delay_seconds(attempt, lost=False) == expected


@pytest.fixture
def delays_asked(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, bool]]:
    """Record each ``(attempt, lost)`` the back-off asked for, calling through unchanged."""
    asked: list[tuple[int, bool]] = []
    real = retry_delay_seconds

    def _recording(attempt_count: int, *, lost: bool) -> float:
        asked.append((attempt_count, lost))
        return real(attempt_count, lost=lost)

    monkeypatch.setattr(pipeline, "_retry_delay_seconds", _recording)
    return asked


@pytest.mark.usefixtures("_clocks", "_owner")
class TestALostJobIsNotReadmittedAtOnce:
    """Driven through the real adapter and the real continuation."""

    @pytest.mark.asyncio
    async def test_the_resubmit_waits_out_the_cooldown(
        self, db_session: AsyncSession, delays_asked: list[tuple[int, bool]]
    ) -> None:
        """The same pass goes back only after the cooldown, then lands."""
        vault = _RestartingVault(lost=1)
        await _drive(db_session, vault)
        first, second = vault.admitted_at
        assert delays_asked == [(1, True)]
        assert second - first >= _TEST_COOLDOWN
        assert await _classify_outcomes(db_session) == [("completed", 2)]

    @pytest.mark.asyncio
    async def test_a_busy_failure_is_not_mistaken_for_a_lost_job(
        self, db_session: AsyncSession, delays_asked: list[tuple[int, bool]]
    ) -> None:
        """``busy`` names its cause, so its resubmit takes the short retry."""
        vault = _RestartingVault(lost=1, failure_code="busy")
        await _drive(db_session, vault)
        assert len(vault.admitted_at) == 2
        assert delays_asked == [(1, False)]
