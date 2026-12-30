"""A staged upload, followed to its job's end (Creek contract 0.59, #4006).

From 0.59, Creek answers an upload that meets a busy vault -- a classify or link
pass holding its content lock -- with ``202 {status: "staged", job_id}`` instead
of a ``503``. The vault kept the document and files it once the pass lets go;
``GET /v1/jobs/{job_id}`` reports how that went. The privacy, overwrite and
``if_exists`` gates run inside the job, so a staged answer is pending, never
success: only the job's own ``succeeded`` says the document landed.

This module is the vocabulary of that follow-up: the minor that earns it, the
job's states and the failure codes Creek publishes for a staged upload, and the
one mapping from a finished job onto the plain vault statuses adepthood already
answers with. A failed job reads exactly as the synchronous refusal it stands in
for would have: ``document_exists`` is the existing ``name_conflict``,
``unsupported_source`` the existing ``unsupported_source``. ``purged`` has no
synchronous twin. It reads as erased: the owner erased the document before it
ran, so nothing about it is kept and nothing resends it.

Its own module rather than more of :mod:`domain.creek_vault`, which this one
imports from and which imports nothing from here.
"""

from __future__ import annotations

import enum
from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Final, Protocol, runtime_checkable
from uuid import UUID

from domain.creek_vault import HandshakeResult, VaultUploadResult, VaultUploadStatus

#: The Creek minor that stages a busy upload (Creek-Vault#2129). Declared on a
#: single-file upload, and on the poll that follows it, only to a vault whose
#: handshake lists it; a caller below it is answered ``503`` as before.
UPLOAD_STAGED_SINCE_MINOR: Final = "0.59"


class UploadJobState(enum.StrEnum):
    """Creek's published ``JobState``: where a staged upload's job has got to."""

    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"


#: The two states a job ends in; a job in any other is polled again.
TERMINAL_UPLOAD_JOB_STATES: Final = frozenset({UploadJobState.SUCCEEDED, UploadJobState.FAILED})


class UploadJobFailureCode(enum.StrEnum):
    """Why a staged upload's job failed: the ``JobFailureCode`` members 0.59 added for it.

    Attributes:
        PRIVACY_REFUSED: It would have overwritten a fragment above the
            caller's ceiling. Nothing was written; do not resend.
        DOCUMENT_EXISTS: Sent with ``if_exists: refuse``, it met a different
            document under its ``external_id``. Nothing was written.
        UNSUPPORTED_SOURCE: Not a format Creek ingests as a document.
        INVALID_REQUEST: Refused for a reason in the request itself.
        PURGED: The document was erased before the job ran, and its queued
            bytes with it. Do not resend.
    """

    PRIVACY_REFUSED = "privacy_refused"
    DOCUMENT_EXISTS = "document_exists"
    UNSUPPORTED_SOURCE = "unsupported_source"
    INVALID_REQUEST = "invalid_request"
    PURGED = "purged"


class StagedUploadErased(enum.StrEnum):
    """How a ``purged`` staged upload reads: erased, by its owner, before it ran.

    Apart from :class:`~domain.creek_vault.VaultUploadStatus` because no answer
    ever carries it: the device that sent the document was answered ``staged``
    long before, and an erasure keeps no receipt naming what was erased.
    """

    ERASED = "erased"


#: What a finished staged upload settles as.
StagedUploadSettlement = VaultUploadStatus | StagedUploadErased


@dataclass(frozen=True)
class VaultUploadJob:
    """One read of a staged upload's job: its state, and how it ended once it has.

    ``result`` is set only on ``SUCCEEDED``, and is the projection of the
    ``UploadResponse`` the synchronous upload would have answered.
    ``failure_code`` is set only on a ``FAILED`` job whose vault named one of
    :class:`UploadJobFailureCode`; ``None`` there is a fault on the vault's side.
    """

    job_id: UUID
    state: UploadJobState
    result: VaultUploadResult | None = None
    failure_code: UploadJobFailureCode | None = None


#: A failed job's code, read as the plain status its synchronous twin answers.
#: Total over :class:`UploadJobFailureCode`. ``privacy_refused`` and
#: ``invalid_request`` answer ``degraded`` because that is what the same
#: refusals answer synchronously.
STAGED_UPLOAD_SETTLEMENT_BY_CODE: Final[Mapping[UploadJobFailureCode, StagedUploadSettlement]] = (
    MappingProxyType(
        {
            UploadJobFailureCode.PRIVACY_REFUSED: VaultUploadStatus.DEGRADED,
            UploadJobFailureCode.DOCUMENT_EXISTS: VaultUploadStatus.NAME_CONFLICT,
            UploadJobFailureCode.UNSUPPORTED_SOURCE: VaultUploadStatus.UNSUPPORTED_SOURCE,
            UploadJobFailureCode.INVALID_REQUEST: VaultUploadStatus.DEGRADED,
            UploadJobFailureCode.PURGED: StagedUploadErased.ERASED,
        }
    )
)


def serves_staged_uploads(handshake: HandshakeResult) -> bool:
    """Whether a vault's handshake lists the minor that stages a busy upload."""
    return handshake.serves_minor(UPLOAD_STAGED_SINCE_MINOR)


def staged_upload_settlement(job: VaultUploadJob) -> StagedUploadSettlement | None:
    """How a staged upload settled, or ``None`` while its job is still going.

    A succeeded job whose result is not a stored document -- one this build
    could not verify -- reads ``degraded``, as the same body would synchronously:
    success is only ever reported for a write adepthood can name.
    """
    if job.state is UploadJobState.SUCCEEDED:
        return _succeeded(job.result)
    if job.state is UploadJobState.FAILED:
        return _failed(job.failure_code)
    return None


def _succeeded(result: VaultUploadResult | None) -> VaultUploadStatus:
    """A succeeded job: accepted only for a stored document."""
    landed = result is not None and result.stored
    return VaultUploadStatus.ACCEPTED if landed else VaultUploadStatus.DEGRADED


def _failed(code: UploadJobFailureCode | None) -> StagedUploadSettlement:
    """A failed job: its code's status, or degraded for a codeless fault."""
    if code is None:
        return VaultUploadStatus.DEGRADED
    return STAGED_UPLOAD_SETTLEMENT_BY_CODE[code]


@runtime_checkable
class StagedUploadJobReader(Protocol):
    """A client that can read a staged upload's job (the HTTP adapter)."""

    async def upload_job(self, job_id: UUID, /) -> VaultUploadJob:
        """Read one staged upload's job."""
