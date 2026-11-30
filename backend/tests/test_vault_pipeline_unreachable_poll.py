"""A job poll that could not reach the vault is never read as the vault failing it (#3865).

On a CPU-starved vault a status read times out, and the handshake that follows
it times out too. The adapter then caches :meth:`HandshakeResult.unavailable`,
which advertises no capabilities, and the next status read used to be refused
*locally* by the pipeline gate. That refusal was mapped to a failed job with no
code -- how a job lost to a dead worker reads -- so the run forgot its job id,
cooled down, and sent the whole-corpus pass again beside the one still running.

A degraded handshake is evidence about reachability, not about what the vault
can do. Only an answer the vault gives -- the job's own terminal state, or a
handshake that succeeds without the pipeline -- ends the wait.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import (
    CreekCapabilityUnsupportedError,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
)
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger, resume_vault_pipeline_runs

_OWNER = 1
_OWNER_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret
_VAULT_URL = "https://vault.example.test"
_API_KEY = "test-key"  # pragma: allowlist secret
_JOB = "11111111-1111-4111-8111-111111111111"
_CAPABILITIES = "/v1/capabilities"
_CLASSIFICATIONS = "/v1/classifications"
_JOBS_PREFIX = "/v1/jobs/"
_BUNDLE = Path(__file__).parent / "fixtures" / "creek_v1"
#: Poll and cool down without waiting: a zero delay is a yield, not a sleep.
_NO_WAIT = 0.0


def _example(capability: str, cell: str) -> dict[str, Any]:
    """Load one vendored example body."""
    path = _BUNDLE / "examples" / capability / f"{cell}.json"
    loaded: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


def _capabilities(*, pipeline_offered: bool = True) -> httpx.Response:
    """A successful handshake, with or without the pipeline capability."""
    body = _example("capabilities", "success")
    if not pipeline_offered:
        body["capabilities"] = [name for name in body["capabilities"] if name != "pipeline"]
    return httpx.Response(200, json=body)


def _unreachable() -> httpx.Response:
    """What a starved vault's proxy answers: unavailable, nothing about the job."""
    return httpx.Response(503, json=_example("pipeline", "unavailable-service"))


def _job_succeeded() -> httpx.Response:
    """The admitted job's own terminal answer."""
    result = _example("pipeline", "success")
    result["method"] = "llm"
    return httpx.Response(
        200, json={"status": "ok", "job_id": _JOB, "state": "succeeded", "result": result}
    )


class _ScriptedVault:
    """A vault answering each route from its own script, then its default."""

    def __init__(self, *, handshakes: list[httpx.Response], polls: list[httpx.Response]) -> None:
        """Queue the answers in the order the routes are called."""
        self._handshakes = handshakes
        self._polls = polls
        self.paths: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Serve the next scripted answer for the route this request names."""
        path = request.url.path
        self.paths.append(path)
        if path == _CAPABILITIES:
            return self._handshakes.pop(0) if self._handshakes else _capabilities()
        if path.startswith(_JOBS_PREFIX):
            return self._polls.pop(0) if self._polls else _job_succeeded()
        assert path == _CLASSIFICATIONS
        return httpx.Response(202, json={"status": "accepted", "job_id": _JOB, "state": "queued"})

    def count(self, path: str) -> int:
        """How many requests reached ``path``."""
        return sum(sent == path for sent in self.paths)


@pytest_asyncio.fixture(autouse=True)
async def _owner(db_session: AsyncSession) -> None:
    """The live account whose pass is in flight."""
    db_session.add(
        User(id=_OWNER, email="unreachable-poll@example.com", password_hash=_OWNER_PASSWORD_HASH)
    )
    await db_session.commit()


@pytest_asyncio.fixture(autouse=True)
async def _no_waiting(monkeypatch: pytest.MonkeyPatch) -> AsyncGenerator[None, None]:
    """Poll and cool down on a zero delay, with an empty continuation registry."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", _NO_WAIT)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", _NO_WAIT)
    await pipeline.close_vault_pipeline_tasks()
    try:
        yield
    finally:
        await pipeline.close_vault_pipeline_tasks()


async def _resume_against(db_session: AsyncSession, vault: _ScriptedVault) -> VaultPipelineRun:
    """Resume one admitted classification against ``vault`` and return its settled row."""
    run = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        job_id=_JOB,
        attempt_count=1,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )
    db_session.add(run)
    await db_session.commit()
    run_id = run.id
    http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        return client

    assert db_session.bind is not None
    factory = async_sessionmaker(db_session.bind, class_=AsyncSession, expire_on_commit=False)
    try:
        await resume_vault_pipeline_runs(factory, _resolve)
        await pipeline.wait_for_vault_pipeline_tasks()
    finally:
        await http.aclose()
    db_session.expire_all()
    settled = await db_session.scalar(
        select(VaultPipelineRun).where(col(VaultPipelineRun.id) == run_id)
    )
    assert settled is not None
    return settled


@pytest.mark.asyncio
async def test_a_poll_and_a_handshake_that_both_time_out_keep_the_job(
    db_session: AsyncSession,
) -> None:
    """The job lands on its own answer; no second whole-corpus pass is sent."""
    vault = _ScriptedVault(
        # The resume's own handshake, then the one after the failed poll.
        handshakes=[_capabilities(), _unreachable()],
        polls=[_unreachable()],
    )

    settled = await _resume_against(db_session, vault)

    assert vault.count(_CLASSIFICATIONS) == 0
    assert (settled.outcome, settled.job_id, settled.attempt_count) == (
        VaultPipelineOutcome.COMPLETED.value,
        _JOB,
        1,
    )
    # The degraded handshake was followed by another, not by a local refusal
    # read as the vault's: the second poll reached the wire.
    assert vault.count(f"{_JOBS_PREFIX}{_JOB}") == 2


@pytest.mark.asyncio
async def test_a_vault_that_answers_without_the_pipeline_still_ends_the_pass(
    db_session: AsyncSession,
) -> None:
    """A handshake that succeeds and no longer offers the pipeline is an answer."""
    vault = _ScriptedVault(
        handshakes=[_capabilities(), *[_capabilities(pipeline_offered=False)] * 8],
        polls=[_unreachable()],
    )

    settled = await _resume_against(db_session, vault)

    assert settled.outcome not in {
        VaultPipelineOutcome.ATTEMPTED.value,
        VaultPipelineOutcome.QUEUED.value,
        VaultPipelineOutcome.COMPLETED.value,
    }
    assert vault.count(_CLASSIFICATIONS) == 0
    assert vault.count(f"{_JOBS_PREFIX}{_JOB}") == 1


@pytest.mark.asyncio
async def test_a_client_that_never_reached_the_vault_still_refuses_a_poll_locally() -> None:
    """No answered handshake, no pipeline: the gate refuses without dialling."""
    vault = _ScriptedVault(handshakes=[_unreachable()], polls=[])
    http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    try:
        await client.handshake()
        with pytest.raises(CreekCapabilityUnsupportedError):
            await client.pipeline_job(
                VaultPipelineJob(
                    job_id=UUID(_JOB),
                    stage=VaultPipelineStage.CLASSIFY,
                    state=VaultPipelineJobState.QUEUED,
                )
            )
    finally:
        await http.aclose()

    assert vault.paths == [_CAPABILITIES]
