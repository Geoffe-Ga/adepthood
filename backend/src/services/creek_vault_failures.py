"""What a vault answer that was not a success means, and what to raise for it.

Split out of :mod:`services.creek_vault_client` (#3513). Every ``/v1`` route is
classified here by one rule, the vault's own error code first and the status
class second, and the static message each capability raises with is interned
here so none of them can quote vault-supplied text. Nothing in this module
sends anything: it is handed a response and answers with an exception or a
degrade reason.
"""

from __future__ import annotations

import enum
from collections.abc import Mapping
from http import HTTPStatus

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekVaultAuthError,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultRateLimitedError,
    CreekVaultUnavailableError,
    VaultErrorCode,
    signals_rate_limit,
)
from services.creek_vault_payload import (
    _CALL_FAILED,
    _CREDENTIAL_REJECTED,
    _REQUEST_REJECTED,
    _RESPONSE_UNREADABLE,
    _capability_message,
)
from services.creek_vault_retry_after import read_retry_after_seconds


class HandshakeDegradeReason(enum.StrEnum):
    """Why a handshake degraded to :meth:`HandshakeResult.unavailable`.

    Callers still see exactly one degraded state -- that is the whole point of
    the unavailable result -- but operators need these apart: a contract-version
    skew is a coordination problem with a specific remedy (align the two pins),
    while an unreachable vault is an infrastructure problem, and a malformed
    payload is a vault bug. Values are the wire strings telemetry counts by, so
    they are part of this module's contract and must not be reworded casually.

    ``UNREACHABLE`` is the widest of these and its name still slightly
    overstates it: a 500 (a vault-side fault) lands there too, so telemetry
    should read it as "the call did not complete", not strictly as "the network
    is down".

    ``TIMED_OUT`` and ``AUTH`` are each carved out of exactly that width, and
    both sit after the members that predate them because these values are
    appended, never inserted or reordered -- they are the strings telemetry
    counts by, so moving one silently re-labels a historical series.

    A refused connection and a probe that ran out of time are both "no usable
    vault" to a caller, but they are not the same problem: a refusal says nothing
    answered, while a timeout says something did answer and then could not
    finish, so one remedy is to restore the vault and the other is to give it
    capacity. Collapsed together, the second reads as the first and sends an
    operator hunting a network that is perfectly fine.

    ``AUTH`` splits off for the same shape of reason. A refused credential and an
    unreachable vault are both "no usable vault" too, but their remedies are
    opposite: rotate a key, or go and see whether the vault is up. Collapsed
    together -- as they were -- an operator whose key was rotated out from under
    them spends the incident checking a network that is perfectly healthy.
    """

    UNREACHABLE = "unreachable"
    MALFORMED_PAYLOAD = "malformed_payload"
    INCOMPATIBLE_VERSION = "incompatible_version"
    VAULT_REPORTED_UNAVAILABLE = "vault_reported_unavailable"
    TIMED_OUT = "timed_out"
    AUTH = "auth"


# Statuses that mean "your credential was refused" rather than "the vault is
# missing". Checked before any body parsing, since a gateway rejecting the
# bearer will not answer in the vault's error vocabulary at all.
_CREDENTIAL_REJECTED_STATUSES: frozenset[int] = frozenset(
    {HTTPStatus.UNAUTHORIZED, HTTPStatus.FORBIDDEN}
)

# The two 4xx statuses that are *not* a statement about the request we sent.
# The rest of the 4xx range faults our payload, but 408 says the vault's own
# clock ran out waiting and 429 says it is shedding load: both are "come back
# later" -- an availability story identical to a 5xx, and both are cured by
# waiting rather than by changing anything in adepthood. Classifying them as
# contract defects would send an operator hunting a bug that is not there.
_RETRYABLE_CLIENT_STATUSES: frozenset[int] = frozenset(
    {HTTPStatus.REQUEST_TIMEOUT, HTTPStatus.TOO_MANY_REQUESTS}
)

# Vault error codes that mean adepthood got the call wrong -- a bad payload, a
# capability we should not have claimed, a version we should not have pinned, a
# path this server does not serve, or a request for material above the ceiling
# that was declared. Every one of them is fixed by changing adepthood, so they
# map to a contract error, and Creek's own ``retry-policy.json`` marks all five
# terminal: retrying without changing the request cannot help.
#
# ``UNSUPPORTED_SOURCE`` (#3771) joins them on the same rule: a ``415`` refusing
# the file's type is answered the same way however often it is sent.
#
# ``NOT_FOUND`` is a *routing* code in Creek's vocabulary -- no such endpoint --
# and is never emitted for a vault object, so it faults our URL rather than
# reporting an absent vault. ``PRIVACY_REFUSED`` means we asked for material
# above the declared ceiling, which is likewise ours to correct.
#
# ``TEMPORARILY_UNAVAILABLE`` and ``UNAVAILABLE`` are deliberately absent: both
# are the vault reporting on *itself*, which is an availability fault, and that
# is the same rule that kept the first of them out from the start.
_CONTRACT_ERROR_CODES: frozenset[VaultErrorCode] = frozenset(
    {
        VaultErrorCode.INVALID_REQUEST,
        VaultErrorCode.UNSUPPORTED_CAPABILITY,
        VaultErrorCode.INCOMPATIBLE_VERSION,
        VaultErrorCode.PRIVACY_REFUSED,
        VaultErrorCode.NOT_FOUND,
        VaultErrorCode.UNSUPPORTED_SOURCE,
    }
)


# The static, capability-named messages the ingest, wheel, and reflection paths
# may raise with, interned so each is value-identical wherever it is used.
_INGEST_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.JOURNAL)
_INGEST_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.JOURNAL)
_CREDENTIAL_REJECTED_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.JOURNAL)
_JOURNAL_WITHDRAW_FAILED_MESSAGE = _capability_message(
    _CALL_FAILED, CreekCapability.JOURNAL_WITHDRAW
)
_JOURNAL_WITHDRAW_REJECTED_MESSAGE = _capability_message(
    _REQUEST_REJECTED, CreekCapability.JOURNAL_WITHDRAW
)
_JOURNAL_WITHDRAW_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.JOURNAL_WITHDRAW
)
_UPLOAD_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.UPLOAD)
_UPLOAD_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.UPLOAD)
_UPLOAD_CREDENTIAL_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.UPLOAD)
_UPLOAD_BUNDLE_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.UPLOAD_BUNDLE)
_UPLOAD_BUNDLE_REJECTED_MESSAGE = _capability_message(
    _REQUEST_REJECTED, CreekCapability.UPLOAD_BUNDLE
)
_UPLOAD_BUNDLE_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.UPLOAD_BUNDLE
)
_VOICE_DRAFT_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.VOICE_DRAFTS)
_VOICE_DRAFT_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.VOICE_DRAFTS)
_VOICE_DRAFT_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.VOICE_DRAFTS
)
_LETTER_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.LETTERS)
_LETTER_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.LETTERS)
_LETTER_CREDENTIAL_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.LETTERS)
_WHEEL_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.WHEEL)
_REFLECT_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.REFLECT)
_PIPELINE_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.PIPELINE)
_PIPELINE_UNREADABLE_MESSAGE = _capability_message(_RESPONSE_UNREADABLE, CreekCapability.PIPELINE)


def _vault_error_code(response: httpx.Response) -> VaultErrorCode | None:
    """Read the vault's own error code from an error body, parsing only what we know.

    Four narrowing steps, each of which fails to ``None`` rather than raising: a
    body that is not JSON, JSON that is not an object, a ``code`` that is not a
    string, and a string that is not one of :class:`VaultErrorCode`'s members.
    The last step is the security-relevant one -- an unrecognized code is
    *dropped*, never stored or echoed, so a compromised vault cannot inject text
    (control characters and all) into an exception message or a log record.
    """
    try:
        payload = response.json()
    except ValueError:
        return None
    if not isinstance(payload, Mapping):
        return None
    return _coerce_error_code(payload.get("code"))


def _coerce_error_code(raw: object) -> VaultErrorCode | None:
    """Map a wire ``code`` string onto our enum, dropping anything unrecognized."""
    if not isinstance(raw, str):
        return None
    try:
        return VaultErrorCode(raw)
    except ValueError:
        return None


def _availability_failure(
    response: httpx.Response, message: str, code: VaultErrorCode | None = None
) -> CreekVaultError:
    """Return the availability failure *response* reports: a wait, or an absence.

    The single place that distinction is made -- every ``/v1`` route, coded
    and uncoded path alike -- which is what keeps the two model-backed routes
    from telling a writer two stories about one cap (Creek-Vault#1903 step 6).

    A wait on the vault's own ``rate_limited`` code, whatever status carried
    it (code first, as its callers document), or on a bare ``429`` -- an
    intermediary's shed carries no code to misattribute. Since the 0.21 pin
    both routes send the code. The full argument is in
    :mod:`tests.test_creek_vault_rate_limited`.

    Args:
        response: The non-2xx answer being classified.
        message: The static, capability-named message to raise with.
        code: The vault's own reason, when it named one we recognize.

    Returns:
        :class:`CreekVaultRateLimitedError` for a 429 or a ``rate_limited`` code, else
        :class:`CreekVaultUnavailableError` -- the same degrade for every
        existing caller, since the first is a subclass of the second.
    """
    kind = (
        CreekVaultRateLimitedError
        if signals_rate_limit(response.status_code, code)
        else CreekVaultUnavailableError
    )
    return kind(message, code=code, retry_after_seconds=read_retry_after_seconds(response.headers))


def _faults_our_request(response: httpx.Response) -> bool:
    """Return whether an uncoded status blames the request adepthood sent.

    True for the 4xx range, minus :data:`_RETRYABLE_CLIENT_STATUSES` -- a
    throttled or timed-out call says nothing about the payload, so treating it
    as a contract defect would be a false accusation an operator then has to
    disprove.
    """
    return response.is_client_error and response.status_code not in _RETRYABLE_CLIENT_STATUSES


def _write_failure(
    response: httpx.Response,
    *,
    call_failed: str,
    request_rejected: str,
    credential_rejected: str,
) -> CreekVaultError:
    """Classify a non-2xx write response into the failure it actually is.

    Shared by both write capabilities -- journal ingest and document upload --
    because the *classification* is a property of the answer rather than of what
    was being written. Only the three static messages differ, and they are
    parameters precisely so each capability names itself in what it raises.

    The order encodes what each answer tells an operator to do:

    1. A code we recognize is authoritative over the status class. Creek
       publishes ``privacy_refused`` at 403, and 403 is also a
       credential-rejected status -- so deciding on status first reported a
       privacy refusal as a rejected credential, sending an operator to rotate
       a key that was never refused while the actual remedy (ask for less
       material) went unmentioned. The read paths consulted the code first for
       exactly this reason; this path now matches them.
    2. With no readable code, a credential-rejected status is a configuration
       fault with its own remedy. This is where the status-first rule was
       genuinely right and is kept: a gateway that rejects our bearer never
       reaches the vault's error vocabulary, so an uncoded 401 or 403 really is
       a credential problem.
    3. Otherwise the status class decides: a 4xx means the vault faulted the
       request we sent (ours to fix), and everything else -- 5xx, a redirect we
       refuse to follow -- means the call did not land (not ours).
       :data:`_RETRYABLE_CLIENT_STATUSES` is the documented exception to that
       rule: two 4xx statuses describe the vault's own state rather than our
       request, so they answer to the availability story instead.
    """
    code = _vault_error_code(response)
    if code is not None:
        return (
            CreekVaultContractError(request_rejected, code=code)
            if code in _CONTRACT_ERROR_CODES
            else _availability_failure(response, call_failed, code)
        )
    return _uncoded_write_failure(
        response,
        call_failed=call_failed,
        request_rejected=request_rejected,
        credential_rejected=credential_rejected,
    )


def _failure_degrade_reason(exc: Exception) -> HandshakeDegradeReason:
    """Attribute a handshake call failure to AUTH or to the availability story.

    Folded into the existing catch-all rather than added as its own ``except``:
    ``httpx.HTTPStatusError`` is an ``httpx.HTTPError`` and so already inside
    :data:`_HTTP_CALL_FAILED_ERRORS`, and a separate clause only added a branch
    that put the caller over the repo's complexity budget.
    """
    if isinstance(exc, httpx.HTTPStatusError):
        return _status_degrade_reason(exc.response)
    return HandshakeDegradeReason.UNREACHABLE


def _status_degrade_reason(response: httpx.Response) -> HandshakeDegradeReason:
    """Attribute a non-2xx handshake status to AUTH or to the availability story.

    Code first, then status -- the same rule the read and write paths follow,
    and for the same reason. Creek publishes ``privacy_refused`` at 403, which
    is also a credential-rejected status, so deciding on status alone would
    report a refusal as a bad key here exactly as it used to on the write path.
    Only an *uncoded* 401 or 403 is a credential problem: a gateway that rejects
    our bearer never reaches the vault's error vocabulary.
    """
    if (
        _vault_error_code(response) is None
        and response.status_code in _CREDENTIAL_REJECTED_STATUSES
    ):
        return HandshakeDegradeReason.AUTH
    return HandshakeDegradeReason.UNREACHABLE


def _uncoded_write_failure(
    response: httpx.Response,
    *,
    call_failed: str,
    request_rejected: str,
    credential_rejected: str,
) -> CreekVaultError:
    """Classify a write error from its status class, having read no usable code.

    The sibling of :func:`_uncoded_read_failure`, and split out for the same
    reason it was: "which code is this" and "what does this status mean" fail
    for unrelated reasons, and keeping them in one function put it over the
    repo's complexity budget.
    """
    if response.status_code in _CREDENTIAL_REJECTED_STATUSES:
        return CreekVaultAuthError(credential_rejected)
    if _faults_our_request(response):
        return CreekVaultContractError(request_rejected)
    return _availability_failure(response, call_failed)


def _ingest_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed journal ingest, naming the JOURNAL capability."""
    return _write_failure(
        response,
        call_failed=_INGEST_FAILED_MESSAGE,
        request_rejected=_INGEST_REJECTED_MESSAGE,
        credential_rejected=_CREDENTIAL_REJECTED_MESSAGE,
    )


def _upload_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed document upload, naming the UPLOAD capability.

    Shares :func:`_write_failure` with journal ingest rather than reimplementing
    the ordering, because how an answer is classified is a property of the answer
    and not of what was being written. Only the three static messages differ, so
    an operator still learns which capability failed from the message alone.
    """
    return _write_failure(
        response,
        call_failed=_UPLOAD_FAILED_MESSAGE,
        request_rejected=_UPLOAD_REJECTED_MESSAGE,
        credential_rejected=_UPLOAD_CREDENTIAL_MESSAGE,
    )


def _upload_bundle_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed bundle upload as a document upload's, under its own capability."""
    return _write_failure(
        response,
        call_failed=_UPLOAD_BUNDLE_FAILED_MESSAGE,
        request_rejected=_UPLOAD_BUNDLE_REJECTED_MESSAGE,
        credential_rejected=_UPLOAD_BUNDLE_CREDENTIAL_MESSAGE,
    )


def _journal_withdraw_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a journal withdrawal failure under its own capability."""
    return _write_failure(
        response,
        call_failed=_JOURNAL_WITHDRAW_FAILED_MESSAGE,
        request_rejected=_JOURNAL_WITHDRAW_REJECTED_MESSAGE,
        credential_rejected=_JOURNAL_WITHDRAW_CREDENTIAL_MESSAGE,
    )


def _voice_draft_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed Voice Draft PUT or DELETE under its own capability."""
    return _write_failure(
        response,
        call_failed=_VOICE_DRAFT_FAILED_MESSAGE,
        request_rejected=_VOICE_DRAFT_REJECTED_MESSAGE,
        credential_rejected=_VOICE_DRAFT_CREDENTIAL_MESSAGE,
    )


def _letter_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed letter under its own capability.

    A write: the vault stores the letter it writes, so the write classifier
    applies -- ``privacy_refused`` at 403 is a refusal, not a rejected key.
    """
    return _write_failure(
        response,
        call_failed=_LETTER_FAILED_MESSAGE,
        request_rejected=_LETTER_REJECTED_MESSAGE,
        credential_rejected=_LETTER_CREDENTIAL_MESSAGE,
    )


def _coded_read_failure(
    capability: CreekCapability, code: VaultErrorCode, response: httpx.Response
) -> CreekVaultError:
    """Classify a read error from the code the vault itself named.

    Total by construction: :data:`_CONTRACT_ERROR_CODES` names the codes that
    fault adepthood's own call, and everything else falls through to the
    availability story -- which today is exactly ``unavailable`` and
    ``temporarily_unavailable``, the two codes with which a vault reports on
    itself. Fall-through rather than a second membership test for the reason
    :func:`_ingest_failure` already gives: a code this module has not classified
    is far more likely a vault naming its own condition than a defect in our
    request, and guessing "contract" sends someone hunting a bug that is not
    there. The code travels on the error either way, since it is one of our own
    members by the time it gets here.

    *response* is carried through only so :func:`_availability_failure` can see
    the status, which is what tells a cap from an absence.
    """
    if code in _CONTRACT_ERROR_CODES:
        return CreekVaultContractError(
            _capability_message(_REQUEST_REJECTED, capability), code=code
        )
    return _availability_failure(response, _capability_message(_CALL_FAILED, capability), code)


def _uncoded_read_failure(capability: CreekCapability, response: httpx.Response) -> CreekVaultError:
    """Classify a read error from its status class, having read no usable code.

    A refused credential is still a credential to rotate; a 4xx that is not one
    of :data:`_RETRYABLE_CLIENT_STATUSES` still faults the request adepthood
    sent; everything else -- a 5xx, a redirect we refuse to follow -- means the
    call did not land.
    """
    if response.status_code in _CREDENTIAL_REJECTED_STATUSES:
        return CreekVaultAuthError(_capability_message(_CREDENTIAL_REJECTED, capability))
    if _faults_our_request(response):
        return CreekVaultContractError(_capability_message(_REQUEST_REJECTED, capability))
    return _availability_failure(response, _capability_message(_CALL_FAILED, capability))


def _read_failure(capability: CreekCapability, response: httpx.Response) -> CreekVaultError:
    """Classify a non-2xx response on any ``/v1`` read into the failure it actually is.

    One classifier parameterized by capability rather than one per read: the rule
    below is a property of Creek's error envelope, which every read answers in,
    so a per-capability copy would only be a second place for it to drift. The
    capability enters solely through the static message each branch names.

    The error **code** is consulted first and the status class only after. Creek
    publishes ``privacy_refused`` at 403, and 403 is in
    :data:`_CREDENTIAL_REJECTED_STATUSES`, so a status-first rule would report a
    privacy refusal as a rejected credential -- sending an operator to rotate a
    key that was never refused, while the actual remedy (ask for less material)
    goes unmentioned. Reading the code first is what makes the two answers
    distinguishable at all.

    Code first, status second is now the rule on **every** ``/v1`` path rather
    than a read-path convention: the reads held that order first, and
    :func:`_write_failure` and :func:`_status_degrade_reason` were aligned to it,
    so the same misreport is no longer reachable from a write or from the
    handshake either. What survives of the status-first rule, on all three paths,
    is its one sound case -- an *uncoded* credential status really is a credential
    to rotate, because a gateway that rejects our bearer never reaches the vault's
    error vocabulary.
    """
    code = _vault_error_code(response)
    if code is not None:
        return _coded_read_failure(capability, code, response)
    return _uncoded_read_failure(capability, response)
