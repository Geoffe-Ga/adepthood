"""What adepthood does with a vault that advertises Creek's batch pipeline.

A vault takes journal entries and documents and files them as fragments, but a
fragment nobody classified carries no APTITUDE frequency, no Archetypal
Wavelength phase and no links -- so the reflection surface, the wheel read and
the invitation engine all run over an inert corpus. Creek's answer is two batch
routes, ``POST /v1/classifications`` and ``POST /v1/links``, and until now
adepthood called neither.

Every wire shape asserted here is read out of the vendored bundle under
``tests/fixtures/creek_v1/`` rather than written down a second time. The two
request schemas are ``additionalProperties: false``, so a body carrying a field
adepthood invented fails validation here instead of at a live vault -- which is
the whole reason the bundle is vendored.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncGenerator, Callable, Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Protocol
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from jsonschema import Draft202012Validator
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultPayloadError,
    VaultClassificationMethod,
    VaultClassificationPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
)
from domain.vault_model_only import CreekVaultClassifierRefusedError
from models.user import User
from models.vault_pipeline_follow_up import VaultPipelineFollowUp
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import creek_vault_client, vault_pass_tick
from services import creek_vault_pipeline as pipeline
from services import creek_vault_pipeline_lease as pipeline_lease
from services import creek_vault_pipeline_scope as pipeline_scope
from services.creek_vault_client import (
    _VAULT_TOTAL_DEADLINE_SECONDS as PRODUCTION_ADAPTER_DEADLINE_SECONDS,
)
from services.creek_vault_client import (
    CONTRACT_MINOR,
    HttpCreekVaultClient,
    LocalFallbackCreekVaultClient,
)
from services.creek_vault_pipeline import (
    _BACKGROUND_STAGE_BUDGET_SECONDS as PRODUCTION_BACKGROUND_STAGE_BUDGET_SECONDS,
)
from services.creek_vault_pipeline import _BACKGROUND_TASKS as BACKGROUND_TASKS
from services.creek_vault_pipeline import (
    _DEEP_RUN_BUDGET_SECONDS as PRODUCTION_DEEP_RUN_BUDGET_SECONDS,
)
from services.creek_vault_pipeline import (
    _JOURNAL_RUN_BUDGET_SECONDS as PRODUCTION_JOURNAL_BUDGET_SECONDS,
)
from services.creek_vault_pipeline import VaultPipelineTrigger, drive_vault_pipeline
from services.creek_vault_pipeline import _commit_finished_run as commit_finished_run
from services.creek_vault_pipeline import _PipelinePlan as PipelinePlan
from services.creek_vault_pipeline import _reconcile_run as reconcile_run
from services.creek_vault_pipeline import _RunResult as RunResult
from services.creek_vault_pipeline import (
    _settle_despite_cancellation as settle_despite_cancellation,
)
from services.creek_vault_pipeline import _StageCounts as StageCounts
from services.creek_vault_pipeline import _start_queued_run as start_queued_run
from services.creek_vault_telemetry import (
    VaultTelemetryOutcome,
    reset_vault_telemetry_for_tests,
    vault_outcome_counts,
)
from services.privacy_suspension import VAULT_SEND_SUSPEND_ENV_VAR
from tests.support.tick_vault import recover_on_ticks

_VAULT_URL = "https://vault.example.test"
_API_KEY = "test-key"  # pragma: allowlist secret
_OWNER = 1
# Never verified against: the ladder never authenticates, it only needs the row.
_OWNER_PASSWORD_HASH = "not-a-real-hash"  # pragma: allowlist secret

_BUNDLE = Path(__file__).parent / "fixtures" / "creek_v1"

_CLASSIFICATIONS_PATH = "/v1/classifications"
_LINKS_PATH = "/v1/links"
_JOBS_PREFIX = "/v1/jobs/"
_CAPABILITIES_PATH = "/v1/capabilities"

# The read budget the adapter applies to a call that waits on no content lock
# (#3860). The cold embedding stages exist precisely because they cannot fit
# inside it, so a recorded read timeout at or below this number means the
# per-call deadline never reached httpx and the feature is a no-op.
_ORDINARY_READ_BUDGET_SECONDS = 10.0
_CONCURRENT_RACE_SETTLE_SECONDS = 2.0

# #2933: a stage clock short enough to expire inside a submit, and a submit
# held for several whole clocks after Creek has already accepted its job.
_SUBMIT_BUDGET_SECONDS = 0.005
_SUBMIT_HELD_PAST_BUDGET_SECONDS = _SUBMIT_BUDGET_SECONDS * 10

# #2943: the embeddings rung's stage clock, and how many of them Creek holds
# the accepted submit for. The hold runs on the event loop after the stage
# timer is armed, so the clock expires inside the submit however loaded the
# machine is; the ratio only needs to exceed one.
_EMBEDDINGS_STAGE_CLOCK_SECONDS = 0.01
_EMBEDDINGS_HELD_CLOCKS = 5
# How far beyond a budget a clock step lands, so the lapse is never a tie.
_CLOCK_STEP_MARGIN_SECONDS = 1.0

# How many journal budgets the adapter's whole-request deadline spans in
# production, so a scaled-down test keeps the real relationship between them.
_PRODUCTION_ADAPTER_DEADLINE_TO_JOURNAL_BUDGET = (
    PRODUCTION_ADAPTER_DEADLINE_SECONDS / PRODUCTION_JOURNAL_BUDGET_SECONDS
)


def _example(capability: str, cell: str) -> dict[str, Any]:
    """Load one vendored example body."""
    path = _BUNDLE / "examples" / capability / f"{cell}.json"
    loaded: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return loaded


def _schema(name: str) -> Draft202012Validator:
    """Load one vendored schema as a validator."""
    path = _BUNDLE / "schemas" / f"{name}.schema.json"
    return Draft202012Validator(json.loads(path.read_text(encoding="utf-8")))


def _link_body(stage: str) -> dict[str, Any]:
    """A LinkResponse shaped like the vendored one, echoing ``stage``."""
    body = _example("pipeline", "empty")
    body["method"] = stage
    body["fragment_count"] = 12
    body["link_count"] = 7
    return body


class _Recorder:
    """A MockTransport handler recording every request that reached the wire."""

    def __init__(
        self,
        *,
        classification: httpx.Response | None = None,
        link: Callable[[str], httpx.Response] | None = None,
    ) -> None:
        """Bind optional overrides for either pipeline route."""
        self.requests: list[httpx.Request] = []
        self.bodies: list[Any] = []
        self._classification = classification
        self._link = link

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer one request, recording it first."""
        self.requests.append(request)
        self.bodies.append(json.loads(request.content) if request.content else None)
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(200, json=_example("capabilities", "success"))
        if request.url.path == _CLASSIFICATIONS_PATH:
            if self._classification is not None:
                return self._classification
            result = _example("pipeline", "success")
            result["method"] = json.loads(request.content)["method"]
            return httpx.Response(200, json=result)
        if request.url.path == _LINKS_PATH:
            stage = json.loads(request.content)["method"]
            if self._link is not None:
                return self._link(stage)
            return httpx.Response(200, json=_link_body(stage))
        return httpx.Response(404, json={"code": "not_found", "message": "no", "request_id": "r"})

    @property
    def paths(self) -> list[str]:
        """The path of every request that reached the wire, in order."""
        return [request.url.path for request in self.requests]

    @property
    def pipeline_bodies(self) -> list[Any]:
        """The decoded body of every pipeline request, in order."""
        return [
            body
            for request, body in zip(self.requests, self.bodies, strict=True)
            if request.url.path in {_CLASSIFICATIONS_PATH, _LINKS_PATH}
        ]


# A trickling answer takes this long, far beyond every budget the trickle
# tests set; a run that was not cut short therefore takes at least this long.
_TRICKLE_SECONDS = 3.0
# A run that was cut short finishes well under the trickle. The gap between
# the two absorbs scheduler delay on a loaded machine without letting an
# uncut run pass.
_CUT_RUN_CEILING_SECONDS = 2.0


class _SlowRecorder:
    """An async handler that answers only after ``delay`` seconds have really passed.

    Composition rather than a subclass of :class:`_Recorder`: the ordinary
    recorder is a *synchronous* handler, and an async override of the same name
    is not a compatible signature. Wrapping one keeps both handlers honest.
    """

    def __init__(
        self,
        *,
        delay: float,
        slow_link: str | None = None,
    ) -> None:
        """Bind how long each answer should take, and the recorder behind it.

        ``slow_link`` narrows the delay to one linker method, so a test can
        trickle a synchronous rung while every other exchange answers at once.
        """
        self._delay = delay
        self._slow_link = slow_link
        self._inner = _Recorder()

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record the request, wait, then answer as the ordinary recorder would.

        Recording happens *before* the delay on purpose: a call this test cuts
        short is one that reached the wire and never came back, and a recorder
        that only logged completed exchanges would make "the budget cut a call
        short" indistinguishable from "no call was ever made".
        """
        response = self._inner(request)
        if self._is_slow(request):
            await asyncio.sleep(self._delay)
        return response

    def _is_slow(self, request: httpx.Request) -> bool:
        """Whether this exchange is one the test asked to trickle."""
        if self._slow_link is None:
            return True
        return (
            request.url.path == _LINKS_PATH
            and json.loads(request.content)["method"] == self._slow_link
        )

    @property
    def requests(self) -> list[httpx.Request]:
        """Every request that reached the wire, in order."""
        return self._inner.requests


class _DurableJobRecorder:
    """A contract-0.14 vault whose long pipeline methods finish through jobs."""

    CLASSIFICATION_JOB = "11111111-1111-4111-8111-111111111111"
    EMBEDDING_JOB = "22222222-2222-4222-8222-222222222222"

    def __init__(
        self,
        *,
        reject_first_classification: bool = False,
        fail_first_classification_job: bool = False,
        lose_first_classification_job: bool = False,
        classification_method: str = "llm",
        job_failure_codes: Mapping[str, str] | None = None,
    ) -> None:
        """Optionally fault the first admission or first admitted job.

        ``job_failure_codes`` names jobs that end ``failed`` with a published
        reason, by job id.
        """
        self.requests: list[httpx.Request] = []
        self.bodies: list[Any] = []
        self.classification_submissions = 0
        self._reject_first_classification = reject_first_classification
        self._fail_first_classification_job = fail_first_classification_job
        self._lose_first_classification_job = lose_first_classification_job
        self._polls: dict[str, int] = {}
        self._classification_method = classification_method
        self._job_failure_codes = dict(job_failure_codes or {})

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Serve the published admission, status, and synchronous response shapes."""
        self.requests.append(request)
        body = json.loads(request.content) if request.content else None
        self.bodies.append(body)
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(200, json=_example("capabilities", "success"))
        if request.url.path == _CLASSIFICATIONS_PATH:
            return self._classification(body)
        if request.url.path == _LINKS_PATH:
            return self._link(body)
        if request.url.path.startswith(_JOBS_PREFIX):
            return self._status(request.url.path.removeprefix(_JOBS_PREFIX))
        return httpx.Response(404, json={"code": "not_found", "message": "no", "request_id": "r"})

    def _classification(self, body: object) -> httpx.Response:
        """Admit an LLM pass, after the optional one-shot availability fault."""
        self.classification_submissions += 1
        if self._reject_first_classification and self.classification_submissions == 1:
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        if body != {"method": "llm"}:
            return httpx.Response(422, json=_example("pipeline", "malformed-input"))
        return self._accepted(self.CLASSIFICATION_JOB)

    def _link(self, body: object) -> httpx.Response:
        """Admit embedding preparation and answer the short link methods inline."""
        if body == {"method": "embeddings"}:
            return self._accepted(self.EMBEDDING_JOB)
        assert isinstance(body, dict)
        return httpx.Response(200, json=_link_body(body["method"]))

    @staticmethod
    def _accepted(job_id: str) -> httpx.Response:
        """Return the published durable-admission shape."""
        return httpx.Response(
            202,
            json={"status": "accepted", "job_id": job_id, "state": "queued"},
        )

    def _status(self, job_id: str) -> httpx.Response:
        """Report running once, then the job's counts-only landed result."""
        if (
            job_id == self.CLASSIFICATION_JOB
            and self._lose_first_classification_job
            and self.classification_submissions == 1
        ):
            return httpx.Response(
                404,
                json={"code": "not_found", "message": "no", "request_id": "r"},
            )
        if (
            job_id == self.CLASSIFICATION_JOB
            and self._fail_first_classification_job
            and self.classification_submissions == 1
        ):
            return httpx.Response(
                200,
                json={"status": "ok", "job_id": job_id, "state": "failed", "result": None},
            )
        polls = self._polls.get(job_id, 0)
        self._polls[job_id] = polls + 1
        if polls == 0:
            return httpx.Response(
                200,
                json={"status": "ok", "job_id": job_id, "state": "running", "result": None},
            )
        if job_id in self._job_failure_codes:
            return httpx.Response(
                200,
                json={
                    "status": "ok",
                    "job_id": job_id,
                    "state": "failed",
                    "result": None,
                    "failure_code": self._job_failure_codes[job_id],
                },
            )
        if job_id == self.CLASSIFICATION_JOB:
            result = _example("pipeline", "success")
            result["method"] = self._classification_method
        else:
            result = _link_body("embeddings")
        return httpx.Response(
            200,
            json={"status": "ok", "job_id": job_id, "state": "succeeded", "result": result},
        )

    @property
    def paths(self) -> list[str]:
        """The path of every request that reached the wire, in order."""
        return [request.url.path for request in self.requests]

    @property
    def pipeline_bodies(self) -> list[Any]:
        """Bodies sent to pipeline admission routes, excluding status polls."""
        return [
            body
            for request, body in zip(self.requests, self.bodies, strict=True)
            if request.url.path in {_CLASSIFICATIONS_PATH, _LINKS_PATH}
        ]


class _RecorderLike(Protocol):
    """The recorder surface shared by synchronous mock Creek peers."""

    requests: list[httpx.Request]
    bodies: list[Any]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer one mock transport request."""


@pytest_asyncio.fixture
async def http_clients() -> AsyncGenerator[Callable[[_RecorderLike], httpx.AsyncClient], None]:
    """Yield a factory for MockTransport-backed clients, closing each afterwards."""
    built: list[httpx.AsyncClient] = []

    def _build(handler: _RecorderLike) -> httpx.AsyncClient:
        """Build one in-memory client and register it for teardown."""
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        built.append(client)
        return client

    yield _build
    for client in built:
        await client.aclose()


@pytest_asyncio.fixture
async def handshaken() -> Callable[[_RecorderLike, httpx.AsyncClient], Any]:
    """Yield a builder for an already-handshaken HTTP client."""

    async def _build(recorder: _RecorderLike, http: httpx.AsyncClient) -> HttpCreekVaultClient:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        recorder.requests.clear()
        recorder.bodies.clear()
        return client

    return _build


async def _rows(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every pipeline row in the order it was written."""
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


async def _wait_for_background_pipeline() -> None:
    """Wait for the deliberately short-backoff continuation used by a test."""
    await pipeline.wait_for_vault_pipeline_tasks()


async def _seed_owner(session: AsyncSession) -> None:
    """Insert ``_OWNER``'s account row into whichever database ``session`` holds."""
    session.add(
        User(
            id=_OWNER,
            email=f"pipeline-owner-{_OWNER}@example.com",
            password_hash=_OWNER_PASSWORD_HASH,
        )
    )
    await session.commit()


@pytest_asyncio.fixture(autouse=True)
async def _owner_account_exists(db_session: AsyncSession) -> None:
    """Give ``_OWNER`` a real row, because the detached ladder checks for one.

    :func:`services.creek_vault_pipeline._continue_ladder_body` stands down when
    the account it would climb for no longer exists -- that is the guarantee
    ``tests/test_account_egress_barrier_continuation.py`` pins. Every scenario
    here is about a *live* account's ladder, so the row it drives has to be
    there; without it these tests would exercise the stand-down path while
    reading as if they exercised the climb.
    """
    await _seed_owner(db_session)


@pytest_asyncio.fixture
async def concurrent_session_factory(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> async_sessionmaker[AsyncSession]:
    """The shared concurrency factory, with ``_OWNER``'s account already in it.

    Shadows :func:`conftest.concurrent_session_factory` rather than seeding in
    each test: the file-backed concurrency database is a second database, and
    the autouse fixture above only reaches the in-memory one.
    """
    async with concurrent_session_factory() as session:
        await _seed_owner(session)
    return concurrent_session_factory


@pytest_asyncio.fixture(autouse=True)
async def _isolate_background_pipeline_tasks() -> AsyncGenerator[None, None]:
    """Give every test an empty in-process continuation registry.

    The production registry is process-global by design. Pytest reuses that
    process for many independent databases, so a task still unwinding after a
    test must not suppress the next test's same-user continuation or touch its
    successor's schema.
    """
    await pipeline.close_vault_pipeline_tasks()
    try:
        yield
    finally:
        await pipeline.close_vault_pipeline_tasks()


def _test_session_factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Build independent sessions over the current test's in-memory engine."""
    assert session.bind is not None
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


@pytest.mark.asyncio
async def test_a_journal_write_converges_through_a_durable_llm_job(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A slow semantic pass lands its real counts, and a journal save climbs nothing after it."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001, raising=False)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await http.aclose()

    assert recorder.pipeline_bodies == [{"method": "llm"}]
    assert recorder.paths == [
        _CLASSIFICATIONS_PATH,
        f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}",
        f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}",
    ]
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert all(row.resume_claimed_at is None for row in rows)
    assert (rows[0].fragments_seen, rows[0].fragments_touched) == (12, 10)


@pytest.mark.asyncio
async def test_a_durable_job_a_keyword_sort_answered_is_failed_for_want_of_a_model(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A managed vault's ``rules`` answer to an ``llm`` job is never progress (#3817).

    The run lands ``failed`` with the closed reason, on its one admission: it
    is not re-admitted, its counts are not kept, and the operator is told.
    """
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder(classification_method="rules")
    with caplog.at_level(logging.WARNING, logger="services.creek_vault_pipeline"):
        async with httpx.AsyncClient(transport=httpx.MockTransport(recorder)) as http:
            client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
            await client.handshake()
            await drive_vault_pipeline(
                db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
            )
            await _wait_for_background_pipeline()

    assert recorder.classification_submissions == 1
    assert recorder.pipeline_bodies == [{"method": "llm"}]
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.failure_code) for row in rows] == [
        ("classify", VaultPipelineOutcome.FAILED, "inference_unavailable"),
    ]
    assert rows[0].attempt_count == 1
    assert (rows[0].fragments_seen, rows[0].fragments_touched) == (0, 0)
    refused = [
        record
        for record in caplog.records
        if record.getMessage() == "creek vault classification was not answered by a model"
    ]
    assert [(record.levelno, record.__dict__["stage"]) for record in refused] == [
        (logging.WARNING, "classify")
    ]


@pytest.mark.asyncio
async def test_a_classification_job_with_no_model_is_final_and_climbs_nothing(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Creek's ``inference_unavailable`` lands failed on its one admission (Creek-Vault#2152).

    No resubmit gives a vault a model, so the run is not re-admitted; and with
    no labels landed, no linker is sent.
    """
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder(
        job_failure_codes={_DurableJobRecorder.CLASSIFICATION_JOB: "inference_unavailable"}
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(recorder)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        await drive_vault_pipeline(
            db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
        )
        await _wait_for_background_pipeline()

    assert recorder.classification_submissions == 1
    assert recorder.pipeline_bodies == [{"method": "llm"}]
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.failure_code, row.attempt_count) for row in rows] == [
        ("classify", VaultPipelineOutcome.FAILED, "inference_unavailable", 1),
    ]


@pytest.mark.asyncio
async def test_an_embeddings_job_with_no_model_is_final_and_holds_the_cluster_stages_back(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The same code on the linker's durable job: failed once, and eddies and threads wait."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder(
        job_failure_codes={_DurableJobRecorder.EMBEDDING_JOB: "inference_unavailable"}
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(recorder)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
        await client.handshake()
        await drive_vault_pipeline(
            db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
        )
        await _wait_for_background_pipeline()

    assert recorder.pipeline_bodies == [{"method": "llm"}, {"method": "embeddings"}]
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.failure_code, row.attempt_count) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED, None, 1),
        ("embeddings", VaultPipelineOutcome.FAILED, "inference_unavailable", 1),
        ("eddies", VaultPipelineOutcome.DEFERRED, None, 0),
        ("threads", VaultPipelineOutcome.DEFERRED, None, 0),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["rules", "keywords", None, 7])
async def test_a_classification_any_classifier_but_the_model_answered_is_refused(
    method: object,
    http_clients: Callable[[_RecorderLike], httpx.AsyncClient],
    handshaken: Callable[[_RecorderLike, httpx.AsyncClient], Any],
) -> None:
    """Only ``llm`` is admissible: nothing else is projected into a pass (#3817)."""
    body = _example("pipeline", "success")
    body["method"] = method
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    client = await handshaken(recorder, http_clients(recorder))

    with pytest.raises(CreekVaultClassifierRefusedError) as refused:
        await client.classify_corpus()

    assert str(refused.value) == (
        "creek vault answered with a classifier that is not the model: creek.pipeline"
    )
    assert isinstance(refused.value, CreekVaultPayloadError)


@pytest.mark.asyncio
async def test_a_classification_the_model_answered_is_a_pass(
    http_clients: Callable[[_RecorderLike], httpx.AsyncClient],
    handshaken: Callable[[_RecorderLike, httpx.AsyncClient], Any],
) -> None:
    """The model's own answer is read as the pass it is."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    result = await client.classify_corpus()

    assert isinstance(result, VaultClassificationPass)
    assert result.method is VaultClassificationMethod.LLM
    assert [member.value for member in VaultClassificationMethod] == ["llm"]
    assert result.complete is True


@pytest.mark.asyncio
async def test_a_synchronous_keyword_sort_is_failed_for_want_of_a_model(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The same refusal when the vault answers inside the request: failed, coded, logged."""
    body = _example("pipeline", "success")
    body["method"] = "rules"
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    with caplog.at_level(logging.WARNING, logger="services.creek_vault_pipeline"):
        async with httpx.AsyncClient(transport=httpx.MockTransport(recorder)) as http:
            client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
            await client.handshake()
            await drive_vault_pipeline(
                db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
            )
            await _wait_for_background_pipeline()

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.failure_code) for row in rows] == [
        ("classify", VaultPipelineOutcome.FAILED, "inference_unavailable"),
    ]
    assert recorder.pipeline_bodies == [{"method": "llm"}]
    assert "creek vault classification was not answered by a model" in [
        record.getMessage() for record in caplog.records
    ]


@pytest.mark.asyncio
async def test_an_accepted_job_tolerates_a_transient_status_outage(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Foreground polling shares the retry behavior used after the request clock."""

    class _TransientStatusOutage(_DurableJobRecorder):
        def __init__(self) -> None:
            """Fail only the first status read for the classification job."""
            super().__init__()
            self.status_reads = 0

        def _status(self, job_id: str) -> httpx.Response:
            """Expose one transient outage before the ordinary durable result."""
            self.status_reads += 1
            if self.status_reads == 1:
                return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
            return super()._status(job_id)

    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    scheduled: list[object] = []
    monkeypatch.setattr(pipeline, "_schedule_continuation", scheduled.append)
    recorder = _TransientStatusOutage()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await http.aclose()

    rows = await _rows(db_session)
    assert recorder.status_reads == 3
    assert scheduled == []
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert (rows[0].fragments_seen, rows[0].fragments_touched) == (12, 10)


@pytest.mark.asyncio
async def test_a_document_import_prepares_embeddings_and_finishes_the_whole_ladder(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The deep trigger waits on both durable jobs before eddies and threads."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001, raising=False)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    await http.aclose()

    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        "classify",
        "embeddings",
        "eddies",
        "threads",
    ]
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
async def test_failed_admission_retries_without_waiting_for_another_write(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A transient admission failure schedules bounded retry and then continues."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001, raising=False)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001, raising=False)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001, raising=False)
    recorder = _DurableJobRecorder(reject_first_classification=True)
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 2
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]


@pytest.mark.asyncio
async def test_a_terminal_failed_job_is_readmitted_with_bounded_backoff(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A job-level failure retries the logical run instead of falsifying its counts."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder(fail_first_classification_job=True)
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 2
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert rows[0].attempt_count == 2
    assert (rows[0].fragments_seen, rows[0].fragments_touched) == (12, 10)


@pytest.mark.asyncio
async def test_a_suspension_arriving_before_a_retry_ends_the_run_failed(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A retry the vault-send switch refused never left the process (#3075).

    The first admission's job fails, and the operator suspends vault sends
    before the readmission. The readmission is refused locally, and the only
    earlier attempt is provably over (its job definitively failed), so no
    attempt can have landed: the run closes FAILED at once, with no further
    attempt and no further wire request.
    """
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.delenv(VAULT_SEND_SUSPEND_ENV_VAR, raising=False)
    recorder = _DurableJobRecorder(fail_first_classification_job=True)

    def _suspend_on_first_poll(request: httpx.Request) -> httpx.Response:
        if request.url.path.startswith(_JOBS_PREFIX):
            monkeypatch.setenv(VAULT_SEND_SUSPEND_ENV_VAR, "true")
        return recorder(request)

    http = httpx.AsyncClient(transport=httpx.MockTransport(_suspend_on_first_poll))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 1
    assert recorder.paths.count(_CLASSIFICATIONS_PATH) == 1
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.attempt_count) for row in rows] == [
        ("classify", VaultPipelineOutcome.FAILED, 2)
    ]


@pytest.mark.asyncio
async def test_a_resumed_unanswered_run_under_suspension_stays_ambiguous(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A suspension proves only that *its* attempt never left the process (#3075).

    The row's earlier attempt went out and was never answered, so it may have
    landed. The suspended retry sends nothing and ends the run, but must keep
    that uncertainty: AMBIGUOUS, never FAILED, which would understate exposure.
    """
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setenv(VAULT_SEND_SUSPEND_ENV_VAR, "true")
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage="classify",
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            job_id=None,
            attempt_count=1,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
    )
    await db_session.commit()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(_test_session_factory(db_session), _resolve)
    await http.aclose()

    assert _CLASSIFICATIONS_PATH not in recorder.paths
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome, row.attempt_count) for row in rows] == [
        ("classify", VaultPipelineOutcome.AMBIGUOUS, 2)
    ]


@pytest.mark.asyncio
async def test_a_lost_job_handle_is_readmitted_instead_of_polled_forever(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A terminal status refusal consumes one bounded attempt, then converges."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder(lose_first_classification_job=True)
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 2
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert rows[0].attempt_count == 2


@pytest.mark.asyncio
async def test_an_accepted_job_is_not_duplicated_when_its_commit_outlives_the_budget(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An accepted handle is made durable even when its commit crosses the clock.

    The delayed commit is the one that records Creek's accepted job id. Holding
    it past the journal budget reproduces the CI failure deterministically:
    cancelling that commit loses the handle and makes recovery submit a second
    classification job instead of polling the first one.
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as session:
        real_commit = session.commit
        commit_count = 0

        async def _delay_the_accepted_job_commit() -> None:
            nonlocal commit_count
            commit_count += 1
            if commit_count == 3:
                await asyncio.sleep(0.02)
            await real_commit()

        monkeypatch.setattr(session, "commit", _delay_the_accepted_job_commit)
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
        )

    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 1
    async with concurrent_session_factory() as session:
        rows = await _rows(session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]


class _NeverTerminalRecorder(_DurableJobRecorder):
    """A durable-job vault whose every admitted job stays running forever."""

    def _status(self, job_id: str) -> httpx.Response:
        """Keep every admitted job running forever."""
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "job_id": job_id,
                "state": "running",
                "result": None,
            },
        )


@pytest.mark.asyncio
async def test_a_job_that_never_finishes_releases_its_continuation_as_ambiguous(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A perpetually-running job cannot wedge the per-user stage slot forever.

    The continuation deliberately overlaps its caller, so this test uses the
    repository's file-backed concurrency database.  A second connection to an
    in-memory SQLite URL has a different, empty database; under a loaded xdist
    worker that made this assertion test the fixture rather than the pipeline.
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_RECONCILIATION_BUDGET_SECONDS", 0.01)
    recorder = _NeverTerminalRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as session:
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
        )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 1
    async with concurrent_session_factory() as session:
        rows = await _rows(session)
    assert len(rows) == 1
    assert rows[0].outcome == VaultPipelineOutcome.AMBIGUOUS
    assert rows[0].attempt_count == 1
    assert rows[0].job_id == recorder.CLASSIFICATION_JOB


#: The polling ceiling the test below sets, and a liveness read held well past
#: it, so the ceiling is certain to expire while that read is in flight.
_SHORT_POLLING_CEILING_SECONDS = 0.01
_LIVENESS_READ_OUTLASTING_THE_CEILING_SECONDS = 0.05


@pytest.mark.asyncio
async def test_the_polling_ceiling_never_cancels_the_detached_gates_liveness_read(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The clock that abandons a job never lands inside a database round trip (#3216).

    The detached ladder orders every status poll behind a liveness read on a
    gate session of its own, and that read sits inside the reconciliation
    ceiling. A cancellation landing between SQLAlchemy's aiosqlite ``execute``
    and its ``fetchall`` leaves the read's statement stepped and unfinalized on
    a pooled connection -- a SHARED lock that the pool's reset-on-return
    rollback does not release -- so the ladder's own ``AMBIGUOUS`` commit then
    waited out the whole busy timeout and failed ``database is locked``. Holding
    the read past the ceiling makes that landing certain instead of a race.
    """
    real_liveness_read = pipeline.account_is_live
    cancelled_reads: list[int] = []

    async def _liveness_read_outlasting_the_ceiling(session: AsyncSession, user_id: int) -> bool:
        try:
            await asyncio.sleep(_LIVENESS_READ_OUTLASTING_THE_CEILING_SECONDS)
        except asyncio.CancelledError:
            cancelled_reads.append(user_id)
            raise
        return await real_liveness_read(session, user_id)

    monkeypatch.setattr(pipeline, "account_is_live", _liveness_read_outlasting_the_ceiling)
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(
        pipeline, "_JOB_RECONCILIATION_BUDGET_SECONDS", _SHORT_POLLING_CEILING_SECONDS
    )
    recorder = _NeverTerminalRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()

    async with concurrent_session_factory() as session:
        await drive_vault_pipeline(
            session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
        )
    await _wait_for_background_pipeline()
    await http.aclose()

    assert cancelled_reads == []
    async with concurrent_session_factory() as session:
        rows = await _rows(session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.AMBIGUOUS),
    ]


@pytest.mark.asyncio
async def test_a_settling_read_outlives_every_cancellation_before_reraising() -> None:
    """Repeated cancellations wait for the read to end, then the first is re-raised."""
    release = asyncio.Event()
    finished = asyncio.Event()

    async def _read() -> bool:
        await release.wait()
        finished.set()
        return True

    waiter = asyncio.create_task(settle_despite_cancellation(_read()))
    await asyncio.sleep(0)
    waiter.cancel()
    await asyncio.sleep(0)
    waiter.cancel()
    await asyncio.sleep(0)
    assert not waiter.done()
    assert not finished.is_set()

    release.set()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert finished.is_set()


@pytest.mark.asyncio
async def test_a_journal_clock_expires_without_abandoning_the_accepted_job(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The save returns on its clock while the same durable job finishes later.

    Hold the terminal status until after the immediate read. This proves the
    attempted row is observable while work continues without racing a 10ms
    sleep against CI scheduling.
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.01)
    recorder = _DurableJobRecorder()
    terminal_release = asyncio.Event()

    async def _hold_terminal_status(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if (
            request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
            and response.json().get("state") == "succeeded"
        ):
            await terminal_release.wait()
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_terminal_status))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as session:
        await asyncio.wait_for(
            drive_vault_pipeline(
                session,
                client,
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE,
            ),
            timeout=1.0,
        )
    async with concurrent_session_factory() as session:
        immediate = await _rows(session)
    # The terminal response is still held above. Reaching this assertion proves
    # the foreground clock released the save without relying on runner speed.
    assert not terminal_release.is_set()
    assert [(row.stage, row.outcome) for row in immediate] == [
        ("classify", VaultPipelineOutcome.ATTEMPTED)
    ]

    terminal_release.set()
    await _wait_for_background_pipeline()
    await http.aclose()

    async with concurrent_session_factory() as session:
        landed = await _rows(session)
    assert [(row.stage, row.outcome) for row in landed] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]


@pytest.mark.asyncio
async def test_a_submit_the_vault_accepted_is_not_abandoned_when_the_budget_expires_during_it(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The stage clock never cancels a submit Creek may already have accepted (#2933).

    Creek creates the job and only then answers, so a clock that cancels the
    submit in between discards a handle that already exists. The continuation
    then finds no ``job_id`` and pays for a second LLM classification of the
    same content. The fake vault below accepts the job, then holds its ``202``
    for several whole budgets, which puts the budget's expiry inside the
    submit on every run. That ordering is deterministic: the budget timer is
    armed before the request is sent and the hold starts only once it arrives.
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", _SUBMIT_BUDGET_SECONDS)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    accepted = asyncio.Event()
    terminal_release = asyncio.Event()

    async def _accept_then_answer_late(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if request.url.path == _CLASSIFICATIONS_PATH:
            accepted.set()
            await asyncio.sleep(_SUBMIT_HELD_PAST_BUDGET_SECONDS)
        elif (
            request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
            and response.json().get("state") == "succeeded"
        ):
            await terminal_release.wait()
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_accept_then_answer_late))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as session:
        # Bounded because the terminal status is held: a foreground that waited
        # for the job instead of honouring its clock would never return.
        await asyncio.wait_for(
            drive_vault_pipeline(
                session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
            ),
            timeout=_CONCURRENT_RACE_SETTLE_SECONDS,
        )
    assert accepted.is_set()
    async with concurrent_session_factory() as session:
        immediate = await _rows(session)
    # The terminal status is still held, so this is the foreground's own record:
    # the accepted handle is durable and the clock still returned the save.
    assert [(row.stage, row.outcome, row.job_id) for row in immediate] == [
        ("classify", VaultPipelineOutcome.ATTEMPTED, recorder.CLASSIFICATION_JOB)
    ]

    terminal_release.set()
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 1
    polled = {
        request.url.path.removeprefix(_JOBS_PREFIX)
        for request in recorder.requests
        if request.url.path.startswith(_JOBS_PREFIX)
    }
    assert polled == {recorder.CLASSIFICATION_JOB}
    async with concurrent_session_factory() as session:
        landed = await _rows(session)
    assert [(row.stage, row.outcome) for row in landed] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert landed[0].attempt_count == 1


class _SteppableClock:
    """A ``time.monotonic`` the test can move forward, standing in for load.

    Only the pipeline module's own ``time`` name is rebound to it, so the
    stage deadlines it computes can be made to lapse at a chosen instant
    instead of whenever a loaded machine happens to get there.
    """

    def __init__(self) -> None:
        """Start level with the real monotonic clock."""
        self._offset = 0.0

    def monotonic(self) -> float:
        """Return the real monotonic time plus every step taken so far."""
        return time.monotonic() + self._offset

    def advance_past(self, seconds: float) -> None:
        """Move the clock beyond any deadline set up to ``seconds`` ago."""
        self._offset += seconds + _CLOCK_STEP_MARGIN_SECONDS


@pytest.mark.asyncio
async def test_an_accepted_embedding_job_is_not_abandoned_when_the_budget_expires_during_it(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Embedding preparation is the other job-admitting submit, and keeps its handle too.

    Every step is sequenced by the fake vault rather than by a wall-clock
    ratio, so load cannot reorder it (#2943):

    - accepting the classification steps the pipeline's monotonic clock past
      the whole run budget, so the foreground always hands off at its first
      rung and the embeddings submit is always made by the continuation;
    - the classification's terminal status, which the continuation reads just
      before it submits embeddings, narrows the background stage clock for
      that next rung only;
    - accepting the embeddings job then holds its answer for several of those
      clocks on the event loop. The stage timer is armed before the submit is
      sent, so the clock always expires inside the submit.

    Cancelling the submit there would lose the job and make reconciliation
    admit a second one. The classification's terminal status is held until the
    foreground has returned, so its record can be read before the continuation
    moves it.
    """
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    clock = _SteppableClock()
    monkeypatch.setattr(pipeline, "time", SimpleNamespace(monotonic=clock.monotonic))
    embeddings_index = pipeline.LADDER.index(VaultPipelineStage.EMBEDDINGS)
    assert pipeline.LADDER[embeddings_index - 1] is VaultPipelineStage.CLASSIFY
    recorder = _DurableJobRecorder()
    events: list[str] = []
    embedding_accepted = asyncio.Event()
    classification_release = asyncio.Event()

    def _is_link(request: httpx.Request, stage: VaultLinkStage) -> bool:
        return request.url.path == _LINKS_PATH and json.loads(request.content) == {
            "method": stage.value
        }

    async def _sequence_the_ladder(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if request.url.path == _CLASSIFICATIONS_PATH:
            events.append("classification accepted")
            clock.advance_past(PRODUCTION_DEEP_RUN_BUDGET_SECONDS)
        elif (
            request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
            and response.json().get("state") == "succeeded"
        ):
            await classification_release.wait()
            monkeypatch.setattr(
                pipeline, "_BACKGROUND_STAGE_BUDGET_SECONDS", _EMBEDDINGS_STAGE_CLOCK_SECONDS
            )
        elif _is_link(request, VaultLinkStage.EMBEDDINGS):
            events.append("embeddings accepted")
            embedding_accepted.set()
            await asyncio.sleep(_EMBEDDINGS_STAGE_CLOCK_SECONDS * _EMBEDDINGS_HELD_CLOCKS)
            monkeypatch.setattr(
                pipeline,
                "_BACKGROUND_STAGE_BUDGET_SECONDS",
                PRODUCTION_BACKGROUND_STAGE_BUDGET_SECONDS,
            )
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_sequence_the_ladder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as session:
        # Bounded because the classification's terminal status is held: a
        # foreground that did not hand off would wait for it forever.
        await asyncio.wait_for(
            drive_vault_pipeline(
                session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
            ),
            timeout=_CONCURRENT_RACE_SETTLE_SECONDS,
        )
    async with concurrent_session_factory() as session:
        immediate = await _rows(session)
    assert [(row.stage, row.outcome, row.job_id) for row in immediate] == [
        ("classify", VaultPipelineOutcome.ATTEMPTED, recorder.CLASSIFICATION_JOB)
    ]

    classification_release.set()
    await _wait_for_background_pipeline()
    await http.aclose()

    assert embedding_accepted.is_set()
    assert events == ["classification accepted", "embeddings accepted"]
    assert recorder.bodies.count({"method": VaultLinkStage.EMBEDDINGS.value}) == 1
    async with concurrent_session_factory() as session:
        landed = await _rows(session)
    embeddings = [row for row in landed if row.stage == VaultPipelineStage.EMBEDDINGS.value]
    assert [(row.outcome, row.attempt_count, row.job_id) for row in embeddings] == [
        (VaultPipelineOutcome.COMPLETED, 1, recorder.EMBEDDING_JOB)
    ]


@pytest.mark.asyncio
async def test_an_accepted_job_resumes_after_the_adepthood_process_restarts(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Startup polls the persisted handle and finishes the trigger's successors."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage="classify",
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            job_id=recorder.CLASSIFICATION_JOB,
            attempt_count=1,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
    )
    await db_session.commit()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(_test_session_factory(db_session), _resolve)
    await http.aclose()

    assert _CLASSIFICATIONS_PATH not in recorder.paths
    assert _LINKS_PATH not in recorder.paths
    assert recorder.paths[-1] == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.COMPLETED),
    ]
    assert all(row.resume_claim_id is None and row.resume_claimed_at is None for row in rows)


def _record_steps(
    monkeypatch: pytest.MonkeyPatch, hold: asyncio.Event | None = None
) -> tuple[list[int], asyncio.Event]:
    """Stand in for a tick's step, so which rows a tick claimed is all a scenario observes."""
    stepped: list[int] = []
    first_stepped = asyncio.Event()

    async def _step(
        _factory: async_sessionmaker[AsyncSession],
        _resolve: object,
        run: VaultPipelineRun,
        _now: datetime,
    ) -> None:
        assert run.id is not None
        stepped.append(run.id)
        first_stepped.set()
        if hold is not None:
            await hold.wait()

    monkeypatch.setattr(vault_pass_tick, "_advance_within_budget", _step)
    return stepped, first_stepped


@pytest.mark.asyncio
async def test_two_workers_ticking_at_once_claim_a_persisted_run_only_once(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two worker processes must not both advance and retry-admit one run."""
    now = datetime.now(UTC)
    async with concurrent_session_factory() as session:
        session.add(
            VaultPipelineRun(
                user_id=_OWNER,
                stage=VaultPipelineStage.CLASSIFY.value,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
                outcome=VaultPipelineOutcome.ATTEMPTED.value,
                job_id=str(_DurableJobRecorder.CLASSIFICATION_JOB),
                fragments_seen=0,
                fragments_touched=0,
                fragments_lost=0,
                next_check_at=now,
            )
        )
        await session.commit()
    release_first = asyncio.Event()
    stepped, first_stepped = _record_steps(monkeypatch, hold=release_first)

    first = asyncio.create_task(
        vault_pass_tick.tick_vault_passes(concurrent_session_factory, AsyncMock(), now=now)
    )
    await asyncio.wait_for(first_stepped.wait(), _CONCURRENT_RACE_SETTLE_SECONDS)
    await vault_pass_tick.tick_vault_passes(concurrent_session_factory, AsyncMock(), now=now)
    release_first.set()
    await first

    assert len(stepped) == 1


@pytest.mark.asyncio
async def test_a_lost_claim_race_continues_to_the_next_due_row(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Losing the oldest row to a peer is not the same as an empty queue."""
    now = datetime.now(UTC)
    async with concurrent_session_factory() as session:
        for stage in (VaultPipelineStage.CLASSIFY, VaultPipelineStage.EMBEDDINGS):
            session.add(
                VaultPipelineRun(
                    user_id=_OWNER,
                    stage=stage.value,
                    trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
                    outcome=VaultPipelineOutcome.ATTEMPTED.value,
                    job_id=str(_DurableJobRecorder.CLASSIFICATION_JOB),
                    fragments_seen=0,
                    fragments_touched=0,
                    fragments_lost=0,
                    next_check_at=now,
                )
            )
        await session.commit()

    original_claim_one = pipeline_lease.claim_one_due_run
    lose_oldest_once = True

    async def _lose_once(
        session: AsyncSession, window: pipeline_lease.DueWindow, hold_until: datetime
    ) -> VaultPipelineRun | None:
        nonlocal lose_oldest_once
        if lose_oldest_once:
            lose_oldest_once = False
            return None
        return await original_claim_one(session, window, hold_until)

    monkeypatch.setattr(pipeline_lease, "claim_one_due_run", _lose_once)
    stepped, _first = _record_steps(monkeypatch)

    await vault_pass_tick.tick_vault_passes(
        concurrent_session_factory, AsyncMock(), now=now, concurrency=1
    )

    assert len(stepped) == 2
    assert len(set(stepped)) == 2


@pytest.mark.asyncio
async def test_a_stale_claim_is_handed_back_to_the_tick(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A process crash delays recovery only until the bounded claim lease expires."""
    stale = datetime(2000, 1, 1, tzinfo=UTC)
    async with concurrent_session_factory() as session:
        session.add(
            VaultPipelineRun(
                user_id=_OWNER,
                stage=VaultPipelineStage.CLASSIFY.value,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
                outcome=VaultPipelineOutcome.ATTEMPTED.value,
                job_id=str(_DurableJobRecorder.CLASSIFICATION_JOB),
                resume_claim_id="abandoned-process-claim",
                resume_claimed_at=stale,
                fragments_seen=0,
                fragments_touched=0,
                fragments_lost=0,
            )
        )
        await session.commit()
    stepped, _first = _record_steps(monkeypatch)
    now = datetime.now(UTC)

    await pipeline.resume_vault_pipeline_runs(concurrent_session_factory, now=now)
    await vault_pass_tick.tick_vault_passes(concurrent_session_factory, AsyncMock(), now=now)

    assert len(stepped) == 1


@pytest.mark.asyncio
async def test_concurrent_triggers_submit_only_one_pass_per_user_and_stage(
    db_session: AsyncSession,
) -> None:
    """The committed active row closes the race before a second socket opens."""
    started = asyncio.Event()
    release = asyncio.Event()
    inner = _Recorder()

    async def _blocking(request: httpx.Request) -> httpx.Response:
        if request.url.path == _CLASSIFICATIONS_PATH:
            started.set()
            await release.wait()
        return inner(request)

    http = httpx.AsyncClient(transport=httpx.MockTransport(_blocking))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    inner.requests.clear()
    inner.bodies.clear()
    factory = _test_session_factory(db_session)

    async with factory() as first_session, factory() as second_session:
        first = asyncio.create_task(
            drive_vault_pipeline(
                first_session,
                client,
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE,
            )
        )
        await started.wait()
        await drive_vault_pipeline(
            second_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
        release.set()
        await first
    await http.aclose()

    assert inner.paths.count(_CLASSIFICATIONS_PATH) == 1


@pytest.mark.asyncio
async def test_two_stale_schedulers_race_real_inserts_then_follow_up_serially(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The partial index rejects overlap without losing the later scheduler."""
    schedulers_arrived = 0
    both_schedulers_are_stale = asyncio.Event()
    creek_started = asyncio.Event()
    release_creek = asyncio.Event()
    recorder = _Recorder()

    async def _same_stale_due_answer(
        _session: AsyncSession,
        _user_id: int,
        _trigger: VaultPipelineTrigger,
    ) -> PipelinePlan:
        nonlocal schedulers_arrived
        schedulers_arrived += 1
        if schedulers_arrived == 2:
            both_schedulers_are_stale.set()
        await both_schedulers_are_stale.wait()
        return PipelinePlan(stages=(VaultPipelineStage.CLASSIFY,))

    async def _hold_the_winner(request: httpx.Request) -> httpx.Response:
        if request.url.path == _CLASSIFICATIONS_PATH:
            creek_started.set()
            await release_creek.wait()
        return recorder(request)

    monkeypatch.setattr(pipeline, "_pipeline_stages", _same_stale_due_answer)
    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_the_winner))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with (
        concurrent_session_factory() as first_session,
        concurrent_session_factory() as second_session,
    ):
        contenders = (
            asyncio.create_task(
                drive_vault_pipeline(
                    first_session,
                    client,
                    user_id=_OWNER,
                    trigger=VaultPipelineTrigger.JOURNAL_WRITE,
                )
            ),
            asyncio.create_task(
                drive_vault_pipeline(
                    second_session,
                    client,
                    user_id=_OWNER,
                    trigger=VaultPipelineTrigger.JOURNAL_WRITE,
                )
            ),
        )
        try:
            await asyncio.wait_for(creek_started.wait(), _CONCURRENT_RACE_SETTLE_SECONDS)
            losers, _pending = await asyncio.wait(
                contenders,
                timeout=_CONCURRENT_RACE_SETTLE_SECONDS,
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            release_creek.set()
            await asyncio.gather(*contenders)
    await _wait_for_background_pipeline()
    await http.aclose()

    assert len(losers) == 1
    assert recorder.paths.count(_CLASSIFICATIONS_PATH) == 2
    async with concurrent_session_factory() as reading:
        rows = await _rows(reading)
    assert [row.stage for row in rows].count(VaultPipelineStage.CLASSIFY) == 2


@pytest.mark.asyncio
async def test_the_partial_unique_index_rejects_a_stale_duplicate_and_rolls_back(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The database backstop catches a race and leaves the session reusable.

    Force the scheduling read to return the stale answer a real race loser saw
    before its peer committed. The second attempt must reach the actual partial
    unique index, be swallowed by the best-effort boundary, and roll back; the
    query below then proves the same session is healthy and only the winner's
    durable row survived.
    """
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage=VaultPipelineStage.CLASSIFY.value,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
    )
    await db_session.commit()

    async def _stale_due_answer(
        _session: AsyncSession,
        _user_id: int,
        _trigger: VaultPipelineTrigger,
    ) -> PipelinePlan:
        return PipelinePlan(stages=(VaultPipelineStage.CLASSIFY,))

    monkeypatch.setattr(pipeline, "_pipeline_stages", _stale_due_answer)
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session,
        client,
        user_id=_OWNER,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE,
    )

    assert recorder.requests == []
    rows = await _rows(db_session)
    assert len(rows) == 1
    assert rows[0].outcome == VaultPipelineOutcome.ATTEMPTED


@pytest.mark.asyncio
async def test_an_import_joins_a_journal_classification_without_losing_its_deep_stages(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deeper joined trigger follows the missed snapshot before deep stages."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    status_started = asyncio.Event()
    release_status = asyncio.Event()
    recorder = _DurableJobRecorder()

    async def _hold_first_status(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if (
            request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
            and response.json().get("state") == "running"
        ):
            status_started.set()
            await release_status.wait()
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_first_status))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()
    factory = _test_session_factory(db_session)

    async with factory() as journal_session, factory() as import_session:
        journal = asyncio.create_task(
            drive_vault_pipeline(
                journal_session,
                client,
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE,
            )
        )
        await status_started.wait()
        await drive_vault_pipeline(
            import_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
        )
        release_status.set()
        await journal
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 2
    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        "classify",
        "classify",
        "embeddings",
        "eddies",
        "threads",
    ]
    assert rows[0].trigger == VaultPipelineTrigger.JOURNAL_WRITE.value
    assert rows[0].follow_up_trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert {row.trigger for row in rows[1:]} == {VaultPipelineTrigger.DOCUMENT_IMPORT.value}
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
async def test_a_journal_write_joining_an_import_preserves_the_import_ladder(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A weaker joined trigger cannot replace the active import's deep scope."""
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    status_started = asyncio.Event()
    release_status = asyncio.Event()
    recorder = _DurableJobRecorder()

    async def _hold_first_status(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if (
            request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}"
            and response.json().get("state") == "running"
        ):
            status_started.set()
            await release_status.wait()
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_first_status))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()
    factory = _test_session_factory(db_session)

    async with factory() as import_session, factory() as journal_session:
        imported = asyncio.create_task(
            drive_vault_pipeline(
                import_session,
                client,
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
            )
        )
        await status_started.wait()
        await drive_vault_pipeline(
            journal_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
        release_status.set()
        await imported
    await _wait_for_background_pipeline()
    await http.aclose()

    assert recorder.classification_submissions == 2
    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        "classify",
        "classify",
        "embeddings",
        "eddies",
        "threads",
    ]
    assert rows[0].trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert rows[0].follow_up_trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert {row.trigger for row in rows} == {VaultPipelineTrigger.DOCUMENT_IMPORT.value}
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
async def test_a_write_after_the_active_snapshot_gets_one_serial_follow_up(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A joined write is classified after the pass whose snapshot missed it."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    first_snapshot_taken = asyncio.Event()
    release_first_snapshot = asyncio.Event()
    recorder = _Recorder()
    classification_submissions = 0
    active_classifications = 0
    maximum_active_classifications = 0

    async def _hold_the_first_snapshot(request: httpx.Request) -> httpx.Response:
        nonlocal classification_submissions
        nonlocal active_classifications
        nonlocal maximum_active_classifications
        if request.url.path != _CLASSIFICATIONS_PATH:
            return recorder(request)
        classification_submissions += 1
        active_classifications += 1
        maximum_active_classifications = max(
            maximum_active_classifications,
            active_classifications,
        )
        try:
            if classification_submissions == 1:
                first_snapshot_taken.set()
                await release_first_snapshot.wait()
            return recorder(request)
        finally:
            active_classifications -= 1

    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_the_first_snapshot))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()
    factory = _test_session_factory(db_session)

    async with factory() as first_session, factory() as joined_session:
        first = asyncio.create_task(
            drive_vault_pipeline(
                first_session,
                client,
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE,
            )
        )
        await first_snapshot_taken.wait()
        await drive_vault_pipeline(
            joined_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
        await drive_vault_pipeline(
            joined_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
        release_first_snapshot.set()
        await first
    await _wait_for_background_pipeline()
    await http.aclose()

    assert classification_submissions == 2
    assert maximum_active_classifications == 1
    rows = await _rows(db_session)
    assert [row.stage for row in rows].count(VaultPipelineStage.CLASSIFY) == 2
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
async def test_a_joined_write_follow_up_survives_process_restart(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Startup completes the old job, its promised pass, then the deeper ladder."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage=VaultPipelineStage.CLASSIFY.value,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            follow_up_trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
            outcome=VaultPipelineOutcome.ATTEMPTED.value,
            job_id=recorder.CLASSIFICATION_JOB,
            fragments_seen=0,
            fragments_touched=0,
            fragments_lost=0,
        )
    )
    await db_session.commit()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(_test_session_factory(db_session), _resolve)
    await http.aclose()

    assert recorder.classification_submissions == 1
    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.EMBEDDINGS,
        VaultPipelineStage.EDDIES,
        VaultPipelineStage.THREADS,
    ]
    assert rows[0].trigger == VaultPipelineTrigger.JOURNAL_WRITE.value
    assert rows[0].follow_up_trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert {row.trigger for row in rows[1:]} == {VaultPipelineTrigger.DOCUMENT_IMPORT.value}
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}
    assert all(row.resume_claim_id is None for row in rows)


@pytest.mark.asyncio
async def test_a_weaker_joined_follow_up_preserves_import_scope_after_restart(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Recovery derives the ladder from the strongest scope in the chain."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    db_session.add_all(
        [
            VaultPipelineRun(
                user_id=_OWNER,
                stage=VaultPipelineStage.CLASSIFY.value,
                trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
                outcome=VaultPipelineOutcome.ATTEMPTED.value,
                job_id=recorder.CLASSIFICATION_JOB,
                fragments_seen=0,
                fragments_touched=0,
                fragments_lost=0,
            ),
            VaultPipelineFollowUp(
                user_id=_OWNER,
                trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
            ),
        ]
    )
    await db_session.commit()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(_test_session_factory(db_session), _resolve)
    await http.aclose()

    assert recorder.classification_submissions == 1
    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.EMBEDDINGS,
        VaultPipelineStage.EDDIES,
        VaultPipelineStage.THREADS,
    ]
    assert rows[0].trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert rows[0].follow_up_trigger is None
    assert {row.trigger for row in rows} == {VaultPipelineTrigger.DOCUMENT_IMPORT.value}
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
async def test_an_orphaned_follow_up_intent_is_materialized_after_restart(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A crash between intent persistence and run joining loses no write."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _Recorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    db_session.add(
        VaultPipelineFollowUp(
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
        )
    )
    await db_session.commit()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(_test_session_factory(db_session), _resolve)
    await http.aclose()

    rows = await _rows(db_session)
    assert [(row.stage, row.trigger) for row in rows] == [
        (VaultPipelineStage.CLASSIFY, VaultPipelineTrigger.DOCUMENT_IMPORT),
        (VaultPipelineStage.EMBEDDINGS, VaultPipelineTrigger.DOCUMENT_IMPORT),
        (VaultPipelineStage.EDDIES, VaultPipelineTrigger.DOCUMENT_IMPORT),
        (VaultPipelineStage.THREADS, VaultPipelineTrigger.DOCUMENT_IMPORT),
    ]
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}
    pending = await db_session.scalar(
        select(VaultPipelineFollowUp).where(col(VaultPipelineFollowUp.user_id) == _OWNER)
    )
    assert pending is None


@pytest.mark.asyncio
async def test_a_joined_follow_up_survives_lost_status_and_background_cancellation(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The persisted promise survives both request and continuation lifetimes."""
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _DurableJobRecorder()
    background_status_waiting = asyncio.Event()
    release_status = asyncio.Event()

    async def _lose_status_answers(request: httpx.Request) -> httpx.Response:
        response = recorder(request)
        if request.url.path == f"{_JOBS_PREFIX}{recorder.CLASSIFICATION_JOB}":
            current = asyncio.current_task()
            if current is not None and current in BACKGROUND_TASKS.values():
                background_status_waiting.set()
            await release_status.wait()
        return response

    http = httpx.AsyncClient(transport=httpx.MockTransport(_lose_status_answers))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async with concurrent_session_factory() as first_session:
        await drive_vault_pipeline(
            first_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
    await asyncio.wait_for(
        background_status_waiting.wait(),
        _CONCURRENT_RACE_SETTLE_SECONDS,
    )
    async with concurrent_session_factory() as joined_session:
        await drive_vault_pipeline(
            joined_session,
            client,
            user_id=_OWNER,
            trigger=VaultPipelineTrigger.JOURNAL_WRITE,
        )
    await pipeline.close_vault_pipeline_tasks()

    async with concurrent_session_factory() as checking:
        interrupted = await _rows(checking)
    assert len(interrupted) == 1
    assert interrupted[0].outcome == VaultPipelineOutcome.ATTEMPTED.value
    assert interrupted[0].follow_up_trigger == VaultPipelineTrigger.JOURNAL_WRITE.value

    release_status.set()

    async def _resolve(_session: AsyncSession, user_id: int) -> HttpCreekVaultClient:
        assert user_id == _OWNER
        return client

    await recover_on_ticks(concurrent_session_factory, _resolve)
    await http.aclose()

    assert recorder.classification_submissions == 2
    async with concurrent_session_factory() as checking:
        landed = await _rows(checking)
    assert [(row.stage, row.outcome) for row in landed] == [
        (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),
    ]


@pytest.mark.asyncio
async def test_a_write_joins_a_queued_follow_up_before_it_opens_a_socket(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pre-admission writes coalesce into the queued pass rather than chaining."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    recorder = _Recorder()
    http = httpx.AsyncClient(transport=httpx.MockTransport(recorder))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()
    queued = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.QUEUED.value,
        attempt_count=0,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )
    db_session.add(queued)
    await db_session.commit()

    await drive_vault_pipeline(
        db_session,
        client,
        user_id=_OWNER,
        trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
    )
    await http.aclose()

    rows = await _rows(db_session)
    assert recorder.requests == []
    assert len(rows) == 1
    assert rows[0].outcome == VaultPipelineOutcome.QUEUED.value
    assert rows[0].trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert rows[0].follow_up_trigger is None


@pytest.mark.asyncio
async def test_only_one_recovery_worker_admits_the_same_queued_follow_up(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A duplicate recovery owner loses an atomic queue transition before I/O."""
    queued = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.QUEUED.value,
        attempt_count=0,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )
    async with concurrent_session_factory() as session:
        session.add(queued)
        await session.commit()
        assert queued.id is not None
        run_id = queued.id

    both_loaded = asyncio.Event()
    loaded = 0
    original_start = start_queued_run

    async def _start_after_both_loaded(
        session: AsyncSession,
        client: HttpCreekVaultClient,
        run: VaultPipelineRun,
        stage: VaultPipelineStage,
    ) -> RunResult | None:
        nonlocal loaded
        loaded += 1
        if loaded == 2:
            both_loaded.set()
        await both_loaded.wait()
        return await original_start(session, client, run, stage)

    monkeypatch.setattr(pipeline, "_start_queued_run", _start_after_both_loaded)
    classification_started = asyncio.Event()
    release_classification = asyncio.Event()
    submissions = 0
    recorder = _Recorder()

    async def _hold_classification(request: httpx.Request) -> httpx.Response:
        nonlocal submissions
        if request.url.path == _CLASSIFICATIONS_PATH:
            submissions += 1
            classification_started.set()
            await release_classification.wait()
        return recorder(request)

    http = httpx.AsyncClient(transport=httpx.MockTransport(_hold_classification))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    recorder.requests.clear()
    recorder.bodies.clear()

    async def _recover() -> VaultPipelineOutcome | None:
        async with concurrent_session_factory() as session:
            return await reconcile_run(
                session,
                client,
                run_id,
                VaultPipelineStage.CLASSIFY,
            )

    contenders = (asyncio.create_task(_recover()), asyncio.create_task(_recover()))
    try:
        await asyncio.wait_for(classification_started.wait(), _CONCURRENT_RACE_SETTLE_SECONDS)
        done, _pending = await asyncio.wait(
            contenders,
            timeout=_CONCURRENT_RACE_SETTLE_SECONDS,
            return_when=asyncio.FIRST_COMPLETED,
        )
        assert len(done) == 1
        assert submissions == 1
    finally:
        release_classification.set()
        outcomes = await asyncio.gather(*contenders, return_exceptions=True)
        await http.aclose()

    assert outcomes.count(None) == 1
    assert outcomes.count(VaultPipelineOutcome.COMPLETED) == 1


@pytest.mark.asyncio
async def test_a_duplicate_terminalizer_cannot_replay_a_consumed_follow_up(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A stale completion cannot enqueue the same joined generation twice."""
    original = VaultPipelineRun(
        user_id=_OWNER,
        stage=VaultPipelineStage.CLASSIFY.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        follow_up_trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=VaultPipelineOutcome.ATTEMPTED.value,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )
    async with concurrent_session_factory() as seed:
        seed.add(original)
        await seed.commit()
        assert original.id is not None
        run_id = original.id

    async with concurrent_session_factory() as first, concurrent_session_factory() as stale:
        first_copy = await first.get(VaultPipelineRun, run_id)
        stale_copy = await stale.get(VaultPipelineRun, run_id)
        assert first_copy is not None
        assert stale_copy is not None
        await commit_finished_run(
            first,
            first_copy,
            VaultPipelineOutcome.COMPLETED,
            StageCounts(seen=1, touched=1),
        )

        async with concurrent_session_factory() as successor_session:
            result = await successor_session.execute(
                select(VaultPipelineRun).where(
                    col(VaultPipelineRun.outcome) == VaultPipelineOutcome.QUEUED.value
                )
            )
            successor = result.scalars().one()
            successor.outcome = VaultPipelineOutcome.COMPLETED.value
            successor.attempt_count = 1
            successor_session.add(successor)
            await successor_session.commit()

        await commit_finished_run(
            stale,
            stale_copy,
            VaultPipelineOutcome.COMPLETED,
            StageCounts(seen=1, touched=1),
        )

    async with concurrent_session_factory() as checking:
        rows = await _rows(checking)
    assert len(rows) == 2
    assert all(row.outcome == VaultPipelineOutcome.COMPLETED for row in rows)


@pytest.mark.asyncio
async def test_an_import_runs_the_published_classify_then_link_ladder_on_its_own_budget(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """The deep trigger classifies, prepares embeddings, then links in order."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session,
        client,
        user_id=_OWNER,
        trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
    )

    assert recorder.paths == [
        _CLASSIFICATIONS_PATH,
        _LINKS_PATH,
        _LINKS_PATH,
        _LINKS_PATH,
    ]
    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "threads"},
    ]

    classification_schema = _schema("ClassificationRequest")
    link_schema = _schema("LinkRequest")
    classification_schema.validate(recorder.pipeline_bodies[0])
    for body in recorder.pipeline_bodies[1:]:
        link_schema.validate(body)

    for request in recorder.requests:
        assert request.headers["X-Creek-Contract-Version"] == CONTRACT_MINOR
        assert request.headers["X-Creek-Tier-Ceiling"] == "personal"

    budgets = [request.extensions["timeout"]["read"] for request in recorder.requests]
    assert budgets[2] > _ORDINARY_READ_BUDGET_SECONDS
    assert budgets[3] > _ORDINARY_READ_BUDGET_SECONDS

    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.EMBEDDINGS,
        VaultPipelineStage.EDDIES,
        VaultPipelineStage.THREADS,
    ]
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}
    assert rows[0].fragments_seen == 12
    assert rows[0].fragments_touched == 10
    assert rows[0].fragments_lost == 0


@pytest.mark.asyncio
async def test_a_journal_save_never_reaches_an_embedding_stage(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """The write path runs the cheap half only, and never under an embedding budget.

    Its classification waits on the vault's content lock, so it reads to the
    standing whole-request deadline rather than racing Creek's 10 s lock wait
    (#3860) -- and no further: no request on this path gets the cold-embedding
    budget.
    """
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    assert recorder.pipeline_bodies == [{"method": "llm"}]
    (classification,) = [r for r in recorder.requests if r.url.path == _CLASSIFICATIONS_PATH]
    assert classification.extensions["timeout"]["read"] == PRODUCTION_ADAPTER_DEADLINE_SECONDS
    for request in recorder.requests:
        assert request.extensions["timeout"]["read"] <= PRODUCTION_ADAPTER_DEADLINE_SECONDS


@pytest.mark.asyncio
async def test_a_vault_that_never_advertised_pipeline_is_never_dialled(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
) -> None:
    """A vault whose capability document omits pipeline costs no request and no row."""

    class _NoPipeline(_Recorder):
        def __call__(self, request: httpx.Request) -> httpx.Response:
            if request.url.path == _CAPABILITIES_PATH:
                self.requests.append(request)
                self.bodies.append(None)
                document = _example("capabilities", "success")
                document["capabilities"] = [
                    name for name in document["capabilities"] if name != "pipeline"
                ]
                return httpx.Response(200, json=document)
            return super().__call__(request)

    recorder = _NoPipeline()
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http_clients(recorder))
    await client.handshake()
    recorder.requests.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert recorder.requests == []
    assert await _rows(db_session) == []


@pytest.mark.asyncio
async def test_a_vault_less_user_makes_no_extra_call_and_writes_no_row(
    db_session: AsyncSession,
) -> None:
    """The local fallback answers the gate without a socket or a row."""
    await drive_vault_pipeline(
        db_session,
        LocalFallbackCreekVaultClient(),
        user_id=_OWNER,
        trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
    )

    assert await _rows(db_session) == []


@pytest.mark.asyncio
async def test_the_local_fallback_refuses_both_pipeline_calls() -> None:
    """Neither pipeline call has a local implementation to fall back to."""
    client = LocalFallbackCreekVaultClient()

    with pytest.raises(CreekCapabilityUnsupportedError):
        await client.classify_corpus()
    with pytest.raises(CreekCapabilityUnsupportedError):
        await client.link_corpus(VaultLinkStage.EDDIES)


@pytest.mark.asyncio
async def test_a_durable_status_read_is_counted_as_its_own_pipeline_attempt(
    http_clients: Callable[[_RecorderLike], httpx.AsyncClient],
    handshaken: Callable[[_RecorderLike, httpx.AsyncClient], Any],
) -> None:
    """Admission and status are two real calls, so telemetry must see both."""
    recorder = _DurableJobRecorder()
    client = await handshaken(recorder, http_clients(recorder))
    reset_vault_telemetry_for_tests()
    try:
        admitted = await client.classify_corpus()
        assert isinstance(admitted, VaultPipelineJob)
        await client.pipeline_job(admitted)

        assert vault_outcome_counts() == {
            (VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE): 2
        }
    finally:
        reset_vault_telemetry_for_tests()


@pytest.mark.asyncio
async def test_a_second_write_inside_the_debounce_window_opens_no_socket(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A stage that ran a moment ago is not run again on the next trigger."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    first = len(recorder.requests)
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    assert len(recorder.requests) == first
    assert len(await _rows(db_session)) == first


@pytest.mark.asyncio
async def test_the_debounce_is_per_user(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """One account's recent pass does not stand down another account's."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER + 1, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    rows = await _rows(db_session)
    assert {row.user_id for row in rows} == {_OWNER, _OWNER + 1}


@pytest.mark.asyncio
async def test_a_link_stage_never_runs_before_a_classification_landed(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed classification leaves the link stages unrun: threads reads its labels."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    refusal = httpx.Response(503, json=_example("pipeline", "unavailable-service"))
    recorder = _Recorder(classification=refusal)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    await _wait_for_background_pipeline()

    assert recorder.paths == [_CLASSIFICATIONS_PATH] * 3
    rows = await _rows(db_session)
    assert [row.stage for row in rows] == [VaultPipelineStage.CLASSIFY]
    assert rows[0].outcome == VaultPipelineOutcome.AMBIGUOUS
    assert rows[0].attempt_count == 3


@pytest.mark.asyncio
async def test_a_failed_stage_retries_off_request_then_allows_independent_successors(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed linker exhausts bounded retries without starving later stages."""
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)

    def _fail_eddies(stage: str) -> httpx.Response:
        if stage == VaultLinkStage.EDDIES.value:
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        return httpx.Response(200, json=_link_body(stage))

    recorder = _Recorder(link=_fail_eddies)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    await _wait_for_background_pipeline()

    assert recorder.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "eddies"},
        {"method": "eddies"},
        {"method": "eddies"},
        {"method": "threads"},
    ]
    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.COMPLETED),
        (VaultPipelineStage.EDDIES, VaultPipelineOutcome.AMBIGUOUS),
        (VaultPipelineStage.THREADS, VaultPipelineOutcome.COMPLETED),
    ]


@pytest.mark.asyncio
async def test_a_stage_that_just_failed_is_not_retried_on_the_next_pass(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed attempt sets the stage's stamp, so the next pass stands it down too.

    The interval covers failures as well as successes, and that is what stops a
    vault refusing one stage from being asked again by every request that
    arrives afterwards. The stages whose windows have reopened still run.
    """
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)

    def _fail_eddies(stage: str) -> httpx.Response:
        if stage == VaultLinkStage.EDDIES.value:
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        return httpx.Response(200, json=_link_body(stage))

    recorder = _Recorder(link=_fail_eddies)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    await _wait_for_background_pipeline()
    await _age_rows(db_session, only={VaultPipelineStage.CLASSIFY})
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert {body["method"] for body in recorder.pipeline_bodies} == {"llm"}


async def _age_rows(session: AsyncSession, *, only: set[VaultPipelineStage]) -> None:
    """Push the named stages' rows far enough back to reopen their windows."""
    for row in await _rows(session):
        if row.stage in only:
            row.ran_at = datetime.now(UTC) - timedelta(days=7)
            session.add(row)
    await session.commit()


@pytest.mark.asyncio
async def test_an_incomplete_classification_is_not_a_failure(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """``complete: false`` means call again, not that the pass failed."""
    body = _example("pipeline", "success")
    body["complete"] = False
    body["method"] = "llm"
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", VaultPipelineOutcome.INCOMPLETE)
    ]


@pytest.mark.asyncio
async def test_zero_privacy_tiers_assigned_is_the_expected_answer(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A network-seeded corpus derives no tiers, and that is a completed pass."""
    assert _example("pipeline", "success")["privacy_tiers_assigned"] == 0
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    rows = await _rows(db_session)
    assert rows[0].outcome == VaultPipelineOutcome.COMPLETED


@pytest.mark.asyncio
async def test_oversized_discarded_is_recorded_as_the_data_loss_it_is(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """Fragments dropped to noise are counted, not folded away."""

    def _lossy(stage: str) -> httpx.Response:
        body = _link_body(stage)
        body["oversized_discarded"] = 3
        return httpx.Response(200, json=body)

    recorder = _Recorder(link=_lossy)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    lost = {row.stage: row.fragments_lost for row in await _rows(db_session)}
    assert lost == {"classify": 0, "embeddings": 3, "eddies": 3, "threads": 3}


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["complete", "total", "method", "tier_ceiling", "status"])
async def test_a_classification_missing_a_required_field_is_a_payload_error(
    missing: str,
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A 2xx body short one published field is refused, not completed with a default."""
    body = _example("pipeline", "success")
    del body[missing]
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    rows = await _rows(db_session)
    assert [row.outcome for row in rows] == [VaultPipelineOutcome.FAILED]


@pytest.mark.asyncio
async def test_a_stage_refused_by_the_operator_suspension_is_failed_not_ambiguous(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A send the vault-send switch refused never left the process (#3075).

    So it is a definitive refusal, recorded FAILED on its first attempt and not
    retried, never AMBIGUOUS ("may have landed"), which would be false.
    """
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))
    recorder.requests.clear()
    monkeypatch.setenv(VAULT_SEND_SUSPEND_ENV_VAR, "true")

    with caplog.at_level("INFO"):
        await drive_vault_pipeline(
            db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
        )

    rows = await _rows(db_session)
    assert [row.outcome for row in rows] == [VaultPipelineOutcome.FAILED]
    assert rows[0].attempt_count == 1
    assert recorder.requests == []
    assert any(
        record.getMessage() == "creek vault pipeline stage suspended by operator"
        for record in caplog.records
    )


@pytest.mark.asyncio
async def test_a_boolean_in_a_count_field_is_a_payload_error(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """``True`` is an ``int`` in Python and is not a count on this wire."""
    body = _example("pipeline", "success")
    body["total"] = True
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    assert [row.outcome for row in await _rows(db_session)] == [VaultPipelineOutcome.FAILED]


@pytest.mark.asyncio
async def test_a_wider_echoed_ceiling_than_adepthood_accepts_is_refused(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A vault that says it ran wider than adepthood authorized is not believed."""
    body = _example("pipeline", "success")
    body["tier_ceiling"] = "intimate"
    recorder = _Recorder(classification=httpx.Response(200, json=body))
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    assert [row.outcome for row in await _rows(db_session)] == [VaultPipelineOutcome.FAILED]


@pytest.mark.asyncio
async def test_a_link_response_echoing_another_stage_is_refused(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """The echoed method is what correlates the answer with the stage that was asked for."""

    def _eddies_echo_threads(stage: str) -> httpx.Response:
        echoed = "threads" if stage == VaultLinkStage.EDDIES.value else stage
        return httpx.Response(200, json=_link_body(echoed))

    recorder = _Recorder(link=_eddies_echo_threads)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    outcomes = {row.stage: row.outcome for row in await _rows(db_session)}
    assert outcomes["eddies"] == VaultPipelineOutcome.FAILED
    assert outcomes["threads"] == VaultPipelineOutcome.COMPLETED


def test_the_link_stage_vocabulary_is_creeks_less_the_stage_no_model_runs() -> None:
    """Every published linker method but ``temporal`` is constructible, in Creek's order (#3817).

    The vendored contract still offers ``temporal`` (Creek-Vault#2159 removes
    it). Adepthood has no member for it, so no link request can name it.
    """
    published = json.loads(
        (_BUNDLE / "schemas" / "LinkRequest.schema.json").read_text(encoding="utf-8")
    )["$defs"]["LinkMethod"]["enum"]
    assert "temporal" in published
    assert [stage.value for stage in VaultLinkStage] == [
        method for method in published if method != "temporal"
    ]


def test_no_trigger_climbs_a_rung_that_is_not_a_models_judgment() -> None:
    """``temporal`` is in no trigger's scope, no window table and no wire table (#3817)."""
    every_rung = {
        stage.value for scope in pipeline_scope.STAGES_BY_TRIGGER.values() for stage in scope
    }
    assert every_rung == {"classify", "embeddings", "eddies", "threads"}
    assert pipeline_scope.STAGES_BY_TRIGGER[VaultPipelineTrigger.JOURNAL_WRITE] == frozenset(
        {VaultPipelineStage.CLASSIFY}
    )
    assert set(pipeline_scope._STAGE_INTERVAL) == set(pipeline.LADDER)  # noqa: SLF001
    assert "temporal" not in {stage.value for stage in VaultPipelineStage}


@pytest.mark.asyncio
async def test_no_pipeline_request_can_spell_retier(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """Re-deriving a tier the operator settled is not adepthood's decision to make."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )

    assert "retier" not in recorder.pipeline_bodies[0]


def test_the_stage_ladder_runs_classification_first_and_the_documented_link_order() -> None:
    """Classification, then the vectors, then the two cluster stages that read them."""
    assert pipeline.LADDER == (
        VaultPipelineStage.CLASSIFY,
        VaultPipelineStage.EMBEDDINGS,
        VaultPipelineStage.EDDIES,
        VaultPipelineStage.THREADS,
    )


def test_every_link_stage_has_a_wire_spelling_and_classification_has_none() -> None:
    """The ladder's one non-link stage is expressed by absence, not by a branch."""
    mapping: Mapping[VaultPipelineStage, VaultLinkStage] = pipeline.LINK_STAGE_BY_PIPELINE_STAGE
    assert set(mapping) == set(pipeline.LADDER) - {VaultPipelineStage.CLASSIFY}
    assert set(mapping.values()) == set(VaultLinkStage)


@pytest.mark.asyncio
async def test_no_stage_starts_once_the_run_budget_is_spent(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Don't start what won't finish: a spent budget opens no socket at all.

    The rule that bounds what one document import may cost. With the whole
    budget already gone, the ladder must decline to begin rather than start a
    stage it cannot afford and let the request run over.
    """
    monkeypatch.setattr(pipeline, "_DEEP_RUN_BUDGET_SECONDS", 0.0)
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert recorder.requests == []
    assert await _rows(db_session) == []


@pytest.mark.asyncio
async def test_a_vault_whose_classification_keeps_failing_never_clusters_unlabelled_text(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A failed classification inside its own window leaves the link stages unrun.

    The case the ladder's ordering alone does not cover: on the *second* pass the
    classification window has not reopened, so classification is skipped rather
    than failed -- and the clustering stages must still stand down, because the
    APTITUDE labels they read were never written.
    """
    refusal = httpx.Response(503, json=_example("pipeline", "unavailable-service"))
    recorder = _Recorder(classification=refusal)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    recorder.requests.clear()
    recorder.bodies.clear()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert recorder.requests == []
    assert len(await _rows(db_session)) == 1


@pytest.mark.asyncio
async def test_a_database_that_will_not_record_the_pass_costs_the_caller_nothing(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pass runs after somebody's entry is committed, so it may never raise."""
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))

    async def _refuse() -> None:
        raise OperationalError("INSERT", {}, Exception("disk is full"))

    monkeypatch.setattr(db_session, "commit", _refuse)

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )


@pytest.mark.asyncio
async def test_a_busy_journal_does_not_reopen_the_clustering_window(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """A clustering stage's stamp is found however many cheap attempts came after it.

    The cheap stages run every fifteen minutes on an active account, so they
    accumulate rows far faster than the clustering stages do. If the scheduler
    reads "the newest few rows" instead of "the newest row per stage", an hour of
    ordinary journalling buries the clustering stages' stamps, they read as
    never-run, and their six-hour interval reopens on an account that did nothing
    but write.
    """
    recorder = _Recorder()
    client = await handshaken(recorder, http_clients(recorder))
    recent = datetime.now(UTC) - timedelta(minutes=1)
    db_session.add(
        VaultPipelineRun(
            user_id=_OWNER,
            stage=VaultPipelineStage.EDDIES.value,
            outcome=VaultPipelineOutcome.COMPLETED.value,
            fragments_seen=1,
            fragments_touched=1,
            fragments_lost=0,
            ran_at=recent,
        )
    )
    for _ in range(12):
        db_session.add(
            VaultPipelineRun(
                user_id=_OWNER,
                stage=VaultPipelineStage.CLASSIFY.value,
                outcome=VaultPipelineOutcome.COMPLETED.value,
                fragments_seen=1,
                fragments_touched=1,
                fragments_lost=0,
                ran_at=datetime.now(UTC) - timedelta(days=1),
            )
        )
    await db_session.commit()

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert "eddies" not in {body["method"] for body in recorder.pipeline_bodies}


@pytest.mark.asyncio
async def test_no_database_connection_is_held_across_a_vault_round_trip(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
) -> None:
    """The pass must not hold a pooled connection while it waits on the network.

    A Session autobegins on its first ``execute`` and stays in that transaction
    across every later ``await`` -- and an open transaction is a checked-out
    pool connection. The engine runs on SQLAlchemy's defaults, five plus ten
    overflow, so fifteen concurrent passes against a slow vault would hold every
    connection in the pool for the length of a network climb and the next
    request to *any* database-backed endpoint would block on checkout.

    This is the invariant ``_record_vault_outcome`` already declares and
    protects by committing before it dials; the pass runs immediately after that
    mitigation and must not undo it.
    """
    in_transaction: list[bool] = []

    class _Watching(_Recorder):
        def __call__(self, request: httpx.Request) -> httpx.Response:
            if request.url.path in {_CLASSIFICATIONS_PATH, _LINKS_PATH}:
                in_transaction.append(db_session.in_transaction())
            return super().__call__(request)

    recorder = _Watching()
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    assert in_transaction, "no pipeline call was observed"
    assert not any(in_transaction)


@pytest.mark.asyncio
async def test_an_import_cuts_a_trickling_clustering_rung_at_its_own_budget(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A synchronous cold-embedding rung stays under the deep run's clock (#2933).

    Eddies has no durable handle, so nothing is lost by cutting it, and its
    adapter deadline is the long cold-embedding one. Were the stage clock lifted
    from every submit rather than only from the job-admitting ones, a document
    import would wait out that whole deadline in the foreground.
    """
    monkeypatch.setattr(pipeline, "_DEEP_RUN_BUDGET_SECONDS", 0.3)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.05)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    slow = _SlowRecorder(delay=_TRICKLE_SECONDS, slow_link=VaultLinkStage.EDDIES.value)
    http = httpx.AsyncClient(transport=httpx.MockTransport(slow))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()

    started = time.monotonic()
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    elapsed = time.monotonic() - started
    await _wait_for_background_pipeline()
    await http.aclose()

    assert elapsed < _CUT_RUN_CEILING_SECONDS
    assert any(
        request.url.path == _LINKS_PATH
        and json.loads(request.content)["method"] == VaultLinkStage.EDDIES.value
        for request in slow.requests
    )


@pytest.mark.asyncio
async def test_a_trickling_job_submit_is_bounded_by_the_adapter_deadline(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The one call the stage clock does not cut is still cut by a wall clock.

    Classification may already have been accepted when its answer trickles, so
    the stage budget lets it finish (#2933). What bounds it instead is the
    adapter's whole-request deadline, lowered here only after the handshake,
    which it also governs.
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", 0.2)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.05)
    slow = _SlowRecorder(delay=_TRICKLE_SECONDS)
    http = httpx.AsyncClient(transport=httpx.MockTransport(slow))
    client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http)
    await client.handshake()
    monkeypatch.setattr(creek_vault_client, "_VAULT_TOTAL_DEADLINE_SECONDS", 0.2)

    started = time.monotonic()
    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.JOURNAL_WRITE
    )
    elapsed = time.monotonic() - started
    await http.aclose()

    assert elapsed < _CUT_RUN_CEILING_SECONDS
    assert any(request.url.path == _CLASSIFICATIONS_PATH for request in slow.requests)


@pytest.mark.asyncio
async def test_a_failing_cluster_rung_does_not_starve_the_one_behind_it(
    db_session: AsyncSession,
    http_clients: Callable[[_Recorder], httpx.AsyncClient],
    handshaken: Callable[[_Recorder, httpx.AsyncClient], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A link stage that keeps failing must not block the ones behind it forever.

    A ladder that stops at the first failure would retry that rung first, fail
    again, and stop again, on every pass for good. Classification and the
    vectors are the genuine prerequisites; eddies and threads are independent
    of each other, so threads still runs behind an eddies stage that failed.
    """
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)

    def _fail_eddies(stage: str) -> httpx.Response:
        if stage == VaultLinkStage.EDDIES.value:
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        return httpx.Response(200, json=_link_body(stage))

    recorder = _Recorder(link=_fail_eddies)
    client = await handshaken(recorder, http_clients(recorder))

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    await _wait_for_background_pipeline()

    assert {body["method"] for body in recorder.pipeline_bodies} == {
        "llm",
        "embeddings",
        "eddies",
        "threads",
    }
