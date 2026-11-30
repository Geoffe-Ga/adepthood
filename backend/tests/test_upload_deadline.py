"""An upload waits as long as a throttled vault takes to ingest one split part (#3858).

The live symptom, 2026-11-29 22:09Z. A Seed run sent
``chatgpt-history.part-0001.zip``, one of the 29 parts ``splitSeedExport.ts``
made. The vault was a shared-cpu-1x Machine on its 6.25% baseline, and it was
still ingesting that part minutes later while holding the content lock.
Adepthood had given up at ten seconds. The resend waited about eleven seconds
for the lock and then answered ``503 temporarily_unavailable`` with
``Retry-After``. That answer came 1.2 s after Adepthood had already stopped
listening, so it read as ``vault_unresponsive`` again. The run cycled
"catching up" and never landed anything.

The cause was the transport, not the service. ``_post_document`` departed on
the standing call, so the pooled client's ``read`` phase,
:data:`_VAULT_TIMEOUT_SECONDS`, capped every upload at ten seconds from request
to first byte. #3493 found and fixed this for reflections and letters. Creek
runs an upload write to completion past its own server deadline
(``write_off_loop``), so the caller is meant to wait for the true answer.

``MockTransport`` enforces no timeouts. These tests therefore model the vault
as one that answers after ``answers_after`` seconds. If the call's ``read``
budget or its whole-request ``asyncio`` deadline is shorter than that, the
model raises the timeout that clock would have raised. Both clocks are checked,
because widening only one of them is the bug #3493 documented.
"""

from __future__ import annotations

import asyncio
import base64
import re
import types
from collections.abc import AsyncGenerator, Callable, Iterator
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from httpx import MockTransport

from domain.creek_vault import VaultUploadStatus
from services import creek_vault_client
from services.creek_vault_client import (
    _UPLOAD_DEADLINE_SECONDS,
    _VAULT_HTTP_TIMEOUT,
    _VAULT_TIMEOUT_SECONDS,
    _VAULT_TOTAL_DEADLINE_SECONDS,
    HttpCreekVaultClient,
)
from services.creek_vault_upload import UploadedDocument, store_upload
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO
from tests.test_creek_vault_http_client import _handshake_payload

_VAULT_URL = "https://vault.example.test"
_VAULT_API_KEY = "creek-vault-deadline-key"  # pragma: allowlist secret
_CAPABILITIES_SEGMENT = "/v1/capabilities"
_UPLOADS_SEGMENT = "/v1/uploads"
_CREATED_AT = datetime(2026, 11, 29, 22, 9, tzinfo=UTC)
_OWNER_ID = 34
_RUN_ID = "seedrun0123456789abcdef0123456789"

#: When the resend's busy answer arrived in the incident: about 11 s waiting
#: for the content lock, then the refusal.
_LOCK_WAIT_THEN_BUSY_SECONDS = 11.2
#: How long the vault was still ingesting the first send: "minutes later". Four
#: minutes is inside the deadline, and is the claim that a long ingest which
#: succeeds is reported as landed.
_LONG_INGEST_SECONDS = 240.0
#: The frontend module that mirrors the deadline, so its request timeout can sit above it.
_FRONTEND_API = Path(__file__).resolve().parents[2] / "frontend" / "src" / "api" / "index.ts"
_MS_PER_SECOND = 1000
#: The wait Creek named on the busy refusal.
_CREEK_RETRY_AFTER = 30


def _busy(_request: httpx.Request) -> httpx.Response:
    """Creek's busy refusal: ``503 temporarily_unavailable`` with a ``Retry-After``."""
    return httpx.Response(
        HTTPStatus.SERVICE_UNAVAILABLE,
        json={
            "code": "temporarily_unavailable",
            "message": "temporarily_unavailable",
            "request_id": "req-lock",
        },
        headers={"Retry-After": str(_CREEK_RETRY_AFTER)},
    )


def _stored(_request: httpx.Request) -> httpx.Response:
    """The 2xx a vault answers a durable upload with."""
    return httpx.Response(
        HTTPStatus.OK, json={"action": "created", "fragment_id": "frag-part-1", "status": "ok"}
    )


@dataclass
class _ThrottledVault:
    """A vault that answers an upload ``answers_after`` seconds after receiving it.

    The probe always answers at once, because Creek's handshake does not take
    the content lock. The upload answers late. If either of the call's clocks
    would have fired first, it raises what that clock raises: ``ReadTimeout``
    for the transport's ``read`` phase, ``TimeoutError`` for the whole-request
    deadline.
    """

    answers_after: float
    answer: Callable[[httpx.Request], httpx.Response]
    deadlines: list[float] = field(default_factory=list)
    read_budgets: list[float | None] = field(default_factory=list)
    other_phases: list[tuple[float | None, ...]] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the probe now; answer the upload late, or time out the way the call would."""
        if request.url.path.endswith(_CAPABILITIES_SEGMENT):
            return httpx.Response(
                HTTPStatus.OK, json=_handshake_payload(capabilities=["journal", "upload"])
            )
        assert request.url.path.endswith(_UPLOADS_SEGMENT)
        read = request.extensions["timeout"]["read"]
        self.read_budgets.append(read)
        budgets = request.extensions["timeout"]
        self.other_phases.append((budgets["connect"], budgets["write"], budgets["pool"]))
        if read is not None and read < self.answers_after:
            raise httpx.ReadTimeout("read phase expired", request=request)
        if self.deadlines and self.deadlines[-1] < self.answers_after:
            raise TimeoutError
        return self.answer(request)


class _DeadlineRecordingAsyncio(types.ModuleType):
    """The ``asyncio`` module as the adapter sees it, recording each whole-request deadline."""

    def __init__(self, recorded: list[float]) -> None:
        """Delegate everything to :mod:`asyncio` and record ``timeout``'s delay."""
        super().__init__("asyncio")
        self._recorded = recorded

    def __getattr__(self, name: str) -> object:
        """Everything but ``timeout`` is the real module's."""
        return getattr(asyncio, name)

    def timeout(self, delay: float | None) -> AbstractAsyncContextManager[object]:
        """Record the deadline, then apply it for real."""
        if delay is not None:
            self._recorded.append(delay)
        return asyncio.timeout(delay)


@pytest.fixture(autouse=True)
def _fresh_handshake_memo() -> Iterator[None]:
    """No run's probe survives from one test into the next."""
    UPLOAD_HANDSHAKE_MEMO.clear()
    yield
    UPLOAD_HANDSHAKE_MEMO.clear()


_VaultFactory = Callable[[_ThrottledVault], HttpCreekVaultClient]


@pytest_asyncio.fixture
async def vault_clients(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncGenerator[_VaultFactory, None]:
    """Build real adapters over throttled vaults whose deadlines are recorded."""
    created: list[httpx.AsyncClient] = []

    def _build(vault: _ThrottledVault) -> HttpCreekVaultClient:
        """Point a real adapter at ``vault``, recording the adapter's deadlines into it."""
        monkeypatch.setattr(
            creek_vault_client, "asyncio", _DeadlineRecordingAsyncio(vault.deadlines)
        )
        http = httpx.AsyncClient(transport=MockTransport(vault), timeout=_VAULT_HTTP_TIMEOUT)
        created.append(http)
        return HttpCreekVaultClient(
            _VAULT_URL, _VAULT_API_KEY, http_client=http, pin_destination=False
        )

    yield _build
    for http in created:
        await http.aclose()


def _part() -> UploadedDocument:
    """One split part of a ChatGPT export, sent as part of a Seed run."""
    return UploadedDocument(
        owner_user_id=_OWNER_ID,
        filename="chatgpt-history.part-0001.zip",
        content_base64=base64.b64encode(b"PK\x03\x04 a split part").decode("ascii"),
        classification="personal",
        created_at=_CREATED_AT,
        run_id=_RUN_ID,
    )


class TestTheUploadDeadline:
    """The upload departs on its own deadline, on both clocks, and only the upload does."""

    def test_the_deadline_outlasts_the_vaults_lock_wait_and_a_long_ingest(self) -> None:
        """The deadline is above the incident's late busy answer and its long ingest.

        It is also well above the standing deadline. A value equal to that one
        would make the named call a no-op.
        """
        assert _UPLOAD_DEADLINE_SECONDS > _LOCK_WAIT_THEN_BUSY_SECONDS
        assert _UPLOAD_DEADLINE_SECONDS > _LONG_INGEST_SECONDS
        assert _UPLOAD_DEADLINE_SECONDS > _VAULT_TOTAL_DEADLINE_SECONDS

    def test_the_frontend_mirrors_the_deadline(self) -> None:
        """``VAULT_UPLOAD_DEADLINE_MS`` is this deadline, so the request timeout held above it is.

        If the server waits longer than the browser does, the browser abandons
        an upload the vault is still ingesting and settles it ``unconfirmed``.
        The frontend's own test holds ``UPLOAD_DOCUMENT_TIMEOUT_MS`` above the
        mirrored value. This test holds the mirror to the source.
        """
        found = re.search(
            r"export const VAULT_UPLOAD_DEADLINE_MS = ([\d_]+);", _FRONTEND_API.read_text()
        )
        assert found is not None
        assert int(found.group(1).replace("_", "")) == _UPLOAD_DEADLINE_SECONDS * _MS_PER_SECOND

    @pytest.mark.asyncio
    async def test_an_upload_runs_under_the_widened_phase_budgets(
        self, vault_clients: _VaultFactory
    ) -> None:
        """Only ``read`` moves, the ``asyncio`` deadline moves with it, and the probe stays put."""
        vault = _ThrottledVault(answers_after=0.0, answer=_stored)

        await store_upload(vault_clients(vault), _part())

        assert vault.read_budgets == [_UPLOAD_DEADLINE_SECONDS]
        assert vault.other_phases == [(_VAULT_TIMEOUT_SECONDS,) * 3]
        assert vault.deadlines[-1] == _UPLOAD_DEADLINE_SECONDS
        # The probe ran on the standing deadline, so the widening did not reach the pool.
        assert vault.deadlines[0] == _VAULT_TOTAL_DEADLINE_SECONDS


class TestALateAnswerIsHeard:
    """What the vault answers after ten seconds reaches the run as that answer."""

    @pytest.mark.asyncio
    async def test_a_busy_answer_sent_after_the_lock_wait_is_vault_busy(
        self, vault_clients: _VaultFactory
    ) -> None:
        """The incident's resend: 503 + ``Retry-After`` at 11.2 s is a busy vault, not silence."""
        vault = _ThrottledVault(answers_after=_LOCK_WAIT_THEN_BUSY_SECONDS, answer=_busy)

        outcome = await store_upload(vault_clients(vault), _part())

        assert outcome.status is VaultUploadStatus.VAULT_BUSY
        assert outcome.retry_after_seconds == _CREEK_RETRY_AFTER

    @pytest.mark.asyncio
    async def test_a_long_ingest_that_succeeds_lands(self, vault_clients: _VaultFactory) -> None:
        """The first send, still ingesting minutes later, is accepted when it finishes."""
        vault = _ThrottledVault(answers_after=_LONG_INGEST_SECONDS, answer=_stored)

        outcome = await store_upload(vault_clients(vault), _part())

        assert outcome.status is VaultUploadStatus.ACCEPTED
        assert outcome.vault_ref is not None

    @pytest.mark.asyncio
    async def test_an_ingest_past_the_deadline_is_still_a_wait(
        self, vault_clients: _VaultFactory
    ) -> None:
        """The deadline is a bound: past it, the upload is unresponsive and sent again."""
        vault = _ThrottledVault(answers_after=_UPLOAD_DEADLINE_SECONDS + 1, answer=_stored)

        outcome = await store_upload(vault_clients(vault), _part())

        assert outcome.status is VaultUploadStatus.VAULT_UNRESPONSIVE
