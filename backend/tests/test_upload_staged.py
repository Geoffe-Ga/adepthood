"""A staged upload is pending until its job says otherwise (#4006).

From Creek 0.59 a busy vault keeps an upload and answers ``202 staged`` with a
job id. The properties pinned here:

* **Pending, never success.** ``store_upload`` answers ``staged``, and the
  import route answers ``vault_status: "staged"`` with ``stored: false``.
* **No receipt until the job succeeds.** The route keeps a pending row --
  names and the job id, never a byte -- and no receipt.
* **Followed to the end.** The recovery loop's :func:`settle_staged_uploads`
  polls each pending row's job: a succeeded job earns the receipt a
  synchronous upload would have; a failed one settles as its plain status
  (``document_exists`` is ``name_conflict``); ``purged`` reads as erased, keeps
  no receipt and is never polled again.
* **Contained.** A vault that does not answer, or an account whose vault cannot
  be resolved, leaves its rows pending for the next tick.
"""

from __future__ import annotations

import base64
import uuid
from collections.abc import AsyncGenerator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Any, Final

import pytest
import pytest_asyncio
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultClient, VaultUploadResult, VaultUploadStatus
from domain.vault_upload_staged import (
    StagedUploadErased,
    UploadJobFailureCode,
    UploadJobState,
    VaultUploadJob,
    staged_upload_settlement,
)
from main import app
from models.staged_upload import StagedUpload
from models.upload_receipt import UNSETTLED_VAULT_STATUSES, UploadReceipt
from schemas.journal_upload import UPLOAD_MESSAGES
from services import staged_uploads, vault_bulk_import_run
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_pipeline import VaultPipelineTrigger
from services.creek_vault_upload import UploadedDocument, store_upload, upload_external_id
from services.staged_uploads import (
    STAGED_UPLOAD_GIVE_UP_AFTER,
    StagedUploadRotation,
    settle_staged_uploads,
)
from tests.creek_staged_upload_vault import StagedCreek, capabilities, fragment_id_for

_IMPORT_PATH: Final = "/corpus/import"
_SIGNUP_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_NOTES: Final = "notes.md"
_CONTENT: Final = b"Notes from the garden, kept while a pass ran."
_JOB: Final = uuid.UUID("6f1c2a8e-3b7d-4c55-9a10-2f4e8d9b0c11")
_STORED: Final = VaultUploadResult(stored=True, vault_ref="frag-1")
_NOT_STORED: Final = VaultUploadResult(stored=False, vault_ref=None)
_UPLOAD_RUN: Final = "seedrun0123456789abcdef0123456789"


def _b64(content: bytes) -> str:
    """Base64 text of ``content``."""
    return base64.b64encode(content).decode("ascii")


class TestTheSettlement:
    """How a job reads, in the plain vault statuses."""

    @pytest.mark.parametrize(
        ("code", "settlement"),
        [
            (UploadJobFailureCode.PRIVACY_REFUSED, VaultUploadStatus.DEGRADED),
            (UploadJobFailureCode.DOCUMENT_EXISTS, VaultUploadStatus.NAME_CONFLICT),
            (UploadJobFailureCode.UNSUPPORTED_SOURCE, VaultUploadStatus.UNSUPPORTED_SOURCE),
            (UploadJobFailureCode.INVALID_REQUEST, VaultUploadStatus.DEGRADED),
            (UploadJobFailureCode.PURGED, StagedUploadErased.ERASED),
            (None, VaultUploadStatus.DEGRADED),
        ],
    )
    def test_a_failed_job_reads_as_its_synchronous_twin(
        self, code: UploadJobFailureCode | None, settlement: object
    ) -> None:
        """Each code's status; a codeless failure is a fault, read degraded."""
        job = VaultUploadJob(job_id=_JOB, state=UploadJobState.FAILED, failure_code=code)
        assert staged_upload_settlement(job) == settlement

    @pytest.mark.parametrize(
        ("result", "settlement"),
        [
            (_STORED, VaultUploadStatus.ACCEPTED),
            (_NOT_STORED, VaultUploadStatus.DEGRADED),
        ],
    )
    def test_success_needs_a_document_adepthood_can_name(
        self, result: VaultUploadResult, settlement: VaultUploadStatus
    ) -> None:
        """Only a stored result is accepted."""
        job = VaultUploadJob(job_id=_JOB, state=UploadJobState.SUCCEEDED, result=result)
        assert staged_upload_settlement(job) is settlement

    @pytest.mark.parametrize("state", [UploadJobState.QUEUED, UploadJobState.RUNNING])
    def test_a_job_still_going_has_not_settled(self, state: UploadJobState) -> None:
        """Queued and running are polled again."""
        assert staged_upload_settlement(VaultUploadJob(job_id=_JOB, state=state)) is None

    def test_staged_earns_no_receipt_and_has_a_sentence(self) -> None:
        """Staged is unsettled, so the receipt vocabulary does not move."""
        assert VaultUploadStatus.STAGED in UNSETTLED_VAULT_STATUSES
        assert "kept this document" in UPLOAD_MESSAGES[VaultUploadStatus.STAGED]


class TestTheUploadService:
    """``store_upload`` against a busy vault."""

    @pytest.mark.asyncio
    async def test_a_busy_0_59_vault_answers_staged_with_its_job(self) -> None:
        """Pending, with the job id, and no ref."""
        creek = StagedCreek()
        document = UploadedDocument(
            owner_user_id=7,
            filename=_NOTES,
            content_base64=_b64(_CONTENT),
            classification="personal",
            created_at=datetime(2026, 12, 11, tzinfo=UTC),
        )

        outcome = await store_upload(creek.client(), document)

        assert outcome.status is VaultUploadStatus.STAGED
        assert outcome.job_id == uuid.UUID(creek.only_job())
        assert (outcome.vault_ref, outcome.tags) == (None, ())
        await creek.aclose()

    @pytest.mark.asyncio
    async def test_a_busy_older_vault_is_still_a_wait(self) -> None:
        """Below 0.59 nothing is staged: the 503 is the busy wait it always was."""
        creek = StagedCreek(capabilities(minors=("0.58", "0.22")))
        document = UploadedDocument(
            owner_user_id=7,
            filename=_NOTES,
            content_base64=_b64(_CONTENT),
            classification="personal",
            created_at=datetime(2026, 12, 11, tzinfo=UTC),
        )

        outcome = await store_upload(creek.client(), document)

        assert outcome.status is VaultUploadStatus.VAULT_BUSY
        assert outcome.job_id is None
        await creek.aclose()


@pytest_asyncio.fixture
async def creek() -> AsyncGenerator[StagedCreek, None]:
    """A busy Creek 0.59 double serving the import route."""
    double = StagedCreek()
    client = double.client()
    app.dependency_overrides[get_creek_vault_client] = lambda: client
    yield double
    app.dependency_overrides.pop(get_creek_vault_client, None)
    await double.aclose()


async def _signup(client: AsyncClient) -> tuple[dict[str, str], int]:
    """Sign up a fresh account; return its Authorization header and id."""
    response = await client.post(
        "/auth/signup", json={"email": "staged@example.com", "password": _SIGNUP_PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    return {"Authorization": f"Bearer {body['token']}"}, int(body["user_id"])


async def _import(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    filename: str = _NOTES,
    upload_run: str | None = None,
) -> dict[str, Any]:
    """POST one document (a loose ``notes.md`` by default) and return the 202 body."""
    body = {"filename": filename, "content_base64": _b64(_CONTENT), "classification": "personal"}
    if upload_run is not None:
        body["upload_run"] = upload_run
    response = await client.post(_IMPORT_PATH, json=body, headers=headers)
    assert response.status_code == HTTPStatus.ACCEPTED, response.text
    answer: dict[str, Any] = response.json()
    return answer


class _Resolver:
    """Resolve every account to a fresh adapter on the double; some accounts break."""

    def __init__(self, double: StagedCreek, *, broken: bool = False) -> None:
        """Remember the double."""
        self.double = double
        self.broken = broken

    async def __call__(self, _session: AsyncSession, _user_id: int) -> CreekVaultClient:
        """A real adapter, or a failure quoting nothing worth logging."""
        if self.broken:
            message = "stored connection unreadable"
            raise ValueError(message)
        return self.double.client()


async def _settle(
    db_session: AsyncSession, double: StagedCreek, *, now: datetime | None = None
) -> None:
    """Run one settle tick against the double."""
    factory = vault_bulk_import_run.factory_for(db_session)
    await settle_staged_uploads(factory, _Resolver(double), now=now)


async def _receipts(db_session: AsyncSession, user_id: int) -> list[UploadReceipt]:
    """The account's receipts, oldest first."""
    rows = await db_session.execute(
        select(UploadReceipt)
        .where(col(UploadReceipt.user_id) == user_id)
        .order_by(col(UploadReceipt.id))
    )
    return list(rows.scalars().all())


async def _pending(db_session: AsyncSession, user_id: int) -> list[StagedUpload]:
    """The account's pending staged uploads."""
    db_session.expire_all()
    rows = await db_session.execute(
        select(StagedUpload)
        .where(col(StagedUpload.user_id) == user_id)
        .order_by(col(StagedUpload.created_at), col(StagedUpload.id))
    )
    return list(rows.scalars().all())


class TestTheImportRoute:
    """Through the real route, adapter and recovery step."""

    @pytest.mark.asyncio
    async def test_a_staged_upload_is_pending_until_its_job_succeeds(
        self, async_client: AsyncClient, creek: StagedCreek, db_session: AsyncSession
    ) -> None:
        """Staged, then pending while queued, then one receipt once it lands."""
        headers, user_id = await _signup(async_client)
        external_id = upload_external_id(user_id, _NOTES)

        answer = await _import(async_client, headers)

        assert answer == answer | {
            "destination": "vault",
            "stored": False,
            "vault_status": "staged",
            "vault_ref": None,
            "message": UPLOAD_MESSAGES[VaultUploadStatus.STAGED],
        }
        job_id = creek.only_job()
        (row,) = await _pending(db_session, user_id)
        assert (row.filename, row.external_id, row.job_id) == (_NOTES, external_id, job_id)
        assert await _receipts(db_session, user_id) == []

        await _settle(db_session, creek)
        assert len(await _pending(db_session, user_id)) == 1
        assert await _receipts(db_session, user_id) == []

        creek.succeed(job_id)
        await _settle(db_session, creek)

        (receipt,) = await _receipts(db_session, user_id)
        assert (receipt.filename, receipt.external_id, receipt.vault_status) == (
            _NOTES,
            external_id,
            "accepted",
        )
        assert receipt.vault_ref == fragment_id_for(external_id)
        assert await _pending(db_session, user_id) == []
        polls = len(creek.polls())
        await _settle(db_session, creek)
        assert len(creek.polls()) == polls

    @pytest.mark.asyncio
    async def test_rows_stuck_ahead_of_a_batch_do_not_starve_a_newer_one(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Each tick resumes after the last row it read, so a newer row gets its turn.

        More rows than one batch stay queued (a vault still busy); the newest
        one's job has landed. Polling the oldest batch every tick would never
        reach it before the give-up horizon.
        """
        batch = 3
        stuck = batch + 1
        monkeypatch.setattr(staged_uploads, "STAGED_UPLOAD_SETTLE_BATCH", batch)
        headers, user_id = await _signup(async_client)
        for index in range(stuck + 1):
            await _import(async_client, headers, filename=f"note-{index}.md")
        newest = (await _pending(db_session, user_id))[-1]
        creek.succeed(newest.job_id)
        factory = vault_bulk_import_run.factory_for(db_session)
        rotation = StagedUploadRotation()

        for _ in range(-(-(stuck + 1) // batch)):
            await settle_staged_uploads(factory, _Resolver(creek), rotation=rotation)

        assert [r.filename for r in await _receipts(db_session, user_id)] == [newest.filename]
        assert len(await _pending(db_session, user_id)) == stuck

    @pytest.mark.asyncio
    async def test_two_workers_settling_one_row_keep_one_receipt(
        self, async_client: AsyncClient, creek: StagedCreek, db_session: AsyncSession
    ) -> None:
        """The pending row's delete is the claim: the worker that loses it writes nothing.

        Worker B reads the pending row, then -- while it resolves the account's
        vault -- worker A settles that same row. B goes on with the row it read,
        and finds it already gone.
        """
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.succeed(creek.only_job())
        factory = vault_bulk_import_run.factory_for(db_session)

        class _RacedResolver(_Resolver):
            """Settle the whole tick as worker A the first time B resolves."""

            raced = False

            async def __call__(self, session: AsyncSession, user_id: int) -> CreekVaultClient:
                if not self.raced:
                    self.raced = True
                    await settle_staged_uploads(factory, _Resolver(self.double))
                return await super().__call__(session, user_id)

        await settle_staged_uploads(factory, _RacedResolver(creek))

        assert [r.vault_status for r in await _receipts(db_session, user_id)] == ["accepted"]
        assert await _pending(db_session, user_id) == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("code", "receipt_status"),
        [
            ("document_exists", None),
            ("purged", None),
            ("unsupported_source", "unsupported_source"),
            ("privacy_refused", "degraded"),
            (None, "degraded"),
        ],
    )
    async def test_a_failed_job_settles_as_its_plain_status(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        code: str | None,
        receipt_status: str | None,
    ) -> None:
        """A name conflict and an erasure keep no receipt; the rest keep their status."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.fail(creek.only_job(), code)

        await _settle(db_session, creek)

        receipts = await _receipts(db_session, user_id)
        assert [r.vault_status for r in receipts] == (
            [] if receipt_status is None else [receipt_status]
        )
        assert all(r.vault_ref is None for r in receipts)
        assert await _pending(db_session, user_id) == []
        polls = len(creek.polls())
        await _settle(db_session, creek)
        assert len(creek.polls()) == polls
        assert len(creek.uploads()) == 1

    @pytest.mark.asyncio
    async def test_a_job_the_vault_no_longer_knows_settles_degraded(
        self, async_client: AsyncClient, creek: StagedCreek, db_session: AsyncSession
    ) -> None:
        """A 404 for the job is an answer: unconfirmed, so degraded."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.jobs.clear()

        await _settle(db_session, creek)

        assert [r.vault_status for r in await _receipts(db_session, user_id)] == ["degraded"]
        assert await _pending(db_session, user_id) == []

    @pytest.mark.asyncio
    async def test_a_silent_or_unresolvable_vault_leaves_the_row_pending(
        self, async_client: AsyncClient, creek: StagedCreek, db_session: AsyncSession
    ) -> None:
        """Neither is an answer about the document."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        factory = vault_bulk_import_run.factory_for(db_session)

        await settle_staged_uploads(factory, _Resolver(creek, broken=True))
        creek.handshake = {"status": "down"}
        await settle_staged_uploads(factory, _Resolver(creek))

        assert len(await _pending(db_session, user_id)) == 1
        assert await _receipts(db_session, user_id) == []

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("creek")
    async def test_an_account_with_no_vault_to_poll_leaves_the_row_pending(
        self, async_client: AsyncClient, db_session: AsyncSession
    ) -> None:
        """A client that cannot read jobs (the local fallback) settles nothing."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)

        async def fallback(_session: AsyncSession, _user_id: int) -> CreekVaultClient:
            return LocalFallbackCreekVaultClient()

        await settle_staged_uploads(vault_bulk_import_run.factory_for(db_session), fallback)

        assert len(await _pending(db_session, user_id)) == 1

    @pytest.mark.asyncio
    async def test_a_job_that_never_ends_is_given_up_as_unconfirmed(
        self, async_client: AsyncClient, creek: StagedCreek, db_session: AsyncSession
    ) -> None:
        """Past the horizon a still-queued job settles degraded rather than lingering."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        later = datetime.now(UTC) + STAGED_UPLOAD_GIVE_UP_AFTER + timedelta(minutes=1)

        await _settle(db_session, creek, now=later)

        assert [r.vault_status for r in await _receipts(db_session, user_id)] == ["degraded"]
        assert await _pending(db_session, user_id) == []


class _Passes:
    """Record each vault pass settlement drives, in place of driving it."""

    def __init__(self) -> None:
        """Nothing driven yet."""
        self.driven: list[tuple[int, VaultPipelineTrigger]] = []

    async def __call__(
        self,
        _session: AsyncSession,
        _client: CreekVaultClient,
        *,
        user_id: int,
        trigger: VaultPipelineTrigger,
    ) -> None:
        """Note the account and the occasion."""
        self.driven.append((user_id, trigger))


@pytest.fixture
def passes(monkeypatch: pytest.MonkeyPatch) -> _Passes:
    """The passes settlement drives, recorded instead of run."""
    recorder = _Passes()
    monkeypatch.setattr(staged_uploads, "drive_vault_pipeline", recorder)
    return recorder


class _RefusingBarrier:
    """An account barrier whose ordering connection will not open: it refuses."""

    def __init__(self, _session: AsyncSession, _user_id: int) -> None:
        """Take what ``hold_account`` takes."""

    async def __aenter__(self) -> None:
        """Refuse, as ``hold_account`` does when it cannot order the dial."""
        raise HTTPException(status_code=HTTPStatus.SERVICE_UNAVAILABLE)

    async def __aexit__(self, *_exc: object) -> None:
        """Never reached: entering refused."""


@pytest.fixture
def refusing_barrier(monkeypatch: pytest.MonkeyPatch) -> None:
    """Settlement's account barrier refuses every dial."""
    monkeypatch.setattr(staged_uploads, "hold_account", _RefusingBarrier)


class TestTheStandalonePass:
    """A loose staged document that lands earns the pass its inline twin drives."""

    @pytest.mark.asyncio
    async def test_a_landed_standalone_upload_drives_one_pass_for_its_account(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
    ) -> None:
        """The import route drove none while staged; settlement drives it, once a tick."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers, filename="one.md")
        await _import(async_client, headers, filename="two.md")
        for job_id in creek.staged:
            creek.succeed(job_id)

        await _settle(db_session, creek)

        assert len(await _receipts(db_session, user_id)) == 2
        assert passes.driven == [(user_id, VaultPipelineTrigger.DOCUMENT_IMPORT)]

    @pytest.mark.asyncio
    async def test_a_still_pending_upload_drives_no_pass(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
    ) -> None:
        """Nothing landed, nothing to classify."""
        headers, _user_id = await _signup(async_client)
        await _import(async_client, headers)

        await _settle(db_session, creek)

        assert passes.driven == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize("code", ["unsupported_source", "privacy_refused", "purged"])
    async def test_an_upload_that_did_not_land_drives_no_pass(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
        code: str,
    ) -> None:
        """Only a landed document is the inline path's ``stored``."""
        headers, _user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.fail(creek.only_job(), code)

        await _settle(db_session, creek)

        assert passes.driven == []

    @pytest.mark.asyncio
    async def test_an_upload_run_document_leaves_the_pass_to_its_run(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
    ) -> None:
        """A run's single pass is pressed once it drains, never once per document."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers, upload_run=_UPLOAD_RUN)
        creek.succeed(creek.only_job())

        await _settle(db_session, creek)

        (receipt,) = await _receipts(db_session, user_id)
        assert receipt.upload_run == _UPLOAD_RUN
        assert passes.driven == []

    @pytest.mark.asyncio
    async def test_a_gone_account_is_left_to_its_erasure(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """An account erased while its document landed earns no pass."""
        headers, _user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.succeed(creek.only_job())

        async def gone(_session: AsyncSession, _user_id: int) -> bool:
            return False

        monkeypatch.setattr(staged_uploads, "account_is_live", gone)

        await _settle(db_session, creek)

        assert passes.driven == []

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("refusing_barrier")
    async def test_a_barrier_that_cannot_order_the_dial_refuses_the_pass_quietly(
        self,
        async_client: AsyncClient,
        creek: StagedCreek,
        db_session: AsyncSession,
        passes: _Passes,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """The receipt stands; the refusal is one ids-only line, never raised."""
        headers, user_id = await _signup(async_client)
        await _import(async_client, headers)
        creek.succeed(creek.only_job())

        await _settle(db_session, creek)

        assert passes.driven == []
        assert [r.vault_status for r in await _receipts(db_session, user_id)] == ["accepted"]
        refusals = [r for r in caplog.records if r.message == staged_uploads.PIPELINE_REFUSED_EVENT]
        assert [getattr(r, "user_id", None) for r in refusals] == [user_id]
