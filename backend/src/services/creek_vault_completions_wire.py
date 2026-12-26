"""The wire half of Creek's completion check (contract 0.66, #4159).

One ``POST`` of the entry, its tier, and each candidate's index, name, kind and
unit. The names of a writer's habits leave for their own vault here, as the entry
does, and under the same tier ceiling.

**Nothing here logs, and nothing a vault sent reaches an exception.**
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from typing import Final, Protocol

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    HandshakeResult,
    WireTierCeiling,
    wire_ceiling_for,
)
from domain.detection import DetectionCandidate
from domain.vault_completions import (
    VaultCompletionCheck,
    VaultCompletionCheckRequest,
    completion_checks_offered,
)
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS, HTTP_CALL_TIMED_OUT_ERRORS
from services.creek_vault_key_rejected import key_rejected_or
from services.creek_vault_pipeline_answers import _decoded_object
from services.creek_vault_telemetry import (
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    record_vault_outcome,
)

#: Where the check is asked for, relative to the configured base URL.
COMPLETION_CHECKS_PATH: Final = "/v1/completion-checks"

_CAPABILITY: Final = CreekCapability.COMPLETION_CHECKS
_UNSUPPORTED_MESSAGE: Final = f"creek vault capability unsupported: {_CAPABILITY.value}"
_FAILED_MESSAGE: Final = "creek vault completion check failed"
_UNREADABLE_MESSAGE: Final = "creek vault completion check answer unreadable"
#: The published statuses, and whether each means a model read the entry.
_CHECKED_BY_STATUS: Final[Mapping[str, bool]] = {"checked": True, "not_checked": False}


class CompletionCheckSender(Protocol):
    """The shared sender, already bound to this vault, route and call budget."""

    def __call__(
        self, body: Mapping[str, object], *, ceiling: WireTierCeiling
    ) -> Awaitable[httpx.Response]:
        """Send under the existing auth, suspension, destination, and deadline rules."""
        ...


class OffersCompletionChecks:
    """Whether an adapter's vault checks completions, answered from its cached handshake."""

    _last_handshake: HandshakeResult

    def offers_completion_checks(self) -> bool:
        """Whether the cached handshake offers the check (0.66, #4159)."""
        return completion_checks_offered(self._last_handshake)


def _wire_candidate(candidate: DetectionCandidate) -> dict[str, object]:
    """One candidate as published: its row id stays here, only its index travels."""
    wire: dict[str, object] = {
        "index": candidate.index,
        "name": candidate.name,
        "kind": candidate.target_type,
    }
    if candidate.target_unit:
        wire["unit"] = candidate.target_unit
    return wire


def _route_named(payload: Mapping[str, object]) -> str | None:
    """The route an answer says wrote it, or ``None`` when it says nothing readable."""
    source = payload.get("inference_source")
    return source if isinstance(source, str) else None


def _hits(payload: Mapping[str, object]) -> tuple[Mapping[str, object], ...] | None:
    """The hits an answer lists, or ``None`` when it does not list any at all."""
    hits = payload.get("hits")
    return tuple(hit for hit in hits if isinstance(hit, dict)) if isinstance(hits, list) else None


def _parsed(response: httpx.Response) -> VaultCompletionCheck:
    """Read a published answer, refusing one that is not in the published shape."""
    payload = _decoded_object(response) or {}
    checked, hits = _CHECKED_BY_STATUS.get(str(payload.get("status"))), _hits(payload)
    if checked is None or hits is None:
        raise CreekVaultPayloadError(_UNREADABLE_MESSAGE)
    return VaultCompletionCheck(
        checked=checked,
        hits=hits,
        inference_source=_route_named(payload),
    )


async def _post(
    send: CompletionCheckSender, request: VaultCompletionCheckRequest
) -> httpx.Response:
    """Send one check, normalizing any transport failure.

    The tier is resolved first, so an intimate entry is refused before a body is built.
    """
    tier = wire_ceiling_for(request.tier_ceiling)
    body = {
        "content": request.body,
        "tier": tier.value,
        "candidates": [_wire_candidate(candidate) for candidate in request.candidates],
    }
    try:
        return await send(body, ceiling=tier)
    except HTTP_CALL_TIMED_OUT_ERRORS:
        raise VaultCallTimedOutError(_FAILED_MESSAGE) from None
    except HTTP_CALL_FAILED_ERRORS:
        raise CreekVaultUnavailableError(_FAILED_MESSAGE) from None


async def check_through_vault(
    send: CompletionCheckSender,
    request: VaultCompletionCheckRequest,
    *,
    offered: bool,
    read_failure: Callable[[httpx.Response], CreekVaultError],
) -> VaultCompletionCheck:
    """Ask for one check and read its answer.

    Raises:
        CreekCapabilityUnsupportedError: The vault does not offer the check;
            nothing was sent.
        CreekVaultError: The classified failure of any other call without an answer.
    """
    if not offered:
        raise CreekCapabilityUnsupportedError(_UNSUPPORTED_MESSAGE)
    response = await _post(send, request)
    if not response.is_success:
        raise key_rejected_or(_CAPABILITY, response, read_failure) from None
    check = _parsed(response)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, _CAPABILITY)
    return check
