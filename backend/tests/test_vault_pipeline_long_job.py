"""A durable job that runs for more than half an hour is followed to its end, not abandoned.

A ~13,000-fragment managed vault's LLM classification ran past the old
thirty-minute polling ceiling. Adepthood then stopped polling, recorded the
run ``ambiguous``, and four minutes later Fly's proxy auto-stopped the vault
Machine mid-pass: it counts only proxied traffic, and the status polls *were*
that traffic. The pipeline now keeps polling, at the same <= 5 s cadence, up to
one multi-hour cap shared with the wait on a pass the vault reports going.

The clock is patched, not waited out: every status read that answers
``running`` advances the event loop's clock by ten minutes, so the job reports
going for fifty minutes of loop time before it succeeds.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator
from typing import Any

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services import creek_vault_pipeline_hold as hold
from services import creek_vault_pipeline_scope as scope
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import (
    _JOB_POLL_MAX_SECONDS as JOB_POLL_MAX_SECONDS,
)
from services.creek_vault_pipeline import (
    _JOB_RECONCILIATION_BUDGET_SECONDS as JOB_POLL_CEILING_SECONDS,
)
from services.creek_vault_pipeline import VaultPipelineTrigger, drive_vault_pipeline
from tests.test_creek_vault_pipeline import _OWNER, _example, _link_body, _seed_owner

_VAULT_URL = "https://vault.example.test"
_API_KEY = "long-job-test-key"  # pragma: allowlist secret
_JOB = "55555555-5555-4555-8555-555555555555"
_OLD_CEILING_SECONDS = 30 * 60
_TEN_MINUTES = 10 * 60.0
_RUNNING_POLLS = 5
#: Fly's proxy stops an idle Machine about four minutes after proxied traffic
#: stops; a poll gap anywhere near that lets it stop the vault mid-pass.
_FLY_IDLE_STOP_SECONDS = 4 * 60


class _SlowClock:
    """The running loop's clock, which a test can push forward without waiting."""

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self._real = loop.time
        self.offset = 0.0

    def __call__(self) -> float:
        return self._real() + self.offset


class _LongJobVault:
    """A vault whose LLM classification job reports running for a long while, then lands."""

    def __init__(self, clock: _SlowClock) -> None:
        self._clock = clock
        self.polls = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/v1/capabilities":
            return httpx.Response(200, json=_example("capabilities", "success"))
        if path == "/v1/classifications":
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _JOB, "state": "queued"}
            )
        if path.startswith("/v1/jobs/"):
            return self._status()
        return httpx.Response(200, json=_link_body(json.loads(request.content)["method"]))

    def _status(self) -> httpx.Response:
        self.polls += 1
        if self.polls <= _RUNNING_POLLS:
            self._clock.offset += _TEN_MINUTES
            return httpx.Response(
                200, json={"status": "ok", "job_id": _JOB, "state": "running", "result": None}
            )
        result: dict[str, Any] = _example("pipeline", "success")
        result["method"] = "llm"
        return httpx.Response(
            200, json={"status": "ok", "job_id": _JOB, "state": "succeeded", "result": result}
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


@pytest.mark.asyncio
async def test_a_job_running_past_the_old_ceiling_is_followed_to_its_end(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fifty minutes of ``running`` then success lands completed, never ambiguous."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    clock = _SlowClock(asyncio.get_running_loop())
    monkeypatch.setattr(asyncio.get_running_loop(), "time", clock)
    vault = _LongJobVault(clock)
    http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()

    try:
        await drive_vault_pipeline(
            db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.ON_DEMAND
        )
        await pipeline.wait_for_vault_pipeline_tasks()
    finally:
        await http.aclose()

    db_session.expire_all()
    result = await db_session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    rows = list(result.scalars().all())
    assert (rows[0].stage, rows[0].outcome) == ("classify", VaultPipelineOutcome.COMPLETED.value)
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED.value}
    assert vault.polls == _RUNNING_POLLS + 1
    assert clock.offset > _OLD_CEILING_SECONDS


def test_one_multi_hour_cap_bounds_both_waits_and_polls_never_stretch_toward_fly_idle_stop() -> (
    None
):
    """The job poll and the wait on a pass the vault reports going share one ceiling.

    Polling stays at most five seconds apart however long the job runs, far
    inside the gap after which Fly stops an idle vault, and the foreign-pass
    re-read stays inside it too.
    """
    ceiling = scope.LONG_JOB_POLL_CEILING_SECONDS
    assert ceiling >= 2 * _OLD_CEILING_SECONDS
    assert ceiling == JOB_POLL_CEILING_SECONDS
    assert ceiling == hold.FOREIGN_PASS_WAIT_SECONDS
    assert JOB_POLL_MAX_SECONDS <= 5.0
    assert hold.FOREIGN_PASS_POLL_MAX_SECONDS < _FLY_IDLE_STOP_SECONDS
