"""Creek contract 0.59's staged upload, read without moving the 0.22 pin (#4006).

0.59 (Creek-Vault#2129, merged as #2323) answers an upload that meets a busy
vault with ``202 {status: "staged", tier_ceiling, external_id, job_id}`` and
reports how it ended on ``GET /v1/jobs/{job_id}``.

These pin the adapter's half: the snapshot is the producer's; the states,
failure codes and staged fields are the published ones; 0.59 is declared on a
single-file upload, and on the poll after it, only to a vault that lists 0.59;
the staged body is parsed strictly and never reads as a stored document; and a
job's status is parsed strictly too.

Expectations are literals, never values read off the pin, for the reason
``tests/test_creek_contract_0_21.py`` gives.
"""

from __future__ import annotations

import base64
import hashlib
import json
import uuid
from datetime import UTC, datetime
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx
import jsonschema
import pytest

from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    UploadIfExists,
    VaultStagedUpload,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
)
from domain.vault_upload_staged import (
    UPLOAD_STAGED_SINCE_MINOR,
    UploadJobFailureCode,
    UploadJobState,
    serves_staged_uploads,
)
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_handshake_parse import parse_handshake
from services.creek_vault_telemetry import VaultCallDroppedError, VaultCallTimedOutError
from tests.creek_staged_upload_vault import (
    CONTRACT_HEADER,
    FIXTURE,
    StagedCreek,
    capabilities,
    fragment_id_for,
)

#: The reviewed Creek-Vault merge of 0.59 (#2323; a git SHA, not a secret).
_PINNED_COMMIT: Final = "39e66b383e61687bb993bf2494b2babcd3d7ce64"  # pragma: allowlist secret
_STAGED_MINOR: Final = "0.59"
_IF_EXISTS_MINOR: Final = "0.57"
_PINNED_MINOR: Final = "0.22"
_OLDER_MINORS: Final = ("0.58", _IF_EXISTS_MINOR, _PINNED_MINOR)
_EXTERNAL_ID: Final = "adepthood-upload-0123456789abcdef0123456789abcdef"
_UPLOAD_CODES: Final = (
    "privacy_refused",
    "document_exists",
    "unsupported_source",
    "invalid_request",
    "purged",
)


def _json(path: Path) -> dict[str, Any]:
    """Load one vendored JSON document."""
    loaded: dict[str, Any] = json.loads(path.read_bytes())
    return loaded


def _request(if_exists: UploadIfExists | None = None) -> VaultUploadRequest:
    """One Personal upload of ``notes.md`` under :data:`_EXTERNAL_ID`."""
    return VaultUploadRequest(
        external_id=_EXTERNAL_ID,
        filename="notes.md",
        content_base64=base64.b64encode(b"Notes from the garden.").decode("ascii"),
        tier=VaultTierCeiling.PERSONAL,
        tier_ceiling=VaultTierCeiling.PERSONAL,
        created_at=datetime(2026, 12, 11, tzinfo=UTC),
        if_exists=if_exists,
    )


async def _staged(creek: StagedCreek) -> VaultStagedUpload:
    """Upload once to a busy 0.59 double and return the staged answer."""
    client = creek.client()
    await client.handshake()
    staged = await client.upload(_request())
    assert isinstance(staged, VaultStagedUpload)
    return staged


def test_the_snapshot_is_pinned_to_the_producer_manifest_and_the_pin_stays_0_22() -> None:
    """Every copied byte matches Creek's manifest; the base pin does not move."""
    vendor = _json(FIXTURE / "vendor.json")
    manifest = _json(FIXTURE / "manifest.json")
    assert vendor["commit"] == _PINNED_COMMIT
    assert vendor["contract_version"] == manifest["contract_version"] == "0.59.0"
    assert CONTRACT_VERSION == "0.22.0"
    assert UPLOAD_STAGED_SINCE_MINOR == _STAGED_MINOR
    upstream = {entry["path"]: entry["sha256"] for entry in manifest["files"]}
    assert set(vendor["files"]) == {
        path.relative_to(FIXTURE).as_posix()
        for path in FIXTURE.rglob("*.json")
        if path.name != "vendor.json"
    }
    for name, digest in vendor["files"].items():
        assert hashlib.sha256((FIXTURE / name).read_bytes()).hexdigest() == digest
        if name != "manifest.json":
            assert upstream[name] == digest


def test_the_published_states_codes_and_staged_fields_are_the_ones_adepthood_reads() -> None:
    """The job's states, the five upload codes, and the four staged fields exactly."""
    status = _json(FIXTURE / "schemas" / "JobStatusResponse.schema.json")
    assert [s.value for s in UploadJobState] == status["$defs"]["JobState"]["enum"]
    published = status["$defs"]["JobFailureCode"]["enum"]
    assert [c.value for c in UploadJobFailureCode] == list(_UPLOAD_CODES)
    assert set(_UPLOAD_CODES) <= set(published)
    staged = _json(FIXTURE / "schemas" / "UploadStagedResponse.schema.json")
    assert staged["required"] == ["status", "tier_ceiling", "external_id", "job_id"]
    assert staged["properties"]["status"]["const"] == "staged"
    assert staged["additionalProperties"] is False


@pytest.mark.parametrize(
    ("minors", "serves"),
    [(None, True), (_OLDER_MINORS, False)],
    ids=["0_59_listed", "0_59_not_listed"],
)
def test_staging_is_offered_only_by_a_vault_listing_0_59(
    minors: tuple[str, ...] | None, *, serves: bool
) -> None:
    """The minor is the whole negotiation."""
    assert serves_staged_uploads(parse_handshake(capabilities(minors=minors))) is serves


@pytest.mark.asyncio
@pytest.mark.parametrize("if_exists", [None, UploadIfExists.REFUSE], ids=["plain", "refusing"])
async def test_a_single_file_upload_declares_0_59_to_a_vault_listing_it(
    if_exists: UploadIfExists | None,
) -> None:
    """Every single-file upload to a 0.59 vault is declared at 0.59."""
    creek = StagedCreek(busy=False)
    client = creek.client()
    await client.handshake()

    result = await client.upload(_request(if_exists))

    assert isinstance(result, VaultUploadResult)
    assert result.stored
    (upload,) = creek.uploads()
    assert upload.headers[CONTRACT_HEADER] == _STAGED_MINOR
    await creek.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("if_exists", "minor"),
    [(None, _PINNED_MINOR), (UploadIfExists.REFUSE, _IF_EXISTS_MINOR)],
    ids=["plain", "refusing"],
)
async def test_an_older_vault_keeps_hearing_the_minor_it_heard_before(
    if_exists: UploadIfExists | None, minor: str
) -> None:
    """Without 0.59 listed, the standing minor, or 0.57 for ``if_exists``."""
    creek = StagedCreek(capabilities(minors=_OLDER_MINORS), busy=False)
    client = creek.client()
    await client.handshake()

    await client.upload(_request(if_exists))

    (upload,) = creek.uploads()
    assert upload.headers[CONTRACT_HEADER] == minor
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_staged_answer_is_a_job_handle_never_a_stored_document() -> None:
    """The published 202 becomes a staged upload carrying its job id."""
    creek = StagedCreek()

    staged = await _staged(creek)

    job_id = creek.only_job()
    assert staged == VaultStagedUpload(external_id=_EXTERNAL_ID, job_id=uuid.UUID(job_id))
    assert creek.jobs[job_id]["state"] == "queued"
    await creek.aclose()


def test_the_doubles_staged_answer_is_the_published_one() -> None:
    """The body the tests parse validates against both published 202 schemas."""
    body = {
        "status": "staged",
        "tier_ceiling": "personal",
        "external_id": _EXTERNAL_ID,
        "job_id": str(uuid.uuid4()),
    }
    jsonschema.validate(body, _json(FIXTURE / "schemas" / "UploadStagedResponse.schema.json"))
    jsonschema.validate(body, _json(FIXTURE / "schemas" / "UploadAcceptedResponse.schema.json"))


_GOOD_STAGED: Final = {
    "status": "staged",
    "tier_ceiling": "personal",
    "external_id": _EXTERNAL_ID,
    "job_id": "6f1c2a8e-3b7d-4c55-9a10-2f4e8d9b0c11",
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        {**_GOOD_STAGED, "extra": 1},
        {k: v for k, v in _GOOD_STAGED.items() if k != "job_id"},
        {**_GOOD_STAGED, "job_id": "not-a-uuid"},
        {**_GOOD_STAGED, "job_id": 7},
        {**_GOOD_STAGED, "external_id": "adepthood-upload-someone-else"},
        {**_GOOD_STAGED, "tier_ceiling": "open"},
    ],
    ids=["extra_field", "no_job", "bad_uuid", "non_string_job", "other_id", "other_ceiling"],
)
async def test_a_staged_answer_that_is_not_the_published_shape_is_refused(
    body: dict[str, Any],
) -> None:
    """Strict: anything but the exact four fields, echoed as sent, is a contract fault."""
    creek = StagedCreek()
    creek.staged_body = body
    client = creek.client()
    await client.handshake()

    with pytest.raises(CreekVaultContractError):
        await client.upload(_request())
    await creek.aclose()


@pytest.mark.asyncio
async def test_the_job_poll_declares_0_59_and_reads_a_queued_job() -> None:
    """A queued job has no result and no code yet."""
    creek = StagedCreek()
    staged = await _staged(creek)
    client = creek.client()
    await client.handshake()

    job = await client.upload_job(staged.job_id)

    assert (job.job_id, job.state, job.result, job.failure_code) == (
        staged.job_id,
        UploadJobState.QUEUED,
        None,
        None,
    )
    (poll,) = creek.polls()
    assert poll.headers[CONTRACT_HEADER] == _STAGED_MINOR
    await creek.aclose()


async def _client_for(creek: StagedCreek) -> HttpCreekVaultClient:
    """A handshaken adapter dialling ``creek``."""
    client = creek.client()
    await client.handshake()
    return client


@pytest.mark.asyncio
async def test_a_succeeded_job_carries_the_upload_it_would_have_answered() -> None:
    """The result validates against the published status and reads as stored."""
    creek = StagedCreek()
    staged = await _staged(creek)
    creek.succeed(str(staged.job_id))
    schema = _json(FIXTURE / "schemas" / "JobStatusResponse.schema.json")
    jsonschema.validate(creek.jobs[str(staged.job_id)], schema)

    job = await (await _client_for(creek)).upload_job(staged.job_id)

    assert job.state is UploadJobState.SUCCEEDED
    assert job.result is not None
    assert (job.result.stored, job.result.vault_ref) == (True, fragment_id_for(_EXTERNAL_ID))
    assert job.failure_code is None
    await creek.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("code", [*_UPLOAD_CODES, None])
async def test_a_failed_job_names_its_published_code(code: str | None) -> None:
    """Each upload code is read as its member; ``null`` reads as no code."""
    creek = StagedCreek()
    staged = await _staged(creek)
    creek.fail(str(staged.job_id), code)
    schema = _json(FIXTURE / "schemas" / "JobStatusResponse.schema.json")
    jsonschema.validate(creek.jobs[str(staged.job_id)], schema)

    job = await (await _client_for(creek)).upload_job(staged.job_id)

    assert job.state is UploadJobState.FAILED
    assert job.result is None
    assert job.failure_code == (None if code is None else UploadJobFailureCode(code))
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_published_code_that_is_not_an_upload_one_reads_as_no_code() -> None:
    """``busy`` is published, so it is no fault, but it names no upload outcome."""
    creek = StagedCreek()
    staged = await _staged(creek)
    creek.fail(str(staged.job_id), "busy")

    job = await (await _client_for(creek)).upload_job(staged.job_id)

    assert (job.state, job.failure_code) == (UploadJobState.FAILED, None)
    await creek.aclose()


def _bad_status(job_id: str) -> list[object]:
    """Status bodies that break the published shape for ``job_id``."""
    ok = {"status": "ok", "job_id": job_id, "state": "queued"}
    return [
        {**ok, "extra": 1},
        {**ok, "status": "accepted"},
        {**ok, "job_id": str(uuid.uuid4())},
        {**ok, "state": "paused"},
        {**ok, "state": "failed", "failure_code": "on_fire"},
        {**ok, "state": "queued", "failure_code": "purged"},
        {**ok, "state": "queued", "result": {"status": "ok"}},
        {**ok, "state": "succeeded"},
        {k: v for k, v in ok.items() if k != "state"},
        [ok],
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("index", range(len(_bad_status(""))))
async def test_a_job_status_that_is_not_the_published_shape_is_refused(index: int) -> None:
    """Strict: an unknown state, code or field, or another job's id, is a contract fault."""
    creek = StagedCreek()
    staged = await _staged(creek)
    creek.jobs[str(staged.job_id)] = _bad_status(str(staged.job_id))[index]

    with pytest.raises(CreekVaultContractError):
        await (await _client_for(creek)).upload_job(staged.job_id)
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_vault_that_does_not_stage_is_never_polled() -> None:
    """Without 0.59 listed the poll is refused locally, before any request."""
    creek = StagedCreek(capabilities(minors=_OLDER_MINORS))

    with pytest.raises(CreekCapabilityUnsupportedError):
        await (await _client_for(creek)).upload_job(uuid.uuid4())
    assert creek.polls() == []
    await creek.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raised", "expected"),
    [
        (httpx.ReadTimeout("slow"), VaultCallTimedOutError),
        (httpx.ConnectError("gone"), VaultCallDroppedError),
    ],
    ids=["timed_out", "dropped"],
)
async def test_a_poll_that_got_no_answer_is_silence(
    raised: httpx.HTTPError, expected: type[Exception]
) -> None:
    """A poll the vault never answered raises the silence it is, never a settlement."""
    creek = StagedCreek()
    staged = await _staged(creek)
    client = await _client_for(creek)

    def silent(_request: httpx.Request) -> httpx.Response:
        raise raised

    creek.on_poll = silent

    with pytest.raises(expected):
        await client.upload_job(staged.job_id)
    await creek.aclose()


@pytest.mark.asyncio
async def test_a_poll_answered_with_something_other_than_json_is_refused() -> None:
    """A body that is not JSON at all is a contract fault, never a settlement."""
    creek = StagedCreek()
    staged = await _staged(creek)
    client = await _client_for(creek)
    creek.on_poll = lambda _request: httpx.Response(HTTPStatus.OK, content=b"<html>proxy</html>")

    with pytest.raises(CreekVaultContractError):
        await client.upload_job(staged.job_id)
    await creek.aclose()
