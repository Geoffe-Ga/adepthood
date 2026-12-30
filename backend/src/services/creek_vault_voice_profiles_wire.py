"""The wire half of Creek's voice pass (contract 0.45, model-judged from 0.50, #3816).

``POST /v1/voice-profiles`` (Creek-Vault#2153) rebuilds the owner's voice
profiles and register samples under ``07-Voice/`` as one durable job. The route
publishes no request body and answers ``202 JobAcceptedResponse``; the job's
result, read through ``GET /v1/jobs/{id}``, is counts only and is parsed with
the other pipeline results in :mod:`services.creek_vault_payload`.

**Gated on both halves of the handshake.** Below 0.50 the pass still ranked
samples by keyword (Creek-Vault#2161 removed that), so a vault that does not
offer the model-judged pass (:func:`domain.vault_voice_profiles.voice_profiles_offered`)
is refused here and sent nothing.

**The writer's own key, as classification spends it.** Creek honours a
relayed key on this route from 0.50 (``VOICE_REQUEST_KEY_SINCE_MINOR``), and ADR
0009's amendment of 2026-12-22 lets the voice pass relay it exactly as the
classification pass does: the request's own key, or the account's stored copy
on a background submit, and only to a vault advertising that vendor. Without
one the vault judges the pass on its own routes or fails the job
``inference_unavailable``, and the dashboard asks the owner for a key; nothing
stands in for the model.

**Nothing here logs, and nothing a vault sent reaches an exception.**
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Final

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    HandshakeResult,
    VaultPipelineJob,
)
from domain.vault_voice_profiles import voice_profiles_offered
from services.creek_vault_telemetry import VaultTelemetryOutcome, record_vault_outcome

#: Where the pass is asked for, relative to the configured base URL.
VOICE_PROFILES_PATH: Final = "/v1/voice-profiles"

#: The static refusal for a vault that does not offer the model-judged pass.
VOICE_PROFILES_UNSUPPORTED_MESSAGE: Final = (
    f"creek vault capability unsupported: {CreekCapability.VOICE_PROFILES.value}"
)

#: Classify a failed answer, as the adapter does for every capability.
ReadFailure = Callable[[CreekCapability, httpx.Response], CreekVaultError]

#: Read an admitted answer into the voice stage's durable job.
AdmitJob = Callable[[httpx.Response], VaultPipelineJob]


class OffersVoiceProfiles:
    """Whether an adapter's vault offers the voice pass, answered from its cached handshake.

    The half of :class:`~domain.vault_voice_profiles.CreekVaultVoiceProfiles`
    that needs no request, mixed into the HTTP adapter, whose handshake sets
    ``_last_handshake``.
    """

    _last_handshake: HandshakeResult

    def offers_voice_profiles(self) -> bool:
        """Whether the cached handshake offers the model-judged voice pass (0.50, #3816)."""
        return voice_profiles_offered(self._last_handshake)


async def submit_voice_pass(
    post: Callable[[], Awaitable[httpx.Response]],
    *,
    offered: bool,
    read_failure: ReadFailure,
    admit: AdmitJob,
) -> VaultPipelineJob:
    """Ask for one voice pass and read its durable admission.

    ``offered`` is whether the vault offers the model-judged pass; when it does
    not, no request is sent. Counted under the pipeline, as the voice rung is
    one of its stages.

    Raises:
        CreekCapabilityUnsupportedError: When the vault does not offer the pass.
        CreekVaultError: The classified failure of any other unreadable answer.
    """
    if not offered:
        raise CreekCapabilityUnsupportedError(VOICE_PROFILES_UNSUPPORTED_MESSAGE)
    response = await post()
    if not response.is_success:
        raise read_failure(CreekCapability.PIPELINE, response) from None
    job = admit(response)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
    return job
