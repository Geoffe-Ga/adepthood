"""AI or nothing, at the two seams the ladder's own tests do not reach (#3817).

**The job poll hears ``inference_unavailable``.** Creek-Vault#2152 publishes the
code only to a poll declaring the minor it shipped at, the way ``busy`` is
served from 0.29. The poll declares that minor to a vault whose handshake lists
it, and keeps declaring 0.29 to one that does not -- so behaviour is right
against today's contract and the one after it.

The fake below serves the code the way Creek's ``_served_failure_code`` serves
``busy``. No snapshot is vendored for it because Creek had not merged #2152 when
this was written: the minor is :data:`INFERENCE_UNAVAILABLE_SINCE_MINOR`, an
assumption named beside its definition.

**A ``temporal`` row left going is nobody's to finish.** ``temporal`` is not a
rung any more. A row an older build left ``queued`` or ``attempted`` is neither
resumed at startup nor read as a pass still going.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final
from uuid import UUID

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from domain.creek_vault import (
    VaultJobFailureCode,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineJobState,
    VaultPipelineStage,
)
from domain.vault_job_failure import (
    BUSY_FAILURE_CODE_SINCE_MINOR,
    INFERENCE_UNAVAILABLE_SINCE_MINOR,
    failure_code_is_final,
)
from domain.vault_model_only import RETIRED_PIPELINE_STAGES
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline_join import pipeline_pass_in_flight
from services.creek_vault_pipeline_lease import (
    ResumeWindow,
    claim_one_resumable_run,
    resumable_run_exists,
)

_FIXTURES: Final = Path(__file__).parent / "fixtures"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "ai-or-nothing-test-key"  # pragma: allowlist secret
_CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_PINNED_MINOR: Final = "0.22"
_JOBS: Final = "/v1/jobs/"
_ADMISSIONS: Final = {"classify": "/v1/classifications", "link": "/v1/links"}
_JOB_ID: Final = "88888888-8888-4888-8888-888888888888"
_NO_MODEL: Final = "inference_unavailable"
_OWNER: Final = 1
_STALE_AFTER: Final = timedelta(minutes=5)
_RETIRED: Final = "temporal"


def _window() -> ResumeWindow:
    """A startup scan's window: a stale claim, or no claim at all, is resumable."""
    return ResumeWindow.at(datetime.now(UTC), _STALE_AFTER, timedelta(0))


def _minor(text: str) -> tuple[int, ...]:
    """A declared ``"0.41"``-style minor as comparable integers."""
    return tuple(int(part) for part in text.split("."))


def _capabilities(*extra_minors: str) -> dict[str, Any]:
    """The vendored 0.29 handshake, also listing ``extra_minors``."""
    path = _FIXTURES / "creek_jobs_v029" / "examples" / "capabilities" / "success.json"
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    loaded["supported_contract_minors"] = [*extra_minors, *loaded["supported_contract_minors"]]
    return loaded


class _NoModelVault:
    """A vault whose one admitted job had no model to run on."""

    def __init__(self, capabilities: dict[str, Any]) -> None:
        """Serve ``capabilities`` at the handshake."""
        self.capabilities = capabilities
        self.declared: dict[str, str | None] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, either admission, and the job poll."""
        declared = request.headers.get(_CONTRACT_HEADER)
        self.declared[request.url.path] = declared
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=self.capabilities)
        if request.url.path in _ADMISSIONS.values():
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _JOB_ID, "state": "queued"}
            )
        heard = _minor(declared or "0.0") >= _minor(INFERENCE_UNAVAILABLE_SINCE_MINOR)
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "job_id": _JOB_ID,
                "state": "failed",
                "result": None,
                "failure_code": _NO_MODEL if heard else None,
            },
        )


async def _admit_and_poll(vault: _NoModelVault, kind: str) -> object:
    """Handshake, admit one ``kind`` pass, and poll its job through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        assert (await client.handshake()).available
        admitted = (
            await client.classify_corpus()
            if kind == "classify"
            else await client.link_corpus(VaultLinkStage.EMBEDDINGS)
        )
        assert isinstance(admitted, VaultPipelineJob)
        return await client.pipeline_job(admitted)


def test_the_code_is_creeks_word_and_it_is_final() -> None:
    """One closed token, never resubmitted on its own: no retry gives a vault a model."""
    assert VaultJobFailureCode.INFERENCE_UNAVAILABLE.value == _NO_MODEL
    assert failure_code_is_final(VaultJobFailureCode.INFERENCE_UNAVAILABLE)
    assert _minor(INFERENCE_UNAVAILABLE_SINCE_MINOR) > _minor(BUSY_FAILURE_CODE_SINCE_MINOR)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "stage"),
    [("classify", VaultPipelineStage.CLASSIFY), ("link", VaultPipelineStage.EMBEDDINGS)],
)
async def test_a_vault_listing_the_minor_is_polled_at_it_and_a_job_with_no_model_says_so(
    kind: str, stage: VaultPipelineStage
) -> None:
    """The poll alone declares the newer minor; the admission, which may carry a key, does not."""
    vault = _NoModelVault(_capabilities(INFERENCE_UNAVAILABLE_SINCE_MINOR))

    polled = await _admit_and_poll(vault, kind)

    assert vault.declared[f"{_JOBS}{_JOB_ID}"] == INFERENCE_UNAVAILABLE_SINCE_MINOR
    assert vault.declared[_ADMISSIONS[kind]] == _PINNED_MINOR
    assert polled == VaultPipelineJob(
        job_id=UUID(_JOB_ID),
        stage=stage,
        state=VaultPipelineJobState.FAILED,
        failure_code=VaultJobFailureCode.INFERENCE_UNAVAILABLE,
    )


@pytest.mark.asyncio
async def test_a_vault_on_todays_contract_is_still_polled_at_0_29_and_hears_no_code() -> None:
    """A vault that does not list the minor is never declared it: Creek would refuse the poll."""
    vault = _NoModelVault(_capabilities())

    polled = await _admit_and_poll(vault, "classify")

    assert vault.declared[f"{_JOBS}{_JOB_ID}"] == BUSY_FAILURE_CODE_SINCE_MINOR
    assert isinstance(polled, VaultPipelineJob)
    assert polled.state is VaultPipelineJobState.FAILED
    assert polled.failure_code is None


# -- a temporal row left going ---------------------------------------------------


async def _seed(session: AsyncSession, stage: str, outcome: VaultPipelineOutcome) -> None:
    """One account and one row for ``stage`` in ``outcome``, old enough to be claimable."""
    session.add(User(id=_OWNER, email="ai-or-nothing@example.com", password_hash="x"))
    session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage=stage,
            trigger="document_import",
            outcome=outcome.value,
            attempt_count=0 if outcome is VaultPipelineOutcome.QUEUED else 1,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
            ran_at=datetime.now(UTC) - timedelta(days=1),
        )
    )
    await session.commit()


def test_temporal_is_the_one_retired_rung() -> None:
    """The word stays in the stored vocabulary and is no member of the ladder."""
    assert RETIRED_PIPELINE_STAGES == (_RETIRED,)
    assert _RETIRED not in {stage.value for stage in VaultPipelineStage}
    assert _RETIRED not in {stage.value for stage in VaultLinkStage}


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [VaultPipelineOutcome.QUEUED, VaultPipelineOutcome.ATTEMPTED])
async def test_a_temporal_row_left_going_is_never_resumed_or_read_as_going(
    db_session: AsyncSession, outcome: VaultPipelineOutcome
) -> None:
    """Startup finds nothing to claim, and the account is not held as mid-pass."""
    await _seed(db_session, _RETIRED, outcome)

    assert await resumable_run_exists(db_session, _window()) is False
    assert await claim_one_resumable_run(db_session, _window()) is None
    assert await pipeline_pass_in_flight(db_session, _OWNER) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [VaultPipelineOutcome.QUEUED, VaultPipelineOutcome.ATTEMPTED])
async def test_a_live_rung_left_going_still_is(
    db_session: AsyncSession, outcome: VaultPipelineOutcome
) -> None:
    """The filter is about the stage alone: an embeddings row in the same state is claimed."""
    await _seed(db_session, VaultPipelineStage.EMBEDDINGS.value, outcome)

    assert await pipeline_pass_in_flight(db_session, _OWNER) is True
    assert await resumable_run_exists(db_session, _window()) is True
    claimed = await claim_one_resumable_run(db_session, _window())
    assert claimed is not None
    assert claimed.stage == VaultPipelineStage.EMBEDDINGS.value
