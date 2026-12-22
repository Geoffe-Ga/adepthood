"""The ladder waits for what it depends on, and says so when it cannot (the 13k-vault fixes).

A managed vault of ~13,000 fragments showed every clustering rung unfinished:
"Linked by meaning -- didn't finish", eddies and threads "may have finished;
your Corpus didn't say". Three causes, each pinned here against the real
adapter on a ``MockTransport`` vault:

* Creek's LLM classification holds the vault-wide content lock and the
  consumer's one job slot for its whole pass, so a linker sent while another
  pass is going is answered ``503 temporarily_unavailable``. The ladder now
  adopts a classification it finds admitted mid-climb, waits out a pass the
  vault reports going (off-request), and holds a stage back -- ``deferred`` --
  when it cannot.
* Eddies and threads on a cold embedding cache cannot finish inside their
  45-second synchronous deadline, so they now run only once embeddings finished.
* A linker the vault kept answering ``busy`` closed ``ambiguous`` -- "didn't
  say" -- although every answer said nothing was written. It now closes
  ``failed`` with ``failure_code = busy``.

Plus the ``on_demand`` scope ``POST /vault/pipeline/run`` presses: the whole
ladder, past every stage window.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator, Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultPipelineStage
from domain.vault_pass_waits import PassCondition, WaitRule
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import vault_pass_step
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
)
from services.creek_vault_pipeline import (
    _evaluate_pipeline_stages as evaluate_pipeline_stages,
)
from services.creek_vault_pipeline_scope import offered_rungs
from services.vault_pass_start import drive_vault_pipeline
from tests.support.tick_vault import UNGATED_LADDER, settle_on_ticks
from tests.test_creek_vault_pipeline import (
    _OWNER,
    _example,
    _link_body,
    _seed_owner,
    _test_session_factory,
)

_VAULT_URL = "https://vault.example.test"
_API_KEY = "ladder-order-test-key"  # pragma: allowlist secret
_STATUS_ROOT = Path(__file__).parent / "fixtures" / "creek_pipeline_status_v034"

_CAPABILITIES_PATH = "/v1/capabilities"
_CLASSIFICATIONS_PATH = "/v1/classifications"
_LINKS_PATH = "/v1/links"
_STATUS_PATH = "/v1/pipeline/status"
_JOBS_PREFIX = "/v1/jobs/"

_FOREIGN_JOB = "33333333-3333-4333-8333-333333333333"
_EMBEDDING_JOB = "44444444-4444-4444-8444-444444444444"
#: A foreign-pass wait a test outlasts in a handful of ticks.
_A_SHORT_FOREIGN_WAIT = timedelta(minutes=5)

_BUSY_503 = {
    "code": "temporarily_unavailable",
    "message": "another pass holds the vault",
    "request_id": "req-busy",
}

_WHOLE_LADDER = [
    {"method": "llm"},
    {"method": "embeddings"},
    {"method": "eddies"},
    {"method": "threads"},
]

LinkAnswer = Callable[[str], httpx.Response]


def _json(path: Path) -> dict[str, Any]:
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _running_job() -> dict[str, Any]:
    """One durable job, going, as Creek's 0.34 status read lists it."""
    return {
        "failure_code": None,
        "job_id": _FOREIGN_JOB,
        "kind": "classification",
        "method": "llm",
        "state": "running",
        "updated_at": "2026-11-28T09:00:00Z",
    }


class _LadderVault:
    """A 0.34 vault: the pipeline routes, its status read, and one foreign job.

    ``going`` is how many more status reads report another pass running;
    ``link_while_going`` records every linker submit that arrived while one was.
    """

    def __init__(self, *, link: LinkAnswer | None = None, going: int = 0) -> None:
        self.requests: list[httpx.Request] = []
        self.bodies: list[Any] = []
        self.going = going
        self.link_while_going: list[str] = []
        self.foreign_job_polls = 0
        self._link = link
        self.on_link: Callable[[str], Any] | None = None

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        body = json.loads(request.content) if request.content else None
        self.bodies.append(body)
        path = request.url.path
        if path == _CAPABILITIES_PATH:
            return httpx.Response(
                200, json=_json(_STATUS_ROOT / "examples/capabilities/success.json")
            )
        if path == _STATUS_PATH:
            return self._status()
        if path == _CLASSIFICATIONS_PATH:
            result = _example("pipeline", "success")
            result["method"] = "llm"
            return httpx.Response(200, json=result)
        if path == _LINKS_PATH:
            return await self._links(json.loads(request.content)["method"])
        if path.startswith(_JOBS_PREFIX):
            return self._job(path.removeprefix(_JOBS_PREFIX))
        return httpx.Response(404, json={"code": "not_found", "message": "no", "request_id": "r"})

    def _status(self) -> httpx.Response:
        answer = _json(_STATUS_ROOT / "pipeline-status/empty.json")
        if self.going > 0:
            self.going -= 1
            answer["jobs"] = [_running_job()]
        return httpx.Response(200, json=answer)

    async def _links(self, method: str) -> httpx.Response:
        if self.going > 0:
            self.link_while_going.append(method)
        if self.on_link is not None:
            await self.on_link(method)
        if self._link is not None:
            return self._link(method)
        return httpx.Response(200, json=_link_body(method))

    def _job(self, job_id: str) -> httpx.Response:
        if job_id == _FOREIGN_JOB:
            self.foreign_job_polls += 1
            if self.foreign_job_polls == 1:
                return httpx.Response(
                    200, json={"status": "ok", "job_id": job_id, "state": "running", "result": None}
                )
            result = _example("pipeline", "success")
            result["method"] = "llm"
            return httpx.Response(
                200, json={"status": "ok", "job_id": job_id, "state": "succeeded", "result": result}
            )
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "job_id": job_id,
                "state": "failed",
                "result": None,
                "failure_code": "busy",
            },
        )

    @property
    def pipeline_bodies(self) -> list[Any]:
        return [
            body
            for request, body in zip(self.requests, self.bodies, strict=True)
            if request.url.path in {_CLASSIFICATIONS_PATH, _LINKS_PATH}
        ]

    @property
    def status_reads(self) -> int:
        return sum(1 for request in self.requests if request.url.path == _STATUS_PATH)


@pytest_asyncio.fixture
async def ladder_client() -> AsyncGenerator[Callable[[_LadderVault], Any], None]:
    """Yield a builder for an already-handshaken client over a ``_LadderVault``."""
    built: list[httpx.AsyncClient] = []

    async def _build(vault: _LadderVault) -> HttpCreekVaultClient:
        http = httpx.AsyncClient(transport=httpx.MockTransport(vault))
        built.append(http)
        client = HttpCreekVaultClient(_VAULT_URL, _API_KEY, http_client=http, managed=True)
        await client.handshake()
        vault.requests.clear()
        vault.bodies.clear()
        return client

    yield _build
    for http in built:
        await http.aclose()


@pytest_asyncio.fixture(autouse=True)
async def _a_live_owner(db_session: AsyncSession) -> AsyncGenerator[None, None]:
    """A live owner row, so the tick's steps find the account still live."""
    await _seed_owner(db_session)
    yield


async def _rows(session: AsyncSession) -> list[VaultPipelineRun]:
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


def _stage_outcomes(rows: list[VaultPipelineRun]) -> list[tuple[str, str]]:
    return [(row.stage, row.outcome) for row in rows]


async def _drive(
    session: AsyncSession, client: HttpCreekVaultClient, trigger: VaultPipelineTrigger
) -> None:
    await drive_vault_pipeline(session, client, user_id=_OWNER, trigger=trigger)
    await settle_on_ticks(session, client)
    session.expire_all()


async def _stamp_every_stage_now(session: AsyncSession) -> None:
    """Close every stage window: each rung this vault climbs completed a moment ago."""
    for stage in UNGATED_LADDER:
        session.add(
            VaultPipelineRun(
                user_id=_OWNER,
                stage=stage.value,
                trigger=VaultPipelineTrigger.DOCUMENT_IMPORT.value,
                outcome=VaultPipelineOutcome.COMPLETED.value,
                attempt_count=1,
                fragments_seen=1,
                fragments_touched=1,
                fragments_lost=0,
                ran_at=datetime.now(UTC),
            )
        )
    await session.commit()


@pytest.mark.asyncio
async def test_an_on_demand_pass_climbs_the_whole_ladder_past_every_window(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """The owner's press runs every rung now, however recently each one ran."""
    await _stamp_every_stage_now(db_session)
    vault = _LadderVault()
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    assert vault.pipeline_bodies == _WHOLE_LADDER
    pressed = (await _rows(db_session))[len(UNGATED_LADDER) :]
    assert [(row.stage, row.trigger, row.outcome) for row in pressed] == [
        (stage.value, VaultPipelineTrigger.ON_DEMAND.value, VaultPipelineOutcome.COMPLETED.value)
        for stage in UNGATED_LADDER
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "trigger",
    [VaultPipelineTrigger.DOCUMENT_IMPORT, VaultPipelineTrigger.ON_DEMAND],
    ids=["foreground", "background"],
)
async def test_eddies_and_threads_are_deferred_when_embeddings_did_not_finish(
    db_session: AsyncSession,
    ladder_client: Callable[[_LadderVault], Any],
    trigger: VaultPipelineTrigger,
) -> None:
    """No clustering over a cold cache: the two rungs are held back, unsent and unattempted."""

    def _refuse_embeddings(method: str) -> httpx.Response:
        if method == "embeddings":
            return httpx.Response(422, json=_example("pipeline", "malformed-input"))
        return httpx.Response(200, json=_link_body(method))

    vault = _LadderVault(link=_refuse_embeddings)
    client = await ladder_client(vault)

    await _drive(db_session, client, trigger)

    assert vault.pipeline_bodies == _WHOLE_LADDER[:2]
    rows = await _rows(db_session)
    assert _stage_outcomes(rows) == [
        ("classify", "completed"),
        ("embeddings", "failed"),
        ("eddies", "deferred"),
        ("threads", "deferred"),
    ]
    assert [row.attempt_count for row in rows[2:]] == [0, 0]
    assert {row.trigger for row in rows[2:]} == {trigger.value}


@pytest.mark.asyncio
async def test_a_deferred_stage_closes_no_window(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """A held-back rung stays due: its row records that nothing was sent, not an attempt."""

    def _refuse_embeddings(method: str) -> httpx.Response:
        if method == "embeddings":
            return httpx.Response(422, json=_example("pipeline", "malformed-input"))
        return httpx.Response(200, json=_link_body(method))

    client = await ladder_client(_LadderVault(link=_refuse_embeddings))
    await _drive(db_session, client, VaultPipelineTrigger.DOCUMENT_IMPORT)

    due, _landed = await evaluate_pipeline_stages(
        db_session, _OWNER, VaultPipelineTrigger.DOCUMENT_IMPORT
    )

    # Voice is due by its window, which never opened; this vault does not offer
    # it, so no plan over it climbs it (#3816).
    assert offered_rungs(due, voice=False) == (
        VaultPipelineStage.EDDIES,
        VaultPipelineStage.THREADS,
    )
    assert VaultPipelineStage.VOICE in due


@pytest.mark.asyncio
async def test_linkers_wait_while_the_vault_reports_another_pass_going(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """Off-request, no linker is sent while the vault says a pass holds it; then all are."""
    vault = _LadderVault(going=3)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    assert vault.link_while_going == []
    assert vault.going == 0
    assert vault.pipeline_bodies == _WHOLE_LADDER
    assert {row.outcome for row in await _rows(db_session)} == {"completed"}


@pytest.mark.asyncio
async def test_linkers_are_deferred_when_another_pass_outlasts_the_wait(
    db_session: AsyncSession,
    ladder_client: Callable[[_LadderVault], Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A pass that never lets go leaves every linker held back, not burned into ``busy``."""
    real = vault_pass_step.pass_wait

    def _short_lock_wait(stage: VaultPipelineStage, condition: PassCondition) -> WaitRule:
        rule = real(stage, condition)
        if condition is PassCondition.LOCK_HELD:
            return replace(rule, ceiling=_A_SHORT_FOREIGN_WAIT)
        return rule

    monkeypatch.setattr(vault_pass_step, "pass_wait", _short_lock_wait)
    vault = _LadderVault(going=10_000)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    assert vault.pipeline_bodies == _WHOLE_LADDER[:1]
    assert _stage_outcomes(await _rows(db_session)) == [
        ("classify", "completed"),
        ("embeddings", "deferred"),
        ("eddies", "deferred"),
        ("threads", "deferred"),
    ]


@pytest.mark.asyncio
async def test_a_document_import_never_waits_on_another_pass_in_the_request(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """A request never reads whether someone else's pass is going: its linkers wait as rows.

    It sends its classification and returns (#3994); the next rung is queued
    for the tick, which reads the vault's busy state on its own clock.
    """
    vault = _LadderVault(going=10_000)
    client = await ladder_client(vault)

    await drive_vault_pipeline(
        db_session, client, user_id=_OWNER, trigger=VaultPipelineTrigger.DOCUMENT_IMPORT
    )
    db_session.expire_all()

    assert vault.pipeline_bodies == _WHOLE_LADDER[:1]
    assert vault.status_reads == 0
    assert _stage_outcomes(await _rows(db_session)) == [
        ("classify", "completed"),
        ("embeddings", "queued"),
    ]


@pytest.mark.asyncio
async def test_a_classification_admitted_mid_climb_is_adopted_before_the_next_linker(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """A journal save's classification, admitted while the ladder links, is followed first.

    It holds the vault's content lock, so eddies sent beside it would be
    answered ``busy``. The ladder joins it with its own scope, polls it to its
    end, and climbs the whole ladder again from the successor that join queued.
    """
    factory = _test_session_factory(db_session)
    vault = _LadderVault()
    admitted: list[str] = []

    async def _journal_classification_lands_mid_climb(method: str) -> None:
        if method != "embeddings" or admitted:
            return
        admitted.append(method)
        async with factory() as other:
            other.add(
                VaultPipelineRun(
                    user_id=_OWNER,
                    stage=VaultPipelineStage.CLASSIFY.value,
                    trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
                    outcome=VaultPipelineOutcome.ATTEMPTED.value,
                    attempt_count=1,
                    job_id=_FOREIGN_JOB,
                    fragments_seen=0,
                    fragments_touched=0,
                    fragments_lost=0,
                )
            )
            await other.commit()

    vault.on_link = _journal_classification_lands_mid_climb
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    assert vault.foreign_job_polls == 2
    assert vault.pipeline_bodies == [
        {"method": "llm"},
        {"method": "embeddings"},
        {"method": "llm"},
        *_WHOLE_LADDER[1:],
    ]
    rows = await _rows(db_session)
    assert [(row.stage, row.trigger, row.outcome) for row in rows] == [
        ("classify", "on_demand", "completed"),
        ("embeddings", "on_demand", "completed"),
        ("classify", "journal_write", "completed"),
        ("classify", "on_demand", "completed"),
        ("embeddings", "on_demand", "completed"),
        ("eddies", "on_demand", "completed"),
        ("threads", "on_demand", "completed"),
    ]
    assert rows[2].follow_up_trigger == VaultPipelineTrigger.ON_DEMAND.value


@pytest.mark.asyncio
async def test_a_linker_the_vault_kept_answering_busy_fails_busy_not_ambiguous(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """Three ``503 temporarily_unavailable`` answers said nothing was written: failed, busy."""

    def _busy_eddies(method: str) -> httpx.Response:
        if method == "eddies":
            return httpx.Response(503, json=_BUSY_503)
        return httpx.Response(200, json=_link_body(method))

    vault = _LadderVault(link=_busy_eddies)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.DOCUMENT_IMPORT)

    eddies = [row for row in await _rows(db_session) if row.stage == "eddies"]
    assert [(row.outcome, row.failure_code, row.attempt_count) for row in eddies] == [
        ("failed", "busy", 3)
    ]
    assert vault.pipeline_bodies.count({"method": "eddies"}) == 3
    assert vault.pipeline_bodies[-1] == {"method": "threads"}


@pytest.mark.asyncio
async def test_a_job_stage_refused_busy_after_its_admission_stays_ambiguous(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """A job-admitting submit may have created its job before answering: no failure is claimed.

    The busy reading is a synchronous linker's alone. Embeddings' first job
    fails busy, then every resubmit is refused ``503 temporarily_unavailable``;
    the run closes ambiguous and uncoded, and the clusters are held back.
    """
    submits: list[str] = []

    def _embeddings_busy(method: str) -> httpx.Response:
        if method != "embeddings":
            return httpx.Response(200, json=_link_body(method))
        submits.append(method)
        if len(submits) == 1:
            return httpx.Response(
                202, json={"status": "accepted", "job_id": _EMBEDDING_JOB, "state": "queued"}
            )
        return httpx.Response(503, json=_BUSY_503)

    vault = _LadderVault(link=_embeddings_busy)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    rows = await _rows(db_session)
    embeddings = next(row for row in rows if row.stage == "embeddings")
    assert (embeddings.outcome, embeddings.failure_code, embeddings.attempt_count) == (
        "ambiguous",
        None,
        3,
    )
    assert _stage_outcomes(rows)[-2:] == [("eddies", "deferred"), ("threads", "deferred")]


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["eddies", "threads"])
async def test_a_linker_answered_unavailable_fails_for_want_of_a_model_without_a_retry(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any], stage: str
) -> None:
    """Creek's ``503 unavailable`` on a synchronous linker is a definitive answer (#3813).

    A vault with no embedding model answers ``inference_unavailable`` from
    contract 0.41, and ``unavailable`` to a caller declaring less -- which every
    link call does. Creek's retry policy for it is "a human must act": no
    retry in this pass can install a model. So the row closes ``failed``, with
    the closed no-model reason rather than ``busy``, after one attempt, and the
    ladder goes on to the next rung.
    """

    def _no_model(method: str) -> httpx.Response:
        if method == stage:
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        return httpx.Response(200, json=_link_body(method))

    vault = _LadderVault(link=_no_model)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.DOCUMENT_IMPORT)

    refused = [row for row in await _rows(db_session) if row.stage == stage]
    assert [(row.outcome, row.failure_code, row.attempt_count) for row in refused] == [
        ("failed", "inference_unavailable", 1)
    ]
    assert vault.pipeline_bodies.count({"method": stage}) == 1
    assert vault.pipeline_bodies[-1] == {"method": "threads"}


@pytest.mark.asyncio
async def test_an_uncoded_outage_on_every_attempt_still_closes_ambiguous(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """A bare 503 from in front of the vault names nothing: it is retried and stays ambiguous."""

    def _down_eddies(method: str) -> httpx.Response:
        if method == "eddies":
            return httpx.Response(503, text="upstream unavailable")
        return httpx.Response(200, json=_link_body(method))

    vault = _LadderVault(link=_down_eddies)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.DOCUMENT_IMPORT)

    eddies = next(row for row in await _rows(db_session) if row.stage == "eddies")
    assert (eddies.outcome, eddies.failure_code, eddies.attempt_count) == ("ambiguous", None, 3)
    assert vault.pipeline_bodies.count({"method": "eddies"}) == 3


@pytest.mark.asyncio
async def test_a_job_stage_answered_unavailable_is_not_read_as_no_model(
    db_session: AsyncSession, ladder_client: Callable[[_LadderVault], Any]
) -> None:
    """Creek also answers a job admission ``unavailable`` while its job slot is taken.

    So the no-model reading is a synchronous linker's alone: embeddings keeps
    its bounded retries and claims no reason it was not given.
    """

    def _embeddings_unavailable(method: str) -> httpx.Response:
        if method == "embeddings":
            return httpx.Response(503, json=_example("pipeline", "unavailable-service"))
        return httpx.Response(200, json=_link_body(method))

    vault = _LadderVault(link=_embeddings_unavailable)
    client = await ladder_client(vault)

    await _drive(db_session, client, VaultPipelineTrigger.ON_DEMAND)

    embeddings = next(row for row in await _rows(db_session) if row.stage == "embeddings")
    assert embeddings.failure_code is None
    assert embeddings.outcome != VaultPipelineOutcome.FAILED.value
    assert vault.pipeline_bodies.count({"method": "embeddings"}) > 1
