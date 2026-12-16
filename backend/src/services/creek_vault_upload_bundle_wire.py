"""The wire half of Creek's bundle upload (contract 0.58, Creek-Vault#2309, #3884).

``POST /v1/upload-bundles`` takes ``UploadBundleRequest`` -- the ZIP's bytes,
the tier every member is filed at, an optional timestamp, and 1 to 500 declared
members -- and answers ``UploadBundleResponse``: one row per declared member, in
declared order. This module builds the body, sends it, and reads the answer
into :mod:`domain.vault_upload_bundle` values.

**Gated on both halves of the handshake.** ``upload-bundle`` advertised and 0.58
listed (:func:`~domain.vault_upload_bundle.upload_bundle_offered`). A vault that
offers neither is sent nothing.

**The managed ceiling holds.** A bundle is one request, so it is held to the
same 1 MiB managed replay ceiling one upload is
(:func:`~services.creek_vault_upload_limits.guard_managed_upload_body`), checked
before anything is sent.

**Strict, and checked against what was declared.** The rows mirror the
published schema field for field and forbid anything else, and they must name
the declared members -- the same path and the same ``external_id`` -- in the
declared order. A row out of place, missing or extra refuses the *whole* answer
as :class:`~domain.creek_vault.CreekVaultPayloadError`: a row matched to the
wrong member would put one note's receipt under another's name.

**Nothing here logs, and nothing a vault sent reaches an exception.**
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, Literal, Protocol

import httpx
from pydantic import BaseModel, ConfigDict, ValidationError

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    CreekVaultPayloadError,
    VaultErrorCode,
    WireTierCeiling,
    wire_ceiling_for,
)
from domain.vault_upload_bundle import (
    STORED_OUTCOMES,
    VaultBundleMemberOutcome,
    VaultUploadBundleMember,
    VaultUploadBundleMemberResult,
    VaultUploadBundleRequest,
    VaultUploadBundleResult,
)
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS, HTTP_CALL_TIMED_OUT_ERRORS
from services.creek_vault_payload import _is_storable_ref as is_storable_ref
from services.creek_vault_telemetry import (
    VaultCallDroppedError,
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    record_vault_outcome,
)
from services.creek_vault_upload_limits import guard_managed_upload_body

#: Where a bundle is sent, relative to the configured base URL.
UPLOAD_BUNDLES_PATH: Final = "/v1/upload-bundles"

# The static messages, built the way every other capability's are.
UPLOAD_BUNDLE_FAILED_MESSAGE: Final = (
    f"creek vault call failed: {CreekCapability.UPLOAD_BUNDLE.value}"
)
UPLOAD_BUNDLE_UNSUPPORTED_MESSAGE: Final = (
    f"creek vault capability unsupported: {CreekCapability.UPLOAD_BUNDLE.value}"
)
UPLOAD_BUNDLE_UNREADABLE_MESSAGE: Final = (
    f"creek vault returned an unreadable response: {CreekCapability.UPLOAD_BUNDLE.value}"
)

_CLOSED: Final = ConfigDict(extra="forbid", strict=True, frozen=True)


class _WireMember(BaseModel):
    """``UploadBundleMemberResult``: six fields, three of them optional."""

    model_config = _CLOSED

    path: str
    external_id: str
    outcome: VaultBundleMemberOutcome
    fragment_id: str | None = None
    affected_fragment_ids: list[str] | None = None
    code: str | None = None


class _WireAnswer(BaseModel):
    """``UploadBundleResponse``: the envelope and one row per member."""

    model_config = _CLOSED

    status: Literal["ok"]
    tier_ceiling: Literal["open", "personal"]
    members: list[_WireMember]


def upload_bundle_body(
    request: VaultUploadBundleRequest, tier: WireTierCeiling
) -> Mapping[str, object]:
    """Map a bundle onto the published ``UploadBundleRequest`` fields, and no more.

    ``tier`` is resolved by the caller through
    :func:`~domain.creek_vault.wire_ceiling_for`, so an intimate bundle is
    refused while its bytes are still a field on a frozen dataclass.
    """
    return {
        "content_base64": request.content_base64,
        "tier": tier.value,
        "timestamp": request.created_at.isoformat(),
        "members": [
            {"path": member.path, "external_id": member.external_id} for member in request.members
        ],
    }


def _known_code(raw: str | None) -> VaultErrorCode | None:
    """A refusal code adepthood recognizes, or ``None`` for any other string."""
    if raw is None:
        return None
    try:
        return VaultErrorCode(raw)
    except ValueError:
        return None


def _consistent(row: _WireMember) -> bool:
    """Whether a row's optional fields fit its outcome.

    A code belongs to a refusal alone, and a fragment to a stored outcome alone.
    """
    if row.code is not None and row.outcome is not VaultBundleMemberOutcome.REFUSED:
        return False
    return row.fragment_id is None or row.outcome in STORED_OUTCOMES


def _storable(fragment_id: str | None) -> str | None:
    """The fragment id when it is storable, else ``None``.

    A stored row without one keeps no id, which the member's status reads as
    degraded rather than inventing one.
    """
    return fragment_id if fragment_id is not None and is_storable_ref(fragment_id) else None


def _member_result(row: _WireMember) -> VaultUploadBundleMemberResult | None:
    """Read one row, or ``None`` when it is not internally consistent."""
    if not _consistent(row):
        return None
    return VaultUploadBundleMemberResult(
        outcome=row.outcome, fragment_id=_storable(row.fragment_id), code=_known_code(row.code)
    )


def _matched(
    row: _WireMember, member: VaultUploadBundleMember
) -> VaultUploadBundleMemberResult | None:
    """Read ``row`` as the answer for ``member``, or ``None`` if it names another member.

    The same path and the same id, or the row is somebody else's.
    """
    if row.path != member.path or row.external_id != member.external_id:
        return None
    return _member_result(row)


def _matched_rows(
    rows: Sequence[_WireMember], declared: Sequence[VaultUploadBundleMember]
) -> tuple[VaultUploadBundleMemberResult, ...] | None:
    """Every row read against its declared member, or ``None`` if any does not fit."""
    if len(rows) != len(declared):
        return None
    matched = tuple(result for result in map(_matched, rows, declared) if result is not None)
    return matched if len(matched) == len(declared) else None


def upload_bundle_result_from(
    body: bytes, declared: Sequence[VaultUploadBundleMember]
) -> VaultUploadBundleResult | None:
    """Parse one answer against the declared members, or ``None`` if it does not fit.

    ``None`` rather than a raise, so the caller's refusal is raised outside this
    ``except`` and no :class:`~pydantic.ValidationError` -- which quotes the
    input it refused -- rides along as its ``__context__``.
    """
    try:
        answer = _WireAnswer.model_validate_json(body)
    except ValidationError:
        return None
    members = _matched_rows(answer.members, declared)
    if members is None:
        return None
    return VaultUploadBundleResult(members=members)


class UploadBundleTransport(Protocol):
    """The adapter's one authorized, deadlined way onto the wire, bound to 0.58."""

    def __call__(
        self, method: str, url: str, json_body: Mapping[str, object], /, *, ceiling: WireTierCeiling
    ) -> Awaitable[httpx.Response]:
        """Send one request at ``ceiling`` and return the vault's answer."""


#: The adapter's write classifier for a non-2xx answer.
WriteFailure = Callable[[httpx.Response], CreekVaultError]


async def _post(
    send: UploadBundleTransport, url: str, body: Mapping[str, object], ceiling: WireTierCeiling
) -> httpx.Response:
    """``POST`` ``body``, normalizing a call that did not land.

    A call that ran out of time is :class:`VaultCallTimedOutError` and one whose
    connection failed :class:`VaultCallDroppedError`: both are silence, which
    the upload service answers with a wait. Each is raised ``from None``.
    """
    try:
        return await send("POST", url, body, ceiling=ceiling)
    except HTTP_CALL_TIMED_OUT_ERRORS:
        raise VaultCallTimedOutError(UPLOAD_BUNDLE_FAILED_MESSAGE) from None
    except HTTP_CALL_FAILED_ERRORS:
        raise VaultCallDroppedError(UPLOAD_BUNDLE_FAILED_MESSAGE) from None


@dataclass(frozen=True)
class UploadBundleRoute:
    """Where one bundle goes, and the two facts about that vault the send obeys.

    Attributes:
        base_url: The vault's configured base URL.
        supported: Whether its handshake offered bundles at 0.58.
        managed: Whether it is a managed vault, held to the replay ceiling.
    """

    base_url: str
    supported: bool
    managed: bool


async def send_upload_bundle(
    send: UploadBundleTransport,
    route: UploadBundleRoute,
    request: VaultUploadBundleRequest,
    *,
    write_failure: WriteFailure,
) -> VaultUploadBundleResult:
    """Send ``POST /v1/upload-bundles`` and report how the exchange ended.

    A vault that does not offer the call gets no request at all. The ceiling
    and the tier are resolved, and the managed ceiling checked, before anything
    is sent. A success is counted here; every failure is raised, for the
    caller's counting wrapper.

    Raises:
        CreekCapabilityUnsupportedError: When the vault does not offer the call.
        CreekCeilingUnrepresentableError: When the tier has no wire spelling.
        ManagedUploadTooLargeError: When a managed bundle exceeds the ceiling.
        CreekVaultPayloadError: When a 2xx answer is off-schema or does not
            name the declared members in order.
        CreekVaultError: The classified failure of any non-2xx answer.
    """
    if not route.supported:
        raise CreekCapabilityUnsupportedError(UPLOAD_BUNDLE_UNSUPPORTED_MESSAGE)
    ceiling = wire_ceiling_for(request.tier_ceiling)
    body = upload_bundle_body(request, wire_ceiling_for(request.tier))
    guard_managed_upload_body(body, managed=route.managed)
    response = await _post(send, f"{route.base_url}{UPLOAD_BUNDLES_PATH}", body, ceiling)
    if not response.is_success:
        raise write_failure(response) from None
    result = upload_bundle_result_from(response.content, request.members)
    if result is None:
        raise CreekVaultPayloadError(UPLOAD_BUNDLE_UNREADABLE_MESSAGE)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.UPLOAD_BUNDLE)
    return result
