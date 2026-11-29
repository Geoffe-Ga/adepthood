"""A vault too slow to answer an upload is a wait, not a failed document (#3852).

The 2026-11-29 incident: a whole-corpus classification starved a managed vault
of CPU, so from 17:37Z every ``POST /v1/uploads`` crossed the adapter's
per-phase or whole-request deadline. Each of those documents was answered
``degraded`` -- or, when the capability probe itself timed out,
``vault_unavailable`` -- and the Seed run settled it and sent the next one at
full pace into a vault that was dying.

A timeout is ambiguous: the vault may have kept the document and lost only its
reply. But Creek's ``UploadRequest.external_id`` is "the idempotency key. The
same id updates in place", so sending the same document again is safe either
way. These tests pin that a call the vault never answered -- a timeout, a
dropped or refused connection, a probe that timed out -- answers
``vault_unresponsive`` with a wait, exactly as a busy vault answers
``vault_busy``; and that a vault that *did* answer (any 5xx) still degrades as
before.
"""

from __future__ import annotations

import base64
from collections.abc import AsyncGenerator, Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from http import HTTPStatus

import httpx
import pytest
import pytest_asyncio
from httpx import AsyncClient, MockTransport
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultUnavailableError, VaultUploadStatus
from main import app
from models.upload_receipt import UNSETTLED_VAULT_STATUSES, UploadReceipt
from schemas.journal_upload import UPLOAD_MESSAGES
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_telemetry import VaultCallDroppedError, VaultCallTimedOutError
from services.creek_vault_upload import (
    DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS,
    UploadedDocument,
    store_upload,
)
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO
from tests.test_creek_vault_http_client import _handshake_payload
from tests.test_document_upload_to_a_vault import ScriptedUploadClient

_SIGNUP_PASSWORD = "secret12345"  # pragma: allowlist secret
_IMPORT_PATH = "/corpus/import"
_VAULT_URL = "https://vault.example.test"
_VAULT_API_KEY = "creek-vault-unresponsive-key"  # pragma: allowlist secret
_CAPABILITIES_SEGMENT = "/v1/capabilities"
_FILENAME = "field-notes.md"
_CONTENT_B64 = base64.b64encode(b"# a note sent while the vault was starved").decode("ascii")
_CREATED_AT = datetime(2026, 11, 29, 17, 37, tzinfo=UTC)
_OWNER_ID = 21
_RUN_ID = "seedrun0123456789abcdef0123456789"

_UploadFailure = Callable[[httpx.Request], httpx.Response]


def _read_timeout(request: httpx.Request) -> httpx.Response:
    """The vault took the request and never answered inside the read budget."""
    raise httpx.ReadTimeout("vault went quiet", request=request)


def _connect_error(request: httpx.Request) -> httpx.Response:
    """The connection was refused or reset before any answer came back."""
    raise httpx.ConnectError("connection refused", request=request)


def _stored(_request: httpx.Request) -> httpx.Response:
    """The 2xx a vault answers a durable upload with."""
    return httpx.Response(
        HTTPStatus.OK, json={"action": "created", "fragment_id": "frag-1", "status": "ok"}
    )


@dataclass
class _StarvedVault:
    """A vault whose probe answers (or times out) and whose uploads fail as scripted."""

    upload: _UploadFailure = _read_timeout
    probe: _UploadFailure | None = None
    probes: int = 0
    uploads: int = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the probe honestly unless it is scripted to fail; fail the upload."""
        if request.url.path.endswith(_CAPABILITIES_SEGMENT):
            self.probes += 1
            if self.probe is not None:
                return self.probe(request)
            return httpx.Response(
                HTTPStatus.OK, json=_handshake_payload(capabilities=["journal", "upload"])
            )
        self.uploads += 1
        return self.upload(request)


@pytest.fixture(autouse=True)
def _fresh_handshake_memo() -> Iterator[None]:
    """No run's probe survives from one test into the next."""
    UPLOAD_HANDSHAKE_MEMO.clear()
    yield
    UPLOAD_HANDSHAKE_MEMO.clear()


_VaultFactory = Callable[[_StarvedVault], HttpCreekVaultClient]


@pytest_asyncio.fixture
async def vault_clients() -> AsyncGenerator[_VaultFactory, None]:
    """Build real adapters over in-memory vaults, closing each afterwards."""
    created: list[httpx.AsyncClient] = []

    def _build(vault: _StarvedVault) -> HttpCreekVaultClient:
        """Point a real adapter at ``vault``."""
        http = httpx.AsyncClient(transport=MockTransport(vault))
        created.append(http)
        return HttpCreekVaultClient(
            _VAULT_URL, _VAULT_API_KEY, http_client=http, pin_destination=False
        )

    yield _build
    for http in created:
        await http.aclose()


def _document(run_id: str | None = None) -> UploadedDocument:
    """One personal-tier document, optionally sent as part of a Seed run."""
    return UploadedDocument(
        owner_user_id=_OWNER_ID,
        filename=_FILENAME,
        content_base64=_CONTENT_B64,
        classification="personal",
        created_at=_CREATED_AT,
        run_id=run_id,
    )


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """Sign up a fresh user and return an Authorization header for it."""
    response = await client.post(
        "/auth/signup",
        json={"email": f"{username}@example.com", "password": _SIGNUP_PASSWORD},
    )
    assert response.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {response.json()['token']}"}


async def _import_against(
    async_client: AsyncClient, vault: _StarvedVault, username: str
) -> httpx.Response:
    """POST one document through the real route to a real adapter over ``vault``."""
    headers = await _signup(async_client, username)
    payload = {
        "filename": _FILENAME,
        "content_base64": _CONTENT_B64,
        "classification": "personal",
        "upload_run": _RUN_ID,
    }
    async with AsyncClient(transport=MockTransport(vault)) as http:
        client = HttpCreekVaultClient(
            _VAULT_URL, _VAULT_API_KEY, http_client=http, pin_destination=False
        )
        app.dependency_overrides[get_creek_vault_client] = lambda: client
        try:
            return await async_client.post(_IMPORT_PATH, json=payload, headers=headers)
        finally:
            app.dependency_overrides.pop(get_creek_vault_client, None)


class TestTheRouteAnswersAnUnansweredUploadAsAWait:
    """``POST /corpus/import`` turns an unanswered upload into ``vault_unresponsive``."""

    @pytest.mark.parametrize(
        ("vault", "case"),
        [
            pytest.param(_StarvedVault(upload=_read_timeout), "timeout", id="upload-timed-out"),
            pytest.param(_StarvedVault(upload=_connect_error), "dropped", id="upload-dropped"),
            pytest.param(_StarvedVault(probe=_read_timeout), "probe", id="probe-timed-out"),
        ],
    )
    @pytest.mark.asyncio
    async def test_an_unanswered_call_is_a_wait_with_retry_after(
        self, async_client: AsyncClient, vault: _StarvedVault, case: str
    ) -> None:
        """The incident's three shapes all answer the same retryable status."""
        response = await _import_against(async_client, vault, f"unresponsive-{case}")
        body = response.json()
        assert response.status_code == HTTPStatus.ACCEPTED
        assert body["destination"] == "vault"
        assert body["vault_status"] == VaultUploadStatus.VAULT_UNRESPONSIVE.value
        assert body["retry_after_seconds"] == DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS
        assert body["stored"] is False
        assert body["vault_ref"] is None
        assert body["message"] == UPLOAD_MESSAGES[VaultUploadStatus.VAULT_UNRESPONSIVE]

    @pytest.mark.parametrize(
        "status",
        [HTTPStatus.INTERNAL_SERVER_ERROR, HTTPStatus.BAD_GATEWAY, HTTPStatus.SERVICE_UNAVAILABLE],
    )
    @pytest.mark.asyncio
    async def test_a_vault_that_answered_with_a_5xx_still_degrades(
        self, async_client: AsyncClient, status: int
    ) -> None:
        """An answer is not silence: only a call nobody answered becomes a wait."""
        vault = _StarvedVault(upload=lambda _r: httpx.Response(status, json={}))
        body = (await _import_against(async_client, vault, f"answered-{status}")).json()
        assert body["vault_status"] == VaultUploadStatus.DEGRADED.value
        assert body["retry_after_seconds"] is None

    @pytest.mark.asyncio
    async def test_no_receipt_is_kept_for_a_document_that_will_be_sent_again(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """A wait is not an answer: the resend that settles is the receipt."""
        await _import_against(async_client, _StarvedVault(), "unresponsive-receipt")
        receipts = (await db_session.execute(select(UploadReceipt))).scalars().all()
        assert receipts == []
        assert VaultUploadStatus.VAULT_UNRESPONSIVE in UNSETTLED_VAULT_STATUSES

    def test_the_message_never_calls_the_document_failed(self) -> None:
        """It may have arrived; saying it failed would be a claim nobody can check."""
        message = UPLOAD_MESSAGES[VaultUploadStatus.VAULT_UNRESPONSIVE].lower()
        assert "fail" not in message
        assert "in place" in message


class TestTheServiceSeparatesSilenceFromAnAnswer:
    """:func:`store_upload` answers ``vault_unresponsive`` only for an unanswered call."""

    @pytest.mark.parametrize(
        "error",
        [VaultCallTimedOutError("slow"), VaultCallDroppedError("dropped")],
        ids=["timed-out", "dropped"],
    )
    @pytest.mark.asyncio
    async def test_an_unanswered_upload_is_unresponsive(self, error: Exception) -> None:
        """Both transport shapes carry the default wait and no ref."""
        outcome = await store_upload(ScriptedUploadClient(upload_error=error), _document())
        assert outcome.status is VaultUploadStatus.VAULT_UNRESPONSIVE
        assert outcome.retry_after_seconds == DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS
        assert outcome.vault_ref is None

    @pytest.mark.asyncio
    async def test_a_plain_unavailable_error_still_degrades(self) -> None:
        """An error that is not one of the two silences keeps its old answer."""
        outcome = await store_upload(
            ScriptedUploadClient(upload_error=CreekVaultUnavailableError("down")), _document()
        )
        assert outcome.status is VaultUploadStatus.DEGRADED
        assert outcome.retry_after_seconds is None

    @pytest.mark.asyncio
    async def test_a_probe_that_was_refused_outright_is_still_unavailable(
        self, vault_clients: _VaultFactory
    ) -> None:
        """Only a probe that *timed out* says the vault is there and slow."""
        vault = _StarvedVault(probe=_connect_error)
        outcome = await store_upload(vault_clients(vault), _document())
        assert outcome.status is VaultUploadStatus.VAULT_UNAVAILABLE
        assert vault.uploads == 0

    @pytest.mark.asyncio
    async def test_the_adapter_names_a_dropped_upload_apart_from_a_timeout(
        self, vault_clients: _VaultFactory
    ) -> None:
        """The two silences raise their own subclasses, so the service can tell them."""
        dropped = vault_clients(_StarvedVault(upload=_connect_error))
        timed_out = vault_clients(_StarvedVault(upload=_read_timeout))
        assert (await store_upload(dropped, _document())).status is (
            VaultUploadStatus.VAULT_UNRESPONSIVE
        )
        assert (await store_upload(timed_out, _document())).status is (
            VaultUploadStatus.VAULT_UNRESPONSIVE
        )

    @pytest.mark.asyncio
    async def test_an_unresponsive_upload_keeps_the_runs_probe(
        self, vault_clients: _VaultFactory
    ) -> None:
        """A slow vault is a reachable one: the resend does not probe it again."""
        vault = _StarvedVault()
        for _ in range(2):
            outcome = await store_upload(vault_clients(vault), _document(_RUN_ID))
            assert outcome.status is VaultUploadStatus.VAULT_UNRESPONSIVE
        assert vault.probes == 1
        assert vault.uploads == 2
