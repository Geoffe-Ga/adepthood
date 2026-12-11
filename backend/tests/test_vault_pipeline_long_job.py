"""A durable job that runs for more than half an hour is followed to its end, not abandoned.

A ~13,000-fragment managed vault's LLM classification ran past the old
thirty-minute polling ceiling. Adepthood then stopped polling, recorded the
run ``ambiguous``, and four minutes later Fly's proxy auto-stopped the vault
Machine mid-pass: it counts only proxied traffic, and the status polls *were*
that traffic. The tick now reads the job at most a minute apart, up to one
multi-hour cap shared with the wait on a pass the vault reports going (#3994).

The clock is a tick's, not waited out: the ticks that follow the job run fifty
minutes after it was admitted.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from domain.vault_pass_waits import JOB_CEILING, KEEP_AWAKE_MAX_CHECK, PassCondition, pass_wait
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger
from services.vault_pass_start import drive_vault_pipeline
from tests.support.tick_vault import settle_on_ticks
from tests.test_creek_vault_pipeline import _OWNER, _example, _link_body, _seed_owner

_VAULT_URL = "https://vault.example.test"
_API_KEY = "long-job-test-key"  # pragma: allowlist secret
_JOB = "55555555-5555-4555-8555-555555555555"
_OLD_CEILING_SECONDS = 30 * 60
#: How long after its admission the ticks that follow the job run.
_FIFTY_MINUTES = timedelta(minutes=50)
_RUNNING_POLLS = 5
#: Fly's proxy stops an idle Machine about four minutes after proxied traffic
#: stops; a poll gap anywhere near that lets it stop the vault mid-pass.
_FLY_IDLE_STOP_SECONDS = 4 * 60


class _LongJobVault:
    """A vault whose LLM classification job reports running for a long while, then lands."""

    def __init__(self) -> None:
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
            return httpx.Response(
                200, json={"status": "ok", "job_id": _JOB, "state": "running", "result": None}
            )
        result: dict[str, Any] = _example("pipeline", "success")
        result["method"] = "llm"
        return httpx.Response(
            200, json={"status": "ok", "job_id": _JOB, "state": "succeeded", "result": result}
        )


@pytest_asyncio.fixture(autouse=True)
async def _a_live_owner(db_session: AsyncSession) -> AsyncGenerator[None, None]:
    """A live owner row, so the tick's steps find the account still live."""
    await _seed_owner(db_session)
    yield


@pytest.mark.asyncio
async def test_a_job_running_past_the_old_ceiling_is_followed_to_its_end(
    db_session: AsyncSession,
) -> None:
    """Fifty minutes after admission the job still reads ``running``, then lands completed."""
    vault = _LongJobVault()
    http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()

    try:
        await drive_vault_pipeline(
            db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.ON_DEMAND
        )
        await settle_on_ticks(db_session, client, now=datetime.now(UTC) + _FIFTY_MINUTES)
    finally:
        await http.aclose()

    db_session.expire_all()
    result = await db_session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    rows = list(result.scalars().all())
    assert (rows[0].stage, rows[0].outcome) == ("classify", VaultPipelineOutcome.COMPLETED.value)
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED.value}
    assert vault.polls == _RUNNING_POLLS + 1
    assert _FIFTY_MINUTES.total_seconds() > _OLD_CEILING_SECONDS


def test_one_multi_hour_cap_bounds_both_waits_and_checks_never_stretch_toward_fly_idle_stop() -> (
    None
):
    """The job's ceiling and the wait on a pass the vault reports going are one cap.

    The tick reads a running job, and re-reads a vault busy with another pass,
    at most a keep-awake interval apart however long either lasts, far inside
    the gap after which Fly stops an idle vault.
    """
    ceiling = JOB_CEILING.total_seconds()
    assert ceiling >= 2 * _OLD_CEILING_SECONDS
    for stage in VaultPipelineStage:
        assert pass_wait(stage, PassCondition.JOB_GOING).ceiling == JOB_CEILING
        assert pass_wait(stage, PassCondition.LOCK_HELD).ceiling == JOB_CEILING
    assert KEEP_AWAKE_MAX_CHECK.total_seconds() < _FLY_IDLE_STOP_SECONDS
