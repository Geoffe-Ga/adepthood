"""Live HTTP convergence between Adepthood and a contract-real Creek peer.

The narrow adapter tests use ``MockTransport`` on purpose, but that transport
cannot reproduce the regression this file owns: a write crossing one HTTP
server, a durable job crossing another, and classification finishing after the
ordinary ten-second read budget has elapsed.  Both ASGI applications therefore
listen on kernel-assigned loopback sockets here and every request uses httpx's
normal network transport.

The Creek peer is deliberately small rather than a second implementation.  It
serves only the published 0.22 shapes used by this journey, keeps the uploaded
fragment and its labels as observable state, and refuses to report a completed
classification until more than ten real seconds have elapsed.  The contract
bundle and the adapter's parser suites remain the authorities for every other
cell of the protocol.
"""

from __future__ import annotations

import asyncio
import base64
import io
import logging
import socket
import time
from collections.abc import AsyncIterator, Iterator, Mapping
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from http import HTTPStatus
from typing import Annotated
from uuid import uuid4

import httpx
import pytest
import uvicorn
from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select
from starlette.types import ASGIApp, Receive, Scope, Send

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CONTRACT_VERSION, CreekVaultPipelineClient
from main import app
from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from observability import configure_logging, remove_app_log_handlers_for_tests
from routers.auth import get_current_user
from services import creek_vault_pipeline as pipeline
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger

_HOST = "127.0.0.1"
_API_KEY = "live-boundary-key"  # pragma: allowlist secret
_PASSWORD = "correct-horse-battery-staple-42"  # pragma: allowlist secret
_CLASSIFICATION_SECONDS = 10.2
# The foreground stage clock the converging journey runs under, and how long its
# peers hold each accepted classification's 202. The hold spans two whole clocks
# on purpose (#2933): the budget is armed before the submit is sent and the hold
# starts only once Creek has created the job, so the clock always expires inside
# a submit that was already accepted, on every runner, rather than only on a slow
# one.
_FOREGROUND_BUDGET_SECONDS = 0.5
_ACCEPTED_ANSWER_HOLD_SECONDS = _FOREGROUND_BUDGET_SECONDS * 2
_JOURNAL_TEXT = "We are caring, sharing, and building momentum together."
_DOCUMENT_TEXT = "Community, equality, empathy, inclusion, and collaboration are kindling."
# The loggers ``uvicorn.Config.configure_logging`` sets a level or propagation on.
_UVICORN_LOGGERS = ("uvicorn", "uvicorn.error", "uvicorn.access", "uvicorn.asgi")


@dataclass
class _Fragment:
    """The observable Creek state one accepted write creates."""

    source: str
    tier: str
    labels: dict[str, str]


@dataclass
class _Job:
    """The minimum private state needed to advance one durable job."""

    method: str
    started_at: float
    fragment_ids: tuple[str, ...]
    completed: bool = False


class _SlowCreekPeer:
    """A 0.22 Creek HTTP peer whose LLM job really takes longer than ten seconds."""

    def __init__(
        self,
        *,
        classification_release: asyncio.Event | None = None,
        accepted_answer_hold: float = 0.0,
    ) -> None:
        """Create the observable state and mount the published routes."""
        self.app = FastAPI()
        self.fragments: dict[str, _Fragment] = {}
        self.jobs: dict[str, _Job] = {}
        self.classification_requests: list[Mapping[str, object]] = []
        self.link_methods: list[str] = []
        self.classification_elapsed: float | None = None
        self.maximum_active_classifications = 0
        self.classification_release = classification_release
        self.accepted_answer_hold = accepted_answer_hold
        self._mount()

    def _mount(self) -> None:
        """Mount the exact route vocabulary this end-to-end journey needs."""
        self.app.add_api_route("/v1/capabilities", self._capabilities, methods=["GET"])
        self.app.add_api_route("/v1/journal-entries/{external_id}", self._journal, methods=["PUT"])
        self.app.add_api_route("/v1/uploads", self._upload, methods=["POST"])
        self.app.add_api_route("/v1/classifications", self._classify, methods=["POST"])
        self.app.add_api_route("/v1/links", self._link, methods=["POST"], response_model=None)
        self.app.add_api_route("/v1/jobs/{job_id}", self._job, methods=["GET"])

    @staticmethod
    def _require_auth(request: Request) -> None:
        """Fail the test server if Adepthood drops its bearer credential."""
        assert request.headers.get("authorization") == f"Bearer {_API_KEY}"

    @staticmethod
    def _require_contract(request: Request) -> None:
        """Fail the peer if a post-handshake request does not declare 0.22."""
        assert request.headers.get("x-creek-contract-version") == "0.22"

    async def _capabilities(self, request: Request) -> Mapping[str, object]:
        """Advertise the three capabilities used by the two write journeys."""
        self._require_auth(request)
        return {
            "status": "ok",
            "vault": {"available": True},
            "capabilities": ["capabilities", "journal-upsert", "upload", "pipeline"],
            "contract_version": CONTRACT_VERSION,
            "contract_minor": "0.22",
            "supported_contract_minors": ["0.22"],
            # A self-connected vault spends no caller's key (Creek-Vault ADR-0015).
            "request_key_providers": [],
            "ontology_version": "aptitude-wavelength/2026-05-23",
            "tier_model": {
                "ceilings": ["open", "personal"],
                "default": "open",
                "intimate_never_egresses": True,
            },
        }

    async def _journal(self, external_id: str, request: Request) -> Mapping[str, object]:
        """Store one journal fragment without changing the submitted tier."""
        self._require_auth(request)
        self._require_contract(request)
        body = await request.json()
        assert isinstance(body, dict)
        tier = body["tier"]
        assert isinstance(tier, str)
        fragment_id = f"frag-journal-{len(self.fragments) + 1}"
        self.fragments[fragment_id] = _Fragment("journal", tier, {})
        return {
            "status": "ok",
            "action": "created",
            "external_id": external_id,
            "fragment_id": fragment_id,
            "tier": tier,
            "tier_ceiling": request.headers["x-creek-tier-ceiling"],
        }

    async def _upload(self, request: Request) -> Mapping[str, object]:
        """Store one imported fragment without changing the submitted tier."""
        self._require_auth(request)
        self._require_contract(request)
        body = await request.json()
        assert isinstance(body, dict)
        tier = body["tier"]
        external_id = body["external_id"]
        assert isinstance(tier, str)
        assert isinstance(external_id, str)
        fragment_id = f"frag-document-{len(self.fragments) + 1}"
        self.fragments[fragment_id] = _Fragment("document", tier, {})
        return {
            "status": "ok",
            "action": "created",
            "external_id": external_id,
            "fragment_id": fragment_id,
            "affected_fragment_ids": [fragment_id],
            "source_type": "document",
            "tier_ceiling": request.headers["x-creek-tier-ceiling"],
        }

    def _accepted(self, method: str, *, fragment_ids: tuple[str, ...] = ()) -> JSONResponse:
        """Persist one opaque job before returning its published 202 handle."""
        job_id = str(uuid4())
        self.jobs[job_id] = _Job(
            method=method,
            started_at=time.monotonic(),
            fragment_ids=fragment_ids,
        )
        return JSONResponse(
            status_code=HTTPStatus.ACCEPTED,
            content={"status": "accepted", "job_id": job_id, "state": "queued"},
        )

    async def _classify(self, request: Request) -> JSONResponse:
        """Admit a semantic pass and verify Adepthood never asks Creek to retier."""
        self._require_auth(request)
        self._require_contract(request)
        body = await request.json()
        assert body == {"method": "llm"}
        self.classification_requests.append(body)
        active = sum(job.method == "llm" and not job.completed for job in self.jobs.values())
        self.maximum_active_classifications = max(
            self.maximum_active_classifications,
            active + 1,
        )
        accepted = self._accepted("llm", fragment_ids=tuple(self.fragments))
        # The job exists from here on, answered or not: this is the window a
        # cancelled submit would lose it in.
        await asyncio.sleep(self.accepted_answer_hold)
        return accepted

    async def _link(self, request: Request) -> Mapping[str, object] | JSONResponse:
        """Answer short links inline and the published embeddings method by job."""
        self._require_auth(request)
        self._require_contract(request)
        body = await request.json()
        assert isinstance(body, dict)
        method = body.get("method")
        assert isinstance(method, str)
        self.link_methods.append(method)
        if method == "embeddings":
            return self._accepted(method)
        return self._link_result(method)

    @staticmethod
    def _classification_result(count: int) -> Mapping[str, object]:
        """Return counts for the labels the peer has actually landed."""
        return {
            "status": "ok",
            "tier_ceiling": "personal",
            "method": "llm",
            "total": count,
            "classified": count,
            "preserved_manual": 0,
            "preserved_llm": 0,
            "privacy_tiers_assigned": 0,
            "retiered": 0,
            "praxis_marked": 0,
            "tags_extracted": count,
            "complete": True,
        }

    def _link_result(self, method: str) -> Mapping[str, object]:
        """Return the contract's counts-only linker result."""
        count = len(self.fragments)
        return {
            "status": "ok",
            "tier_ceiling": "personal",
            "method": method,
            "fragment_count": count,
            "link_count": count,
            "largest_cluster_fragments": count,
            "clusters_split": 0,
            "oversized_discarded": 0,
        }

    async def _job(self, job_id: str, request: Request) -> Mapping[str, object]:
        """Expose running until the real clock passes ten seconds, then land labels."""
        self._require_auth(request)
        self._require_contract(request)
        job = self.jobs[job_id]
        elapsed = time.monotonic() - job.started_at
        classification_is_running = (
            not self.classification_release.is_set()
            if self.classification_release is not None
            else elapsed < _CLASSIFICATION_SECONDS
        )
        if job.method == "llm" and classification_is_running:
            return {"status": "ok", "job_id": job_id, "state": "running", "result": None}
        if job.method == "llm":
            for fragment_id in job.fragment_ids:
                self.fragments[fragment_id].labels.update(
                    {"frequency.primary": "F6", "wavelength.phase": "rising"}
                )
            job.completed = True
            self.classification_elapsed = elapsed
            result = self._classification_result(len(job.fragment_ids))
        else:
            result = self._link_result(job.method)
        return {"status": "ok", "job_id": job_id, "state": "succeeded", "result": result}


class _NoSignalServer(uvicorn.Server):
    """A task-owned Uvicorn server that never installs process signal handlers."""

    def install_signal_handlers(self) -> None:
        """Leave shutdown under the test's control."""


@contextmanager
def _restoring_uvicorn_loggers() -> Iterator[None]:
    """Put uvicorn's loggers back as they were once the server stops (#3350).

    ``uvicorn.Config`` sets a level on its loggers and makes ``uvicorn.access``
    non-propagating even without a ``log_config``. A non-propagating logger
    gets pytest's capture handlers attached at every later test phase, where
    the next ``configure_logging()`` would harden them, so none may outlive
    the server.
    """
    loggers = [logging.getLogger(name) for name in _UVICORN_LOGGERS]
    saved = [(logger.level, logger.propagate, list(logger.handlers)) for logger in loggers]
    try:
        yield
    finally:
        for logger, (level, propagate, handlers) in zip(loggers, saved, strict=True):
            logger.setLevel(level)
            logger.propagate = propagate
            logger.handlers = handlers


@asynccontextmanager
async def _serve_tcp(asgi_app: ASGIApp) -> AsyncIterator[str]:
    """Serve ``asgi_app`` on a kernel-assigned loopback socket.

    ``log_config=None``: uvicorn's default dictConfig would install its own
    handler on the ``uvicorn`` logger, stop it propagating, and close every
    existing handler in the process -- pytest's among them.
    """
    with _restoring_uvicorn_loggers():
        async with _serving(asgi_app) as url:
            yield url


@asynccontextmanager
async def _serving(asgi_app: ASGIApp) -> AsyncIterator[str]:
    """Run the server on a fresh loopback listener until the caller is done."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind((_HOST, 0))
    listener.listen()
    port = int(listener.getsockname()[1])
    config = uvicorn.Config(
        asgi_app,
        host=_HOST,
        port=port,
        lifespan="off",
        log_config=None,
        access_log=False,
        log_level="critical",
    )
    server = _NoSignalServer(config)
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                if serving.done():
                    await serving
                await asyncio.sleep(0.01)
        yield f"http://{_HOST}:{port}"
    finally:
        server.should_exit = True
        await serving
        listener.close()


async def _signup(client: httpx.AsyncClient, name: str) -> tuple[str, dict[str, str]]:
    """Create one account through live HTTP and return its email and auth header."""
    email = f"{name}@example.com"
    response = await client.post("/auth/signup", json={"email": email, "password": _PASSWORD})
    assert response.status_code == HTTPStatus.OK
    return email, {"Authorization": f"Bearer {response.json()['token']}"}


async def _user_ids(
    factory: async_sessionmaker[AsyncSession], emails: tuple[str, str]
) -> dict[str, int]:
    """Resolve the two accounts created through HTTP without assuming sequence ids."""
    async with factory() as session:
        result = await session.execute(select(User).where(col(User.email).in_(emails)))
        users = list(result.scalars().all())
    assert all(user.id is not None for user in users)
    return {user.email: int(user.id) for user in users if user.id is not None}


async def _pipeline_rows(
    factory: async_sessionmaker[AsyncSession], user_ids: set[int]
) -> list[VaultPipelineRun]:
    """Load the two live journeys' durable records after every continuation lands."""
    async with factory() as session:
        result = await session.execute(
            select(VaultPipelineRun)
            .where(col(VaultPipelineRun.user_id).in_(user_ids))
            .order_by(col(VaultPipelineRun.id))
        )
        return list(result.scalars().all())


async def _submit_writes_while_jobs_continue(
    client: httpx.AsyncClient,
    headers: tuple[dict[str, str], dict[str, str]],
    peers: tuple[_SlowCreekPeer, _SlowCreekPeer],
) -> tuple[httpx.Response, httpx.Response]:
    """Submit both writes and prove their accepted jobs are still in flight."""
    journal_headers, import_headers = headers
    started = time.monotonic()
    responses = await asyncio.gather(
        client.post(
            "/journal/",
            json={"message": _JOURNAL_TEXT, "classification": "public"},
            headers=journal_headers,
        ),
        client.post(
            "/corpus/import",
            json={
                "filename": "community-notes.md",
                "content_base64": base64.b64encode(_DOCUMENT_TEXT.encode()).decode(),
                "classification": "personal",
            },
            headers=import_headers,
        ),
    )
    assert time.monotonic() - started < _CLASSIFICATION_SECONDS
    assert all(peer.classification_elapsed is None for peer in peers)
    return responses


def _import_body(filename: str, text: str) -> dict[str, str]:
    """A ``POST /corpus/import`` body carrying ``text`` as a personal document."""
    return {
        "filename": filename,
        "content_base64": base64.b64encode(text.encode()).decode(),
        "classification": "personal",
    }


@pytest.mark.asyncio
@pytest.mark.integration
async def test_a_late_imported_fragment_gets_a_serial_follow_up_over_live_http(
    concurrent_async_client: httpx.AsyncClient,  # noqa: ARG001 - provisions the live app DB
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A second HTTP write missed by Creek's snapshot is classified by one follow-up.

    Driven by two document imports: since #3859 a journal save starts no
    pipeline stage, so the import is the write that still climbs the ladder.
    """
    monkeypatch.setattr(pipeline, "_DEEP_RUN_BUDGET_SECONDS", 0.5)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_JOB_POLL_INITIAL_SECONDS", 0.005)
    monkeypatch.setattr(pipeline, "_JOB_POLL_MAX_SECONDS", 0.02)
    monkeypatch.setattr(pipeline, "_RETRY_INITIAL_SECONDS", 0.001)
    monkeypatch.setattr(pipeline, "_LOST_JOB_COOLDOWN_INITIAL_SECONDS", 0.001)
    classification_release = asyncio.Event()
    peer = _SlowCreekPeer(classification_release=classification_release)

    async with (
        _serve_tcp(app) as adepthood_url,
        _serve_tcp(peer.app) as creek_url,
        httpx.AsyncClient() as creek_http,
    ):
        vault = HttpCreekVaultClient(creek_url, _API_KEY, http_client=creek_http)
        await vault.handshake()

        async with httpx.AsyncClient(base_url=adepthood_url, timeout=5) as client:
            email, headers = await _signup(client, "live-follow-up-writer")
            ids = await _user_ids(concurrent_session_factory, (email, email))

            async def _vault_for_user(
                current_user: Annotated[int, Depends(get_current_user)],
            ) -> CreekVaultPipelineClient:
                assert current_user == ids[email]
                return vault

            app.dependency_overrides[get_creek_vault_client] = _vault_for_user
            try:
                first = await client.post(
                    "/corpus/import", json=_import_body("first.md", _JOURNAL_TEXT), headers=headers
                )
                assert first.status_code == HTTPStatus.ACCEPTED
                assert len(peer.classification_requests) == 1
                assert len(peer.fragments) == 1

                second = await client.post(
                    "/corpus/import",
                    json=_import_body("second.md", _DOCUMENT_TEXT),
                    headers=headers,
                )
                assert second.status_code == HTTPStatus.ACCEPTED
                classification_release.set()
                await pipeline.wait_for_vault_pipeline_tasks()
            finally:
                app.dependency_overrides.pop(get_creek_vault_client, None)
                await pipeline.close_vault_pipeline_tasks()

    assert len(peer.classification_requests) == 2
    assert peer.maximum_active_classifications == 1
    assert len(peer.fragments) == 2
    assert {tuple(fragment.labels.items()) for fragment in peer.fragments.values()} == {
        (("frequency.primary", "F6"), ("wavelength.phase", "rising"))
    }
    rows = await _pipeline_rows(concurrent_session_factory, {ids[email]})
    assert [(row.stage, row.fragments_seen) for row in rows] == [
        ("classify", 1),
        ("classify", 2),
        ("temporal", 2),
        ("embeddings", 2),
        ("eddies", 2),
        ("threads", 2),
    ]
    assert rows[0].follow_up_trigger == VaultPipelineTrigger.DOCUMENT_IMPORT.value
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}


@pytest.mark.asyncio
@pytest.mark.integration
async def test_slow_creek_jobs_converge_an_import_while_a_journal_save_starts_none(
    concurrent_async_client: httpx.AsyncClient,  # noqa: ARG001 - provisions the live app DB
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Both writes answer at once; the import's real ten-second job lands later.

    The import's peer answers its accepted classification only after the
    foreground clock has expired, so it crosses the #2933 window every run: a
    clock that cancelled the submit would lose the job and classify twice. The
    journal save beside it replicates and asks its vault for no pass (#3859).
    """
    monkeypatch.setattr(pipeline, "_JOURNAL_RUN_BUDGET_SECONDS", _FOREGROUND_BUDGET_SECONDS)
    monkeypatch.setattr(pipeline, "_DEEP_RUN_BUDGET_SECONDS", _FOREGROUND_BUDGET_SECONDS)
    monkeypatch.setattr(pipeline, "_LEAST_WORTH_STARTING_SECONDS", 0.05)
    monkeypatch.setattr(pipeline, "_JOB_POLL_MAX_SECONDS", 1.0)
    journal_peer = _SlowCreekPeer(accepted_answer_hold=_ACCEPTED_ANSWER_HOLD_SECONDS)
    import_peer = _SlowCreekPeer(accepted_answer_hold=_ACCEPTED_ANSWER_HOLD_SECONDS)

    async with (
        _serve_tcp(app) as adepthood_url,
        _serve_tcp(journal_peer.app) as journal_url,
        _serve_tcp(import_peer.app) as import_url,
        httpx.AsyncClient() as journal_http,
        httpx.AsyncClient() as import_http,
    ):
        journal_vault = HttpCreekVaultClient(journal_url, _API_KEY, http_client=journal_http)
        import_vault = HttpCreekVaultClient(import_url, _API_KEY, http_client=import_http)
        await asyncio.gather(journal_vault.handshake(), import_vault.handshake())

        async with httpx.AsyncClient(base_url=adepthood_url, timeout=30) as client:
            journal_email, journal_headers = await _signup(client, "live-journal-writer")
            import_email, import_headers = await _signup(client, "live-document-importer")
            ids = await _user_ids(concurrent_session_factory, (journal_email, import_email))
            clients: dict[int, CreekVaultPipelineClient] = {
                ids[journal_email]: journal_vault,
                ids[import_email]: import_vault,
            }

            async def _vault_for_user(
                current_user: Annotated[int, Depends(get_current_user)],
            ) -> CreekVaultPipelineClient:
                return clients[current_user]

            app.dependency_overrides[get_creek_vault_client] = _vault_for_user
            try:
                journal_response, import_response = await _submit_writes_while_jobs_continue(
                    client,
                    (journal_headers, import_headers),
                    (journal_peer, import_peer),
                )
                await pipeline.wait_for_vault_pipeline_tasks()
            finally:
                app.dependency_overrides.pop(get_creek_vault_client, None)
                await pipeline.close_vault_pipeline_tasks()

    assert journal_response.status_code == HTTPStatus.CREATED
    assert import_response.status_code == HTTPStatus.ACCEPTED
    # A journal save starts no pipeline stage (#3859): its vault is only written.
    assert journal_peer.classification_elapsed is None
    assert journal_peer.classification_requests == []
    assert journal_peer.link_methods == []
    assert import_peer.classification_elapsed is not None
    assert import_peer.classification_elapsed > 10
    assert import_peer.classification_requests == [{"method": "llm"}]
    assert import_peer.link_methods == ["temporal", "embeddings", "eddies", "threads"]

    journal_fragment = next(iter(journal_peer.fragments.values()))
    import_fragment = next(iter(import_peer.fragments.values()))
    assert journal_fragment.tier == "open"
    assert import_fragment.tier == "personal"
    assert journal_fragment.labels == {}
    assert import_fragment.labels == {
        "frequency.primary": "F6",
        "wavelength.phase": "rising",
    }

    rows = await _pipeline_rows(concurrent_session_factory, set(clients))
    journal_rows = [row for row in rows if row.user_id == ids[journal_email]]
    import_rows = [row for row in rows if row.user_id == ids[import_email]]
    assert journal_rows == []
    assert [row.stage for row in import_rows] == [
        "classify",
        "temporal",
        "embeddings",
        "eddies",
        "threads",
    ]
    assert {row.outcome for row in rows} == {VaultPipelineOutcome.COMPLETED}
    assert {(row.fragments_seen, row.fragments_touched) for row in rows} == {(1, 1)}


async def _idle_asgi_app(scope: Scope, receive: Receive, send: Send) -> None:
    """An ASGI app with nothing to serve: these tests only start and stop the server."""


def _silent_loggers() -> list[logging.Logger]:
    """Every non-propagating logger, which pytest's ``catching_logs`` attaches to.

    pytest attaches its capture handlers (``caplog``'s among them) to the root
    logger *and* to each logger that does not propagate, at every test phase.
    """
    return [
        logger
        for logger in logging.Logger.manager.loggerDict.values()
        if isinstance(logger, logging.Logger) and not logger.propagate
    ]


@pytest.mark.asyncio
async def test_the_live_server_leaves_a_later_capture_handler_unhardened() -> None:
    """#3350: a capture handler attached after the server stops keeps its formatter.

    uvicorn's default ``log_config`` left ``uvicorn`` non-propagating, so pytest
    went on attaching ``caplog``'s handler to it for the rest of the session,
    and the next ``configure_logging()`` hardened that handler. Its content-free
    formatter works on a copy, so ``caplog`` records then lacked ``.message``.
    """
    async with _serve_tcp(_idle_asgi_app):
        pass
    probe = logging.Handler()
    probe_formatter = logging.Formatter()
    probe.setFormatter(probe_formatter)
    attached = _silent_loggers()
    for logger in attached:
        logger.addHandler(probe)
    access = logging.getLogger("uvicorn.access")
    access_disabled = access.disabled
    remove_app_log_handlers_for_tests()
    try:
        configure_logging(stream=io.StringIO())
    finally:
        for logger in attached:
            logger.removeHandler(probe)
        access.disabled = access_disabled
        remove_app_log_handlers_for_tests()
    assert probe.formatter is probe_formatter


def _uvicorn_logger_state() -> dict[str, tuple[int, bool, bool, tuple[logging.Handler, ...]]]:
    """Each uvicorn logger's level, propagation, disabled flag and handlers."""
    loggers = {name: logging.getLogger(name) for name in _UVICORN_LOGGERS}
    return {
        name: (logger.level, logger.propagate, logger.disabled, tuple(logger.handlers))
        for name, logger in loggers.items()
    }


@pytest.mark.asyncio
async def test_the_live_server_restores_the_uvicorn_loggers() -> None:
    """The server's ``log_level`` must not outlive it on uvicorn's loggers."""
    before = _uvicorn_logger_state()
    async with _serve_tcp(_idle_asgi_app):
        pass
    assert _uvicorn_logger_state() == before
