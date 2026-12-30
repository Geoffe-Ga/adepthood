"""``GET /vault/pipeline``: did my files land, and what has run over them (#3775).

The "Your vault" dashboard (#3776) reads three things in one owner-only call:
adepthood's own receipts for the documents the account sent to its vault, the
ontologization passes adepthood drove on it, and Creek's own 0.34
``GET /v1/pipeline/status`` re-projected onto adepthood's types. Each test
drives the real route; Creek's half is a real
:class:`~services.creek_vault_client.HttpCreekVaultClient` whose only transport
is a scripted Creek, so the strict parse and the projection run together.

Pinned here:

* **Receipts are written at import time**, for every vault import that
  settled, with names and refs only -- never for an Intimate document, which
  never leaves adepthood, and never for an account with no vault.
* **The account's own rows only**, newest first, receipts paged with
  ``?before=`` and stage runs capped at fifty.
* **Creek never turns the page into an error.** An outage is ``vault: null``
  with ``vault_unreachable: true``; a vault on an image older than 0.34 is
  ``update_needed`` -- asked nothing if its handshake says so, and degraded the
  same way if it answers ``409 incompatible_version`` or ``404`` anyway.
* **Read-only.** No stage is started by the read.
* **Whole-corpus totals (#3795).** ``totals.sent`` counts every receipt of the
  account by outcome, whatever page was asked for and whether or not the vault
  answers. ``vault.stage_totals`` is Creek's 0.37 count of documents per stage,
  asked for only from a vault that lists 0.37 and ``null`` from an earlier one.
"""

from __future__ import annotations

import base64
import json
import logging
from collections.abc import AsyncGenerator, Callable, Mapping
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import pytest
import pytest_asyncio
from httpx import AsyncClient, Response
from sqlalchemy import insert, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient, VaultPipelineStage
from domain.vault_model_only import PRAXIS_BY_MODEL_SINCE_MINOR
from main import app
from models.upload_receipt import ACCOUNT_RECEIPTS_INDEX, UploadReceipt
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_client import HttpCreekVaultClient, LocalFallbackCreekVaultClient
from services.creek_vault_departures import (
    _PIPELINE_STATUS_CALLS,
    _VAULT_TOTAL_DEADLINE_SECONDS,
)
from services.creek_vault_upload import FolderSource, upload_external_id
from services.upload_receipts import batch_digest
from services.vault_pipeline_dashboard import sent_totals_statement
from tests.helpers.oauth import signup
from tests.helpers.openapi_errors import declared_response_schema, live_document, response_validator
from tests.test_document_upload_to_a_vault import ScriptedUploadClient
from tests.test_upload_vault_busy import _busy_body, _BusyVault

_PIPELINE: Final = "/vault/pipeline"
_IMPORT: Final = "/corpus/import"
_SLICE: Final = Path(__file__).parent.parent / "fixtures" / "creek_pipeline_status_v034"
_BASE: Final = Path(__file__).parent.parent / "fixtures" / "creek_v1" / "examples"
_CAPABILITIES_PATH: Final = "/v1/capabilities"
_STATUS_PATH: Final = "/v1/pipeline/status"
_STATUS_MINOR: Final = "0.34"
_TOTALLED_SLICE: Final = Path(__file__).parent.parent / "fixtures" / "creek_pipeline_status_v037"
_TOTALS_MINOR: Final = "0.37"
#: The corpus of Creek's published 0.37 success cell, and its embedded share.
_PUBLISHED_DOCUMENTS: Final = 1240
_PUBLISHED_EMBEDDED: Final = 900
_STAGE_COUNT: Final = 6
#: What an account that sent nothing has sent: every outcome, at zero.
_NOTHING_SENT: Final = {
    "accepted": 0,
    "vault_unavailable": 0,
    "capability_unsupported": 0,
    "degraded": 0,
    "unsupported_source": 0,
}
#: How many fragments an arranged classification marked for praxis (#3814).
_PRAXIS_MARKED = 9
_STAGE_RUN_CAP: Final = 50
_RECEIPT_PAGE: Final = 100
_FILENAME: Final = "on-attention.html"
_VAULT_URL: Final = "https://vault.example.test"
_VAULT_API_KEY: Final = "creek-pipeline-receipt-key"  # pragma: allowlist secret
_PAGE_OF_TWO: Final = 2
_EDDIES_EMITTED: Final = 9
#: Two documents sent twice each.
_REIMPORTED_RECEIPTS: Final = 4
#: 10,000 receipts: 4,000 documents sent twice (degraded, then accepted) and
#: 2,000 sent once and left degraded.
_LARGE_RESENT: Final = 4000
_LARGE_ONCE: Final = 2000
_RESENT_ATTEMPTS: Final = ("degraded", "accepted")
_LARGE_RECEIPTS: Final = 10_000
#: Two accounts' receipts written alternately, five of each.
_INTERLEAVED: Final = 5
_DOCUMENT: Final = base64.b64encode(b"<p>a page about attention</p>").decode("ascii")


def _read(path: Path) -> dict[str, Any]:
    """One vendored JSON document."""
    document: dict[str, Any] = json.loads(path.read_bytes())
    return document


def _status_answer() -> dict[str, Any]:
    """Creek's published success answer."""
    return _read(_SLICE / "pipeline-status" / "success.json")


class _Creek:
    """A scripted Creek: a handshake, then one answer for the status read."""

    def __init__(
        self,
        body: object = None,
        *,
        status: int = HTTPStatus.OK,
        handshake: Mapping[str, object] | None = None,
        transport_error: Callable[[httpx.Request], Exception] | None = None,
        status_error: Callable[[httpx.Request], Exception] | None = None,
    ) -> None:
        """Script the status answer and, optionally, the handshake."""
        self.body = _status_answer() if body is None else body
        self.status = status
        self.handshake = (
            _read(_SLICE / "examples" / "capabilities" / "success.json")
            if handshake is None
            else handshake
        )
        self.transport_error = transport_error
        self.status_error = status_error
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Record and answer one request."""
        self.requests.append(request)
        if self.transport_error is not None:
            raise self.transport_error(request)
        if request.url.path == _CAPABILITIES_PATH:
            return httpx.Response(HTTPStatus.OK, json=self.handshake)
        if self.status_error is not None:
            raise self.status_error(request)
        return httpx.Response(self.status, json=self.body)

    def status_calls(self) -> list[httpx.Request]:
        """Every request that reached the status route."""
        return [r for r in self.requests if r.url.path == _STATUS_PATH]

    def non_reads(self) -> list[httpx.Request]:
        """Every request that was not a ``GET``: a read must start nothing."""
        return [r for r in self.requests if r.method != "GET"]


@pytest_asyncio.fixture
async def serve() -> AsyncGenerator[Callable[[_Creek], None], None]:
    """Make every request's vault an adapter over the given scripted Creek."""

    def _install(creek: _Creek) -> None:
        def _client() -> CreekVaultPipelineClient:
            return HttpCreekVaultClient(
                "https://vault.example.test",
                "pipeline-route-key",  # pragma: allowlist secret
                http_client=httpx.AsyncClient(transport=httpx.MockTransport(creek)),
            )

        app.dependency_overrides[get_creek_vault_client] = _client

    yield _install
    app.dependency_overrides.pop(get_creek_vault_client, None)


def _validate(response: Response) -> None:
    """Hold a live body to the schema the published document declares for it."""
    document = live_document()
    schema = declared_response_schema(document, "get", _PIPELINE, response.status_code)
    response_validator(document, schema).validate(response.json())


async def _receipt(
    db_session: AsyncSession,
    user_id: int,
    filename: str,
    *,
    created_at: datetime | None = None,
    vault_status: str = "accepted",
) -> UploadReceipt:
    """Persist one receipt for ``user_id``."""
    receipt = UploadReceipt(
        user_id=user_id,
        filename=filename,
        batch=None,
        external_id=upload_external_id(user_id, filename),
        vault_ref=f"frag-{filename}" if vault_status == "accepted" else None,
        destination="vault",
        vault_status=vault_status,
        created_at=created_at or datetime.now(UTC),
    )
    db_session.add(receipt)
    await db_session.commit()
    await db_session.refresh(receipt)
    return receipt


async def _run(
    db_session: AsyncSession,
    user_id: int,
    stage: VaultPipelineStage,
    *,
    trigger: str | None = "document_import",
    touched: int = 0,
) -> None:
    """Persist one finished stage run for ``user_id``."""
    db_session.add(
        VaultPipelineRun(
            user_id=user_id,
            stage=stage.value,
            outcome=VaultPipelineOutcome.COMPLETED.value,
            trigger=trigger,
            fragments_seen=touched,
            fragments_touched=touched,
            fragments_lost=0,
        )
    )
    await db_session.commit()


def _matching_document(user_id: int, filename: str) -> dict[str, Any]:
    """Creek's success answer, its one document re-addressed to this account's upload."""
    body = _status_answer()
    body["documents"][0]["external_id"] = upload_external_id(user_id, filename)
    return body


# --- the shape --------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_whole_answer_joins_receipts_runs_and_creeks_status(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """One read: the receipt lands in Creek's folder, the run, and Creek's half."""
    headers, user_id = await signup(async_client, "pipeline_whole")
    await _receipt(db_session, user_id, _FILENAME)
    await _run(db_session, user_id, VaultPipelineStage.EDDIES, touched=_EDDIES_EMITTED)
    creek = _Creek(_matching_document(user_id, _FILENAME))
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    body = response.json()
    assert body["vault_status"] == "ok"
    assert body["vault_unreachable"] is False
    (upload,) = body["recent_uploads"]
    assert upload["filename"] == _FILENAME
    assert upload["landed_in"] == "01-Fragments/Writing/Substack"
    assert upload["vault_status"] == "accepted"
    assert upload["destination"] == "vault"
    assert upload["vault_ref"] == f"frag-{_FILENAME}"
    assert body["next_before"] is None
    (run,) = body["stage_runs"]
    assert run["trigger"] == "document_import"
    assert run["stage"] == "eddies"
    assert run["emitted"] == _EDDIES_EMITTED
    vault = body["vault"]
    assert set(vault) == {"folders", "documents", "documents_withheld", "jobs", "stage_totals"}
    assert vault["stage_totals"] is None
    assert body["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1}}
    praxis = next(f for f in vault["folders"] if f["path"] == "04-Praxis/Daily")
    assert praxis == {
        "path": "04-Praxis/Daily",
        "count": 0,
        "last_written_at": None,
        "writer": "classify.praxis",
        "writer_reason": None,
    }
    (document,) = vault["documents"]
    assert document["landed_in"] == "01-Fragments/Writing/Substack"
    assert [stage["stage"] for stage in document["stages"]][-1] == "linked:eddies"
    assert vault["documents_withheld"] == 1
    (job,) = vault["jobs"]
    assert job["state"] == "running"
    assert "job_id" not in job
    assert "external_id" not in document
    assert "on-attention.md" not in response.text
    (status_call,) = creek.status_calls()
    assert status_call.headers["X-Creek-Contract-Version"] == _STATUS_MINOR
    assert creek.non_reads() == []


@pytest.mark.asyncio
async def test_an_account_with_no_vault_is_not_connected_and_asks_nothing(
    async_client: AsyncClient,
) -> None:
    """The local fallback stands in front of no vault, so Creek's half is ``not_connected``."""
    headers, _user_id = await signup(async_client, "pipeline_no_vault")
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    try:
        response = await async_client.get(_PIPELINE, headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["vault"] is None
    assert body["vault_status"] == "not_connected"
    assert body["vault_unreachable"] is False
    assert body["recent_uploads"] == []
    assert body["stage_runs"] == []


# --- degrading --------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_unreachable_vault_is_vault_null_and_unreachable_never_a_5xx(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """A Creek outage leaves the receipts and runs readable, and says the vault is out."""
    headers, user_id = await signup(async_client, "pipeline_outage")
    await _receipt(db_session, user_id, _FILENAME)

    def _down(request: httpx.Request) -> Exception:
        return httpx.ConnectError("synthetic outage", request=request)

    serve(_Creek(transport_error=_down))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    body = response.json()
    assert body["vault"] is None
    assert body["vault_unreachable"] is True
    assert body["vault_status"] == "unreachable"
    (upload,) = body["recent_uploads"]
    assert upload["landed_in"] is None


@pytest.mark.asyncio
async def test_a_vault_that_answers_503_is_unreachable(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Creek's own ``503 unavailable`` -- a vault it cannot list -- is the outage case."""
    headers, _user_id = await signup(async_client, "pipeline_503")
    body = _read(_SLICE / "examples" / "pipeline" / "unavailable-service.json")
    serve(_Creek(body, status=HTTPStatus.SERVICE_UNAVAILABLE))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.json()["vault_status"] == "unreachable"
    assert response.json()["vault_unreachable"] is True
    assert response.json()["vault_waking"] is False


@pytest.mark.asyncio
async def test_a_handshake_that_runs_out_of_time_is_a_vault_waking_up(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A managed vault that stopped while idle boots for ~40 s, past the 10 s handshake.

    The probe ran out of time rather than being refused, so the answer says the
    vault is waking (``vault_waking``) -- still the outage case, so an older
    client reads it as before -- and the dashboard can read again on its own.
    """
    headers, _user_id = await signup(async_client, "pipeline_waking")

    def _booting(request: httpx.Request) -> Exception:
        return httpx.ReadTimeout("synthetic cold boot", request=request)

    serve(_Creek(transport_error=_booting))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    body = response.json()
    assert (body["vault_status"], body["vault_unreachable"], body["vault_waking"]) == (
        "unreachable",
        True,
        True,
    )


@pytest.mark.asyncio
async def test_a_refused_connection_is_not_a_vault_waking_up(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Nothing answered at all: that is the outage, not a boot, and is never retried as one."""
    headers, _user_id = await signup(async_client, "pipeline_refused")

    def _down(request: httpx.Request) -> Exception:
        return httpx.ConnectError("synthetic outage", request=request)

    serve(_Creek(transport_error=_down))

    body = (await async_client.get(_PIPELINE, headers=headers)).json()

    assert (body["vault_unreachable"], body["vault_waking"]) == (True, False)
    assert body["vault_answered"] is False


def _slow_read(request: httpx.Request) -> Exception:
    """The status read of a vault too slow to finish it."""
    return httpx.ReadTimeout("synthetic slow status read", request=request)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("creek", "reason"),
    [
        pytest.param(_Creek(status_error=_slow_read), "timed_out", id="timed-out"),
        pytest.param(
            _Creek({"status": "unavailable"}, status=HTTPStatus.SERVICE_UNAVAILABLE),
            "unavailable",
            id="503",
        ),
        pytest.param(_Creek({"documents": "not a list"}), "payload", id="off-schema"),
    ],
)
async def test_a_read_that_fails_after_the_vault_answered_says_it_answered(
    async_client: AsyncClient,
    serve: Callable[[_Creek], None],
    caplog: pytest.LogCaptureFixture,
    creek: _Creek,
    reason: str,
) -> None:
    """The vault is there and only its details did not come: not the same as a vault that is out.

    ``vault_unreachable`` stays ``true``, which is what an older client reads,
    and the log names the reason, so a slow vault is not mistaken for an absent
    one (#4209).
    """
    headers, _user_id = await signup(async_client, f"pipeline_answered_{reason}")
    serve(creek)

    with caplog.at_level(logging.WARNING, logger="services.creek_vault_read"):
        response = await async_client.get(_PIPELINE, headers=headers)

    _validate(response)
    body = response.json()
    assert (body["vault_status"], body["vault_unreachable"]) == ("unreachable", True)
    assert (body["vault_answered"], body["vault_waking"]) == (True, False)
    degraded = [r for r in caplog.records if r.name == "services.creek_vault_read"]
    assert [record.__dict__["reason"] for record in degraded] == [reason]


def test_the_status_read_is_given_the_whole_request_deadline() -> None:
    """A large vault on a small machine outlasts the ten-second phase budget (#4209)."""
    assert {call.deadline for call in _PIPELINE_STATUS_CALLS.values()} == {
        _VAULT_TOTAL_DEADLINE_SECONDS
    }


@pytest.mark.asyncio
async def test_an_off_schema_answer_is_unreachable_and_echoes_nothing(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """A vault adding a title to a document is refused whole; nothing of it is shown."""
    headers, _user_id = await signup(async_client, "pipeline_off_schema")
    body = _status_answer()
    body["documents"][0]["title"] = "SENTINEL a title that must not cross"
    serve(_Creek(body))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    assert response.json()["vault"] is None
    assert response.json()["vault_status"] == "unreachable"
    assert "SENTINEL" not in response.text


@pytest.mark.asyncio
async def test_a_vault_older_than_0_34_needs_an_update_and_is_never_asked(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """The deployed 0.22-era handshake lists no 0.34, so the read is not attempted."""
    headers, _user_id = await signup(async_client, "pipeline_old_vault")
    creek = _Creek(handshake=_read(_BASE / "capabilities" / "success.json"))
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["vault"] is None
    assert body["vault_status"] == "update_needed"
    assert body["vault_unreachable"] is False
    assert creek.status_calls() == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "code"),
    [(HTTPStatus.CONFLICT, "incompatible_version"), (HTTPStatus.NOT_FOUND, "not_found")],
)
async def test_a_vault_refusing_the_minor_or_the_route_needs_an_update(
    async_client: AsyncClient, serve: Callable[[_Creek], None], status: int, code: str
) -> None:
    """A vault that listed 0.34 but refuses it, or has no such route, needs an update."""
    headers, _user_id = await signup(async_client, f"pipeline_refused_{status}")
    envelope = {"code": code, "message": "synthetic", "request_id": "req-synthetic"}
    serve(_Creek(envelope, status=status))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    assert response.json()["vault_status"] == "update_needed"
    assert response.json()["vault_unreachable"] is False


# --- the account's own rows -------------------------------------------------


@pytest.mark.asyncio
async def test_receipts_are_newest_first_and_paged_with_before(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """``?limit=`` pages the receipts; ``next_before`` carries on from the last one shown."""
    headers, user_id = await signup(async_client, "pipeline_paging")
    start = datetime.now(UTC)
    for offset, name in enumerate(("first.md", "second.md", "third.md")):
        await _receipt(db_session, user_id, name, created_at=start + timedelta(seconds=offset))
    serve(_Creek())

    first = (
        await async_client.get(_PIPELINE, params={"limit": _PAGE_OF_TWO}, headers=headers)
    ).json()
    assert [u["filename"] for u in first["recent_uploads"]] == ["third.md", "second.md"]
    assert first["next_before"] == first["recent_uploads"][-1]["id"]

    rest = (
        await async_client.get(
            _PIPELINE,
            params={"limit": _PAGE_OF_TWO, "before": first["next_before"]},
            headers=headers,
        )
    ).json()
    assert [u["filename"] for u in rest["recent_uploads"]] == ["first.md"]
    assert rest["next_before"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", ["0", str(_RECEIPT_PAGE + 1)])
async def test_a_receipt_limit_outside_one_to_a_hundred_is_refused(
    async_client: AsyncClient, serve: Callable[[_Creek], None], limit: str
) -> None:
    """The receipt page is at most the last hundred."""
    headers, _user_id = await signup(async_client, f"pipeline_bad_limit_{limit}")
    serve(_Creek())
    response = await async_client.get(_PIPELINE, params={"limit": limit}, headers=headers)
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_stage_runs_are_the_last_fifty_newest_first_with_legacy_triggers(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Capped at fifty; a run recorded before triggers were reads ``trigger: null``."""
    headers, user_id = await signup(async_client, "pipeline_runs")
    await _run(db_session, user_id, VaultPipelineStage.CLASSIFY, trigger=None)
    for _ in range(_STAGE_RUN_CAP):
        await _run(db_session, user_id, VaultPipelineStage.EMBEDDINGS, trigger="journal_write")
    serve(_Creek())

    runs = (await async_client.get(_PIPELINE, headers=headers)).json()["stage_runs"]

    assert len(runs) == _STAGE_RUN_CAP
    assert {run["trigger"] for run in runs} == {"journal_write"}
    assert set(runs[0]) == {
        "trigger",
        "stage",
        "outcome",
        "failure_code",
        "fragments_seen",
        "emitted",
        "fragments_lost",
        "praxis_marked",
        "ran_at",
    }
    assert {run["praxis_marked"] for run in runs} == {None}


@pytest.mark.asyncio
async def test_a_classification_run_carries_how_many_fragments_it_marked_for_praxis(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """The count the model gave is read back on its row, zero included (#3814)."""
    headers, user_id = await signup(async_client, "pipeline_praxis")
    for marked in (_PRAXIS_MARKED, 0):
        db_session.add(
            VaultPipelineRun(
                user_id=user_id,
                stage=VaultPipelineStage.CLASSIFY.value,
                outcome=VaultPipelineOutcome.COMPLETED.value,
                trigger="bulk_import",
                fragments_seen=412,
                fragments_touched=412,
                fragments_lost=0,
                praxis_marked=marked,
            )
        )
    await db_session.commit()
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    assert [run["praxis_marked"] for run in response.json()["stage_runs"]] == [0, _PRAXIS_MARKED]


# --- receipts are written at import time ------------------------------------


@pytest_asyncio.fixture
async def upload_vault() -> AsyncGenerator[ScriptedUploadClient, None]:
    """A scripted vault that takes uploads, installed for the import route."""
    client = ScriptedUploadClient()
    app.dependency_overrides[get_creek_vault_client] = lambda: client
    yield client
    app.dependency_overrides.pop(get_creek_vault_client, None)


async def _receipts(db_session: AsyncSession, user_id: int) -> list[UploadReceipt]:
    """Every receipt this account holds, oldest first."""
    result = await db_session.execute(
        select(UploadReceipt)
        .where(col(UploadReceipt.user_id) == user_id)
        .order_by(col(UploadReceipt.id))
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_a_vault_import_writes_one_receipt_with_names_and_refs_only(
    async_client: AsyncClient,
    db_session: AsyncSession,
    upload_vault: ScriptedUploadClient,
) -> None:
    """The import's own answer is kept: filename, ref, status -- no content, no folder name."""
    headers, user_id = await signup(async_client, "pipeline_import")
    payload = {
        "filename": _FILENAME,
        "content_base64": _DOCUMENT,
        "classification": "personal",
        "source_namespace": "Substack export",
        "source_relative_path": f"posts/{_FILENAME}",
    }

    response = await async_client.post(_IMPORT, json=payload, headers=headers)

    assert response.status_code == HTTPStatus.ACCEPTED
    (receipt,) = await _receipts(db_session, user_id)
    assert receipt.filename == _FILENAME
    assert receipt.batch == batch_digest(
        user_id, FolderSource("Substack export", f"posts/{_FILENAME}")
    )
    assert receipt.batch is not None
    assert "Substack" not in repr(receipt.model_dump())
    assert receipt.destination == "vault"
    assert receipt.vault_status == "accepted"
    assert receipt.vault_ref == response.json()["vault_ref"]
    assert receipt.external_id == upload_vault.upload_calls[0].external_id
    assert _DOCUMENT not in repr(receipt.model_dump())


@pytest.mark.asyncio
async def test_an_unsettled_import_still_leaves_a_receipt_saying_so(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A vault that could not take the file is a receipt too: it says it did not land."""
    client = ScriptedUploadClient(available=False)
    app.dependency_overrides[get_creek_vault_client] = lambda: client
    headers, user_id = await signup(async_client, "pipeline_import_down")
    payload = {"filename": _FILENAME, "content_base64": _DOCUMENT, "classification": "personal"}
    try:
        await async_client.post(_IMPORT, json=payload, headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    (receipt,) = await _receipts(db_session, user_id)
    assert receipt.vault_status == "vault_unavailable"
    assert receipt.vault_ref is None
    assert receipt.batch is None


@pytest.mark.asyncio
async def test_an_intimate_import_leaves_no_receipt(
    async_client: AsyncClient,
    db_session: AsyncSession,
    upload_vault: ScriptedUploadClient,
) -> None:
    """An Intimate document never leaves adepthood, so not even its name is kept here."""
    headers, user_id = await signup(async_client, "pipeline_import_intimate")
    payload = {"filename": _FILENAME, "content_base64": _DOCUMENT, "classification": "intimate"}

    await async_client.post(_IMPORT, json=payload, headers=headers)

    assert upload_vault.upload_calls == []
    assert await _receipts(db_session, user_id) == []


@pytest.mark.asyncio
async def test_an_account_with_no_vault_leaves_no_receipt(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``vault_required`` stored nothing, so there is nothing to keep a receipt of."""
    headers, user_id = await signup(async_client, "pipeline_import_no_vault")
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    payload = {"filename": _FILENAME, "content_base64": _DOCUMENT, "classification": "personal"}
    try:
        response = await async_client.post(_IMPORT, json=payload, headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    assert response.json()["corpus_status"] == "vault_required"
    assert await _receipts(db_session, user_id) == []


async def _post_through(
    async_client: AsyncClient, vault: _BusyVault, headers: Mapping[str, str], *, times: int = 1
) -> list[Response]:
    """POST the same document ``times`` times through a real adapter over ``vault``."""
    payload = {"filename": _FILENAME, "content_base64": _DOCUMENT, "classification": "personal"}
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(
            _VAULT_URL, _VAULT_API_KEY, http_client=http, pin_destination=False
        )
        app.dependency_overrides[get_creek_vault_client] = lambda: client
        try:
            return [
                await async_client.post(_IMPORT, json=payload, headers=dict(headers))
                for _ in range(times)
            ]
        finally:
            app.dependency_overrides.pop(get_creek_vault_client, None)


@pytest.mark.asyncio
async def test_a_busy_vault_leaves_no_receipt_and_its_retry_leaves_one(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``vault_busy`` is a wait, not an answer: the resend that lands is the one receipt."""
    headers, user_id = await signup(async_client, "pipeline_import_busy")
    vault = _BusyVault(busy_for=1)

    (busy,) = await _post_through(async_client, vault, headers)

    assert busy.status_code == HTTPStatus.ACCEPTED
    assert busy.json()["vault_status"] == "vault_busy"
    assert await _receipts(db_session, user_id) == []

    (landed,) = await _post_through(async_client, vault, headers)

    assert landed.status_code == HTTPStatus.ACCEPTED
    assert landed.json()["vault_status"] == "accepted"
    (receipt,) = await _receipts(db_session, user_id)
    assert receipt.vault_status == "accepted"
    assert receipt.vault_ref == landed.json()["vault_ref"]


@pytest.mark.asyncio
async def test_a_refused_file_type_leaves_a_receipt_saying_so(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``unsupported_source`` is settled -- resending is refused the same way -- so it is kept."""
    headers, user_id = await signup(async_client, "pipeline_import_unsupported")
    vault = _BusyVault(
        busy_for=1,
        status=HTTPStatus.UNSUPPORTED_MEDIA_TYPE,
        body=_busy_body("unsupported_source"),
        retry_after=None,
    )

    (response,) = await _post_through(async_client, vault, headers)

    assert response.status_code == HTTPStatus.ACCEPTED
    assert response.json()["vault_status"] == "unsupported_source"
    (receipt,) = await _receipts(db_session, user_id)
    assert receipt.vault_status == "unsupported_source"
    assert receipt.vault_ref is None


@pytest.mark.asyncio
async def test_a_refused_file_types_receipt_reads_back_on_the_dashboard(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The dashboard read carries ``unsupported_source`` through ``recent_uploads``."""
    headers, user_id = await signup(async_client, "pipeline_read_unsupported")
    await _receipt(db_session, user_id, _FILENAME, vault_status="unsupported_source")
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    try:
        response = await async_client.get(_PIPELINE, headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    assert response.status_code == HTTPStatus.OK
    (upload,) = response.json()["recent_uploads"]
    assert upload["vault_status"] == "unsupported_source"
    _validate(response)


# --- whole-corpus totals (#3795) --------------------------------------------


def _totalled_creek(*, praxis_by_model: bool = True) -> _Creek:
    """A Creek that lists 0.37 and answers with totals.

    By default it also lists :data:`PRAXIS_BY_MODEL_SINCE_MINOR`, as a vault
    whose praxis is the model's alone does; ``praxis_by_model=False`` is the
    published 0.37 handshake as it stands, whose ``praxis_scanned`` is keyword-made.
    """
    handshake = _read(_TOTALLED_SLICE / "examples" / "capabilities" / "success.json")
    if praxis_by_model:
        handshake["supported_contract_minors"].insert(0, PRAXIS_BY_MODEL_SINCE_MINOR)
    return _Creek(_read(_TOTALLED_SLICE / "pipeline-status" / "success.json"), handshake=handshake)


@pytest.mark.asyncio
async def test_sent_totals_count_every_receipt_by_outcome_whatever_the_page(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Three accepted, one degraded, one refused: the same on every page of two."""
    headers, user_id = await signup(async_client, "pipeline_sent_totals")
    for name in ("one.md", "two.md", "three.md"):
        await _receipt(db_session, user_id, name)
    await _receipt(db_session, user_id, "four.md", vault_status="degraded")
    await _receipt(db_session, user_id, "five.pages", vault_status="unsupported_source")
    serve(_Creek())
    expected = {"sent": _NOTHING_SENT | {"accepted": 3, "degraded": 1, "unsupported_source": 1}}

    first = await async_client.get(_PIPELINE, params={"limit": _PAGE_OF_TWO}, headers=headers)
    _validate(first)
    assert len(first.json()["recent_uploads"]) == _PAGE_OF_TWO
    assert first.json()["totals"] == expected

    last = await async_client.get(
        _PIPELINE, params={"limit": 1, "before": first.json()["next_before"]}, headers=headers
    )
    assert last.json()["totals"] == expected
    whole = await async_client.get(_PIPELINE, headers=headers)
    assert whole.json()["totals"] == expected


@pytest.mark.asyncio
async def test_sent_totals_name_every_outcome_at_zero_for_an_account_that_sent_nothing(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """An outcome is never inferred from its absence."""
    headers, _user_id = await signup(async_client, "pipeline_sent_nothing")
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.json()["totals"] == {"sent": _NOTHING_SENT}


@pytest.mark.asyncio
async def test_sent_totals_never_count_another_accounts_receipts(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Two accounts, each counted alone."""
    headers, user_id = await signup(async_client, "pipeline_totals_mine")
    _other_headers, other_id = await signup(async_client, "pipeline_totals_theirs")
    await _receipt(db_session, user_id, "mine.md")
    for name in ("theirs-1.md", "theirs-2.md"):
        await _receipt(db_session, other_id, name)
    await _receipt(db_session, other_id, "theirs-3.md", vault_status="degraded")
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.json()["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1}}


@pytest.mark.asyncio
async def test_sent_totals_are_answered_with_no_vault_connected(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Receipts are adepthood's own rows: a since-disconnected account still counts them."""
    headers, user_id = await signup(async_client, "pipeline_totals_no_vault")
    await _receipt(db_session, user_id, _FILENAME)
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    try:
        response = await async_client.get(_PIPELINE, headers=headers)
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    _validate(response)
    body = response.json()
    assert body["vault_status"] == "not_connected"
    assert body["vault"] is None
    assert body["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1}}


@pytest.mark.asyncio
async def test_sent_totals_are_answered_when_the_vault_is_unreachable(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """An outage takes Creek's half and nothing of adepthood's."""
    headers, user_id = await signup(async_client, "pipeline_totals_outage")
    await _receipt(db_session, user_id, _FILENAME)
    await _receipt(db_session, user_id, "later.md", vault_status="vault_unavailable")

    def _down(request: httpx.Request) -> Exception:
        return httpx.ConnectError("synthetic outage", request=request)

    serve(_Creek(transport_error=_down))

    response = await async_client.get(_PIPELINE, headers=headers)

    body = response.json()
    assert body["vault_status"] == "unreachable"
    assert body["vault"] is None
    assert body["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1, "vault_unavailable": 1}}


async def _resend(db_session: AsyncSession, user_id: int, filename: str, *statuses: str) -> None:
    """Persist one receipt per settled attempt at sending one document, oldest first."""
    for vault_status in statuses:
        await _receipt(db_session, user_id, filename, vault_status=vault_status)


@pytest.mark.asyncio
async def test_sent_totals_count_a_reimported_document_once(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """A folder sent twice is its documents once: "2 of 2", never "4 of 4" (#3883)."""
    headers, user_id = await signup(async_client, "pipeline_totals_reimport")
    for _attempt in range(2):
        for name in ("one.md", "two.md"):
            await _receipt(db_session, user_id, name)
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.json()["totals"] == {"sent": _NOTHING_SENT | {"accepted": 2}}
    assert len(response.json()["recent_uploads"]) == _REIMPORTED_RECEIPTS


@pytest.mark.asyncio
async def test_a_document_sent_again_successfully_is_no_longer_unconfirmed(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Each document counts by its newest receipt, whatever earlier attempts said (#3883)."""
    headers, user_id = await signup(async_client, "pipeline_totals_newest_wins")
    await _resend(db_session, user_id, "fixed.md", "degraded", "vault_unavailable", "accepted")
    await _resend(db_session, user_id, "broke.md", "accepted", "degraded")
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.json()["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1, "degraded": 1}}


@pytest.mark.asyncio
async def test_sent_totals_hold_at_ten_thousand_receipts_for_one_account(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """A whole digital life, re-imported: every document once, by its newest receipt."""
    headers, user_id = await signup(async_client, "pipeline_totals_ten_thousand")
    rows: list[dict[str, Any]] = []
    for index in range(_LARGE_RESENT):
        external_id = upload_external_id(user_id, f"resent-{index}.md")
        rows.extend(_receipt_row(user_id, external_id, status) for status in _RESENT_ATTEMPTS)
    for index in range(_LARGE_ONCE):
        external_id = upload_external_id(user_id, f"once-{index}.md")
        rows.append(_receipt_row(user_id, external_id, "degraded"))
    assert len(rows) == _LARGE_RECEIPTS
    await db_session.execute(insert(UploadReceipt), rows)
    await db_session.commit()
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    body = response.json()
    assert body["totals"] == {
        "sent": _NOTHING_SENT | {"accepted": _LARGE_RESENT, "degraded": _LARGE_ONCE}
    }
    assert len(body["recent_uploads"]) == _RECEIPT_PAGE


@pytest.mark.asyncio
async def test_the_totals_query_reads_the_newest_receipt_per_document_through_an_index(
    db_session: AsyncSession,
) -> None:
    """Both steps read one account's slice of an index, never a scan of the table."""
    connection = await db_session.connection()
    compiled = sent_totals_statement(1).compile(
        dialect=connection.dialect, compile_kwargs={"literal_binds": True}
    )

    plan = await db_session.execute(text(f"EXPLAIN QUERY PLAN {compiled}"))

    details = [str(row[-1]) for row in plan.all()]
    assert any(ACCOUNT_RECEIPTS_INDEX in detail for detail in details), details
    assert not any(detail == "SCAN uploadreceipt" for detail in details), details


@pytest.mark.asyncio
async def test_sent_totals_take_each_documents_newest_receipt_from_the_callers_own(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Another account's newer receipt under the same id never stands in for mine (#3883)."""
    headers, user_id = await signup(async_client, "pipeline_newest_mine")
    _other_headers, other_id = await signup(async_client, "pipeline_newest_theirs")
    shared = upload_external_id(user_id, _FILENAME)
    db_session.add(UploadReceipt(**_receipt_row(user_id, shared, "accepted")))
    await db_session.commit()
    db_session.add(UploadReceipt(**_receipt_row(other_id, shared, "degraded")))
    await db_session.commit()
    serve(_Creek())

    mine = await async_client.get(_PIPELINE, headers=headers)
    theirs = await async_client.get(_PIPELINE, headers=_other_headers)

    assert mine.json()["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1}}
    assert theirs.json()["totals"] == {"sent": _NOTHING_SENT | {"degraded": 1}}


@pytest.mark.asyncio
async def test_paging_to_the_end_walks_only_the_callers_receipts(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Every page of mine, each cursor taken from the last: none of theirs, interleaved or not."""
    headers, user_id = await signup(async_client, "pipeline_pages_mine")
    _other_headers, other_id = await signup(async_client, "pipeline_pages_theirs")
    mine = [f"mine-{n}.md" for n in range(_INTERLEAVED)]
    for name in mine:
        await _receipt(db_session, user_id, name)
        await _receipt(db_session, other_id, f"theirs-{name}")
    serve(_Creek())

    walked: list[str] = []
    params: dict[str, int] = {"limit": _PAGE_OF_TWO}
    for _page in range(_INTERLEAVED):
        body = (await async_client.get(_PIPELINE, params=params, headers=headers)).json()
        walked.extend(upload["filename"] for upload in body["recent_uploads"])
        if body["next_before"] is None:
            break
        params = {"limit": _PAGE_OF_TWO, "before": body["next_before"]}

    assert walked == list(reversed(mine))


def _receipt_row(user_id: int, external_id: str, vault_status: str) -> dict[str, Any]:
    """One receipt's columns, for a bulk insert."""
    return {
        "user_id": user_id,
        "filename": "bulk.md",
        "batch": None,
        "external_id": external_id,
        "vault_ref": None,
        "destination": "vault",
        "vault_status": vault_status,
        "created_at": datetime.now(UTC),
    }


@pytest.mark.asyncio
async def test_a_vault_listing_0_37_is_asked_at_0_37_and_answers_stage_totals(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Creek's totals are re-projected: the corpus, and one row per stage in order."""
    headers, _user_id = await signup(async_client, "pipeline_stage_totals")
    creek = _totalled_creek()
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    body = response.json()
    assert body["vault_status"] == "ok"
    stage_totals = body["vault"]["stage_totals"]
    assert set(stage_totals) == {"documents", "stages"}
    assert stage_totals["documents"] == _PUBLISHED_DOCUMENTS
    assert [row["stage"] for row in stage_totals["stages"]] == [
        "ingested",
        "classified",
        "praxis_scanned",
        "linked:embeddings",
        "linked:eddies",
        "linked:threads",
    ]
    assert stage_totals["stages"][0] == {
        "stage": "ingested",
        "covered": _PUBLISHED_DOCUMENTS,
        "partial": 0,
        "failed": 0,
    }
    assert stage_totals["stages"][3]["covered"] == _PUBLISHED_EMBEDDED
    assert stage_totals["stages"][4] == {
        "stage": "linked:eddies",
        "covered": 0,
        "partial": _PUBLISHED_DOCUMENTS,
        "failed": 0,
    }
    assert stage_totals["stages"][2] == {
        "stage": "praxis_scanned",
        "covered": _PUBLISHED_DOCUMENTS,
        "partial": 0,
        "failed": 0,
    }
    assert len(body["vault"]["folders"]) > 0
    (document,) = body["vault"]["documents"]
    assert "praxis_scanned" in [stage["stage"] for stage in document["stages"]]
    (status_call,) = creek.status_calls()
    assert status_call.headers["X-Creek-Contract-Version"] == _TOTALS_MINOR
    assert creek.non_reads() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("totalled", [True, False], ids=["0.37", "0.34"])
async def test_a_vault_whose_praxis_is_keyword_made_never_shows_praxis_as_done(
    async_client: AsyncClient, serve: Callable[[_Creek], None], *, totalled: bool
) -> None:
    """Below 0.43 ``praxis_scanned`` is Creek's keyword detector: off the trail and the totals.

    The wire stamps the document's praxis stage ok and counts it over every
    document; neither reaches the answer, and every other stage does (#3895).
    """
    headers, _user_id = await signup(async_client, f"pipeline_keyword_praxis_{totalled}")
    creek = _totalled_creek(praxis_by_model=False) if totalled else _Creek()
    assert isinstance(creek.body, dict)
    (wire_document,) = creek.body["documents"]
    assert {"outcome": "ok", "stage": "praxis_scanned"} in [
        {"outcome": stage["outcome"], "stage": stage["stage"]} for stage in wire_document["stages"]
    ]
    minors = creek.handshake["supported_contract_minors"]
    assert isinstance(minors, list)
    assert PRAXIS_BY_MODEL_SINCE_MINOR not in minors
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    vault = response.json()["vault"]
    (document,) = vault["documents"]
    assert [stage["stage"] for stage in document["stages"]] == [
        "ingested",
        "classified",
        "linked:eddies",
    ]
    if totalled:
        assert [row["stage"] for row in vault["stage_totals"]["stages"]] == [
            "ingested",
            "classified",
            "linked:embeddings",
            "linked:eddies",
            "linked:threads",
        ]
    else:
        assert vault["stage_totals"] is None
    assert "praxis_scanned" not in response.text


@pytest.mark.asyncio
async def test_a_vault_on_0_34_still_answers_its_half_with_null_stage_totals(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """Folders, documents and jobs as before; no totals, and no 0.37 declared."""
    headers, _user_id = await signup(async_client, "pipeline_no_stage_totals")
    creek = _Creek()
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    _validate(response)
    vault = response.json()["vault"]
    assert response.json()["vault_status"] == "ok"
    assert vault["stage_totals"] is None
    assert len(vault["folders"]) > 0
    assert len(vault["documents"]) == 1
    assert len(vault["jobs"]) == 1
    (status_call,) = creek.status_calls()
    assert status_call.headers["X-Creek-Contract-Version"] == _STATUS_MINOR


def _unknown_stage(totals: dict[str, Any]) -> None:
    """Name a stage Creek never published."""
    totals["stages"][1]["stage"] = "SENTINEL-stage"


def _negative_count(totals: dict[str, Any]) -> None:
    """Count fewer than no documents."""
    totals["stages"][1]["failed"] = -1


def _covered_above_documents(totals: dict[str, Any]) -> None:
    """Cover more documents than the corpus holds."""
    totals["stages"][1]["covered"] = totals["documents"] + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("corrupt", [_unknown_stage, _negative_count, _covered_above_documents])
async def test_totals_off_the_contract_degrade_the_vault_half_and_echo_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
    caplog: pytest.LogCaptureFixture,
    corrupt: Callable[[dict[str, Any]], None],
) -> None:
    """A contract error, degraded as every read failure is: receipts still answer."""
    headers, user_id = await signup(async_client, f"pipeline_{corrupt.__name__}")
    await _receipt(db_session, user_id, _FILENAME)
    creek = _totalled_creek()
    assert isinstance(creek.body, dict)
    corrupt(creek.body["totals"])
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["vault"] is None
    assert body["vault_status"] == "unreachable"
    assert body["vault_unreachable"] is True
    assert body["totals"] == {"sent": _NOTHING_SENT | {"accepted": 1}}
    assert "SENTINEL" not in response.text
    assert "SENTINEL" not in caplog.text
    assert _FILENAME not in caplog.text


def test_one_imports_documents_share_a_batch_that_names_nothing() -> None:
    """Same account and namespace: one batch. Another account or import: another."""
    one = batch_digest(1, FolderSource("Therapy notes", "a.md"))
    assert one == batch_digest(1, FolderSource("Therapy notes", "deeper/b.md"))
    assert one != batch_digest(2, FolderSource("Therapy notes", "a.md"))
    assert one != batch_digest(1, FolderSource("Substack export", "a.md"))
    assert one is not None
    assert "Therapy" not in one
    assert batch_digest(1, None) is None


# --- AI or nothing (#3817): what a vault on an older contract still offers ---

_RETIRED_STAGE: Final = "temporal"
_RETIRED_DOCUMENT_STAGE: Final = "linked:temporal"
_JOB: Final = {
    "job_id": "77777777-7777-4777-8777-777777777777",
    "kind": "link",
    "method": "embeddings",
    "state": "running",
    "failure_code": None,
    "updated_at": "2026-11-20T17:05:02Z",
}


def _temporal_row(user_id: int, outcome: VaultPipelineOutcome) -> VaultPipelineRun:
    """A row an older build recorded for the stage the ladder no longer has."""
    going = outcome in {VaultPipelineOutcome.QUEUED, VaultPipelineOutcome.DEFERRED}
    return VaultPipelineRun(
        user_id=user_id,
        stage=_RETIRED_STAGE,
        outcome=outcome.value,
        trigger="journal_write",
        attempt_count=0 if going else 1,
        fragments_seen=12_886,
        fragments_touched=12_886,
        fragments_lost=0,
    )


@pytest.mark.asyncio
async def test_a_temporal_row_an_older_build_recorded_stays_stored_and_is_never_shown(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """The row behind "Linked in time ✓ (12886)" counted nothing written: it stays, unshown."""
    headers, user_id = await signup(async_client, "pipeline_retired_rows")
    await _run(db_session, user_id, VaultPipelineStage.CLASSIFY)
    for outcome in (VaultPipelineOutcome.COMPLETED, VaultPipelineOutcome.ATTEMPTED):
        db_session.add(_temporal_row(user_id, outcome))
    await db_session.commit()
    serve(_Creek())

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    assert [run["stage"] for run in response.json()["stage_runs"]] == ["classify"]
    assert _RETIRED_STAGE not in response.text
    stored = await db_session.execute(
        select(col(VaultPipelineRun.stage)).where(col(VaultPipelineRun.user_id) == user_id)
    )
    assert sorted(stored.scalars().all()) == ["classify", _RETIRED_STAGE, _RETIRED_STAGE]


@pytest.mark.asyncio
async def test_temporal_rows_do_not_crowd_the_live_stages_out_of_the_cap(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
) -> None:
    """Fifty newer temporal rows must not push the one classification off the page."""
    headers, user_id = await signup(async_client, "pipeline_retired_cap")
    await _run(db_session, user_id, VaultPipelineStage.CLASSIFY)
    for _ in range(_STAGE_RUN_CAP):
        db_session.add(_temporal_row(user_id, VaultPipelineOutcome.COMPLETED))
    await db_session.commit()
    serve(_Creek())

    runs = (await async_client.get(_PIPELINE, headers=headers)).json()["stage_runs"]

    assert [run["stage"] for run in runs] == ["classify"]


@pytest.mark.asyncio
async def test_a_vault_that_still_offers_rules_and_temporal_has_neither_shown(
    async_client: AsyncClient,
    serve: Callable[[_Creek], None],
) -> None:
    """Jobs, document stamps and totals for either are read off the wire and left off the answer."""
    headers, _user_id = await signup(async_client, "pipeline_retired_wire")
    creek = _totalled_creek()
    assert isinstance(creek.body, dict)
    creek.body["jobs"] = [
        _JOB | {"kind": "classification", "method": "rules"},
        _JOB | {"method": _RETIRED_STAGE},
        _JOB,
        _JOB | {"kind": "classification", "method": "llm", "state": "failed"},
    ]
    creek.body["documents"][0]["stages"].append(
        {"at": "2026-11-20T17:04:00Z", "outcome": "ok", "stage": _RETIRED_DOCUMENT_STAGE}
    )
    assert _RETIRED_DOCUMENT_STAGE in [row["stage"] for row in creek.body["totals"]["stages"]]
    serve(creek)

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    vault = response.json()["vault"]
    assert [(job["kind"], job["method"]) for job in vault["jobs"]] == [
        ("link", "embeddings"),
        ("classification", "llm"),
    ]
    assert len(vault["stage_totals"]["stages"]) == _STAGE_COUNT
    (document,) = vault["documents"]
    assert _RETIRED_DOCUMENT_STAGE not in [stage["stage"] for stage in document["stages"]]
    assert _RETIRED_STAGE not in response.text
    assert '"rules"' not in response.text


@pytest.mark.asyncio
async def test_a_vault_that_no_longer_lists_temporal_totals_is_read_all_the_same(
    async_client: AsyncClient,
    serve: Callable[[_Creek], None],
) -> None:
    """After Creek-Vault#2159 the totals have one row fewer; the answer is the same six."""
    headers, _user_id = await signup(async_client, "pipeline_future_totals")
    creek = _totalled_creek()
    assert isinstance(creek.body, dict)
    creek.body["totals"]["stages"] = [
        row for row in creek.body["totals"]["stages"] if row["stage"] != _RETIRED_DOCUMENT_STAGE
    ]
    serve(creek)

    body = (await async_client.get(_PIPELINE, headers=headers)).json()

    assert body["vault_status"] == "ok"
    assert [row["stage"] for row in body["vault"]["stage_totals"]["stages"]] == [
        "ingested",
        "classified",
        "praxis_scanned",
        "linked:embeddings",
        "linked:eddies",
        "linked:threads",
    ]


@pytest.mark.asyncio
async def test_a_job_that_failed_for_want_of_a_model_says_so(
    async_client: AsyncClient,
    serve: Callable[[_Creek], None],
) -> None:
    """``inference_unavailable`` on a vault's own job is a code this build reads (#2152)."""
    headers, _user_id = await signup(async_client, "pipeline_no_model_job")
    creek = _Creek()
    assert isinstance(creek.body, dict)
    creek.body["jobs"] = [_JOB | {"state": "failed", "failure_code": "inference_unavailable"}]
    serve(creek)

    body = (await async_client.get(_PIPELINE, headers=headers)).json()

    assert body["vault_status"] == "ok"
    assert [job["failure_code"] for job in body["vault"]["jobs"]] == ["inference_unavailable"]


# --- whether the vault still offers the voice pass (#3816) -----------------------

_VOICE_SLICE: Final = Path(__file__).parent.parent / "fixtures" / "creek_voice_profiles_v050"
_VOICE_MINOR: Final = "0.50"


def _voice_creek(*, named: bool = True, lists_0_50: bool = True) -> _Creek:
    """A 0.50 vault serving the status read, with or without either half of the voice offer."""
    handshake = _read(_VOICE_SLICE / "examples" / "capabilities" / "success.json")
    if not named:
        handshake["capabilities"].remove("voice-profiles")
    if not lists_0_50:
        handshake["supported_contract_minors"].remove(_VOICE_MINOR)
    return _Creek(_read(_TOTALLED_SLICE / "pipeline-status" / "success.json"), handshake=handshake)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("dropped", "offered"),
    [
        pytest.param(None, True, id="offered"),
        pytest.param("name", False, id="name-dropped"),
        pytest.param("minor", False, id="below-0.50"),
    ],
)
async def test_the_answer_says_whether_the_vault_still_offers_the_voice_pass(
    async_client: AsyncClient,
    db_session: AsyncSession,
    serve: Callable[[_Creek], None],
    dropped: str | None,
    *,
    offered: bool,
) -> None:
    """Both halves of the handshake, read per request: a vault that dropped either has no Voice."""
    headers, user_id = await signup(async_client, f"pipeline_voice_{dropped}")
    await _run(db_session, user_id, VaultPipelineStage.VOICE, touched=_EDDIES_EMITTED)
    serve(_voice_creek(named=dropped != "name", lists_0_50=dropped != "minor"))

    response = await async_client.get(_PIPELINE, headers=headers)

    assert response.status_code == HTTPStatus.OK
    _validate(response)
    body = response.json()
    assert body["voice_offered"] is offered
    # The recorded row is still answered: hiding it is the dashboard's reading of the flag.
    assert [run["stage"] for run in body["stage_runs"]] == ["voice"]


@pytest.mark.asyncio
async def test_a_vault_older_than_the_status_read_still_says_it_offers_no_voice(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """The base pin's handshake is heard, and it offers no voice pass."""
    headers, _user_id = await signup(async_client, "pipeline_voice_pin")
    serve(_Creek(handshake=_read(_BASE / "capabilities" / "success.json")))

    body = (await async_client.get(_PIPELINE, headers=headers)).json()

    assert (body["vault_status"], body["voice_offered"]) == ("update_needed", False)


@pytest.mark.asyncio
async def test_an_unheard_vault_leaves_the_voice_offer_unknown(
    async_client: AsyncClient, serve: Callable[[_Creek], None]
) -> None:
    """An outage says nothing about voice, so the dashboard keeps the row it recorded."""
    headers, _user_id = await signup(async_client, "pipeline_voice_outage")

    def _down(request: httpx.Request) -> Exception:
        return httpx.ConnectError("synthetic outage", request=request)

    serve(_Creek(transport_error=_down))

    response = await async_client.get(_PIPELINE, headers=headers)

    _validate(response)
    assert response.json()["voice_offered"] is None


@pytest.mark.asyncio
async def test_an_account_with_no_vault_is_offered_no_voice(async_client: AsyncClient) -> None:
    """No vault, no voice pass."""
    headers, _user_id = await signup(async_client, "pipeline_voice_none")
    app.dependency_overrides[get_creek_vault_client] = LocalFallbackCreekVaultClient
    try:
        body = (await async_client.get(_PIPELINE, headers=headers)).json()
    finally:
        app.dependency_overrides.pop(get_creek_vault_client, None)

    assert body["voice_offered"] is False
