"""The wire half of a staged upload (Creek 0.59, #4006): its 202 and its job's status.

Both bodies are parsed strictly. A staged answer is the vault's promise to file
a document later, and the job's status is the only word on whether it did, so
anything but the published shape -- an extra field, an echo that does not match
what was sent, an unknown state or code -- is a contract fault rather than a
guess. Neither parser ever reports a document as stored on its own say-so: the
staged body yields a job handle, and a job's ``result`` goes through the same
two-halves rule the synchronous upload's body does.

Kept out of :mod:`services.creek_vault_client` so that module grows by the
call alone.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from typing import Final, Protocol
from uuid import UUID

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    CreekVaultError,
    VaultStagedUpload,
    VaultUploadRequest,
    VaultUploadResult,
    WireTierCeiling,
    wire_ceiling_for,
)
from domain.vault_upload_staged import UploadJobFailureCode, UploadJobState, VaultUploadJob
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS, HTTP_CALL_TIMED_OUT_ERRORS
from services.creek_vault_payload import _parse_http_upload_result
from services.creek_vault_telemetry import (
    VaultCallDroppedError,
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    record_vault_outcome,
)

#: The ``status`` of Creek's ``UploadStagedResponse``.
STAGED_STATUS: Final = "staged"

#: Every field ``UploadStagedResponse`` publishes, each required.
_STAGED_FIELDS: Final = frozenset({"status", "tier_ceiling", "external_id", "job_id"})

#: The ``status`` of a job status the vault could look up.
_JOB_OK_STATUS: Final = "ok"
_JOB_REQUIRED_FIELDS: Final = frozenset({"status", "job_id", "state"})
_JOB_FIELDS: Final = _JOB_REQUIRED_FIELDS | {"failure_code", "result"}

#: The ``JobFailureCode`` members 0.59 publishes that name no upload outcome.
#: Published, so no fault; read as no code.
_OTHER_PUBLISHED_FAILURE_CODES: Final = frozenset(
    {"request_key_rejected", "busy", "inference_unavailable", "interrupted"}
)

#: The published states and upload codes, by their wire spelling.
_STATES: Final = {state.value: state for state in UploadJobState}
_UPLOAD_CODES: Final = {code.value: code for code in UploadJobFailureCode}

#: The route a staged upload's job is read on.
JOBS_PATH: Final = "/v1/jobs"

_POLL_FAILED_MESSAGE: Final = "creek vault upload job poll failed"
_POLL_UNSUPPORTED_MESSAGE: Final = "creek vault does not stage uploads"
_STAGED_MALFORMED: Final = "creek vault staged upload answer was not the published shape"
_JOB_MALFORMED: Final = "creek vault upload job status was not the published shape"


def _job_id(raw: object, message: str) -> UUID:
    """A published UUID job id, or the contract fault ``message``."""
    if not isinstance(raw, str):
        raise CreekVaultContractError(message)
    try:
        return UUID(raw)
    except ValueError:
        raise CreekVaultContractError(message) from None


def staged_upload_from(payload: object, request: VaultUploadRequest) -> VaultStagedUpload | None:
    """Read a ``202 staged`` answer to ``request``, or ``None`` for any other body.

    A body whose ``status`` is not ``staged`` is left to the ordinary upload
    parser. One that says ``staged`` must be exactly the four published fields,
    echoing the ceiling the call declared and the id it sent.
    """
    if not isinstance(payload, Mapping) or payload.get("status") != STAGED_STATUS:
        return None
    if not _echoes(payload, request):
        raise CreekVaultContractError(_STAGED_MALFORMED)
    job_id = _job_id(payload["job_id"], _STAGED_MALFORMED)
    return VaultStagedUpload(external_id=request.external_id, job_id=job_id)


def _echoes(payload: Mapping[str, object], request: VaultUploadRequest) -> bool:
    """Whether a staged body is the four published fields, echoing what was sent."""
    return (
        frozenset(payload) == _STAGED_FIELDS
        and payload["tier_ceiling"] == wire_ceiling_for(request.tier_ceiling).value
        and payload["external_id"] == request.external_id
    )


def upload_answer_from(
    payload: object, request: VaultUploadRequest
) -> VaultUploadResult | VaultStagedUpload:
    """Read a 2xx upload answer: a staged job handle, or the upload's own result.

    Counted here: a staged answer and a stored result are a success, a result
    that is not stored a schema failure.
    """
    staged = staged_upload_from(payload, request)
    if staged is not None:
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.UPLOAD)
        return staged
    result = _parse_http_upload_result(payload)
    outcome = (
        VaultTelemetryOutcome.SUCCESS if result.stored else VaultTelemetryOutcome.SCHEMA_FAILURE
    )
    record_vault_outcome(outcome, CreekCapability.UPLOAD)
    return result


def _state(raw: object) -> UploadJobState:
    """A published job state, or a contract fault."""
    state = _STATES.get(raw) if isinstance(raw, str) else None
    if state is None:
        raise CreekVaultContractError(_JOB_MALFORMED)
    return state


def _failure_code(raw: object, state: UploadJobState) -> UploadJobFailureCode | None:
    """A failed job's upload code; ``None`` for no code or another published one."""
    if raw is None:
        return None
    if state is not UploadJobState.FAILED or not isinstance(raw, str):
        raise CreekVaultContractError(_JOB_MALFORMED)
    return _upload_code(raw)


def _upload_code(raw: str) -> UploadJobFailureCode | None:
    """A published code as an upload code, ``None`` for another published one."""
    if raw in _OTHER_PUBLISHED_FAILURE_CODES:
        return None
    code = _UPLOAD_CODES.get(raw)
    if code is None:
        raise CreekVaultContractError(_JOB_MALFORMED)
    return code


def _result(raw: object, state: UploadJobState) -> VaultUploadResult | None:
    """A succeeded job's upload result; a result on any other state is a fault."""
    if state is UploadJobState.SUCCEEDED:
        if not isinstance(raw, Mapping):
            raise CreekVaultContractError(_JOB_MALFORMED)
        return _parse_http_upload_result(raw)
    if raw is not None:
        raise CreekVaultContractError(_JOB_MALFORMED)
    return None


def upload_job_from(payload: object, job_id: UUID) -> VaultUploadJob:
    """Read the status of the upload job ``job_id``, strictly.

    The published ``JobStatusResponse``: ``status: "ok"``, the job id asked
    for, a ``JobState``, a ``failure_code`` only on a failed job, and a
    ``result`` only on a succeeded one.
    """
    if not isinstance(payload, Mapping):
        raise CreekVaultContractError(_JOB_MALFORMED)
    fields = frozenset(payload)
    if not _JOB_REQUIRED_FIELDS <= fields <= _JOB_FIELDS:
        raise CreekVaultContractError(_JOB_MALFORMED)
    if payload["status"] != _JOB_OK_STATUS:
        raise CreekVaultContractError(_JOB_MALFORMED)
    if _job_id(payload["job_id"], _JOB_MALFORMED) != job_id:
        raise CreekVaultContractError(_JOB_MALFORMED)
    state = _state(payload["state"])
    return VaultUploadJob(
        job_id=job_id,
        state=state,
        result=_result(payload.get("result"), state),
        failure_code=_failure_code(payload.get("failure_code"), state),
    )


class UploadJobTransport(Protocol):
    """The adapter's one authorized way onto the wire, bound to the 0.59 poll."""

    def __call__(
        self, method: str, url: str, /, *, ceiling: WireTierCeiling
    ) -> Awaitable[httpx.Response]:
        """Send one request at ``ceiling`` and return the vault's answer."""


#: The adapter's read classifier for a non-2xx answer.
ReadFailure = Callable[[CreekCapability, httpx.Response], CreekVaultError]


def _decoded(response: httpx.Response) -> object:
    """The answer's JSON, or ``None`` when it is not JSON at all."""
    try:
        decoded: object = response.json()
    except ValueError:
        return None
    return decoded


async def read_upload_job(
    send: UploadJobTransport,
    url: str,
    job_id: UUID,
    *,
    served: bool,
    read_failure: ReadFailure,
) -> VaultUploadJob:
    """``GET`` one staged upload's job and read its status strictly.

    A vault that does not stage (``served`` false) gets no request at all. A
    call that ran out of time or dropped is raised as the silence it is, each
    ``from None``; a non-2xx is classified by the adapter's ``read_failure``.
    """
    if not served:
        raise CreekCapabilityUnsupportedError(_POLL_UNSUPPORTED_MESSAGE)
    try:
        response = await send("GET", f"{url}{JOBS_PATH}/{job_id}", ceiling=WireTierCeiling.PERSONAL)
    except HTTP_CALL_TIMED_OUT_ERRORS:
        raise VaultCallTimedOutError(_POLL_FAILED_MESSAGE) from None
    except HTTP_CALL_FAILED_ERRORS:
        raise VaultCallDroppedError(_POLL_FAILED_MESSAGE) from None
    if not response.is_success:
        raise read_failure(CreekCapability.UPLOAD, response) from None
    return upload_job_from(_decoded(response), job_id)
