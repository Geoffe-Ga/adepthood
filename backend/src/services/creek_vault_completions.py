"""Completion detection answered by the writer's own vault (#4159).

:class:`VaultDetectionLLM` stands where the app provider's adapter does in
:func:`~domain.detection.detect_completions`, so a vault's hits meet the same
anchoring and fact rules. It holds no other source: a vault that cannot answer is
a check that did not happen, never one asked elsewhere (#3061).
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from domain.creek_vault import (
    CreekCapability,
    CreekVaultClient,
    CreekVaultError,
    VaultKeyProvider,
    tier_ceiling_for,
)
from domain.vault_completions import (
    ChecksCompletions,
    VaultCompletionCheck,
    VaultCompletionCheckRequest,
)
from domain.vault_inference_route import spent_request_key
from services.creek_vault_read import log_read_degraded
from services.creek_vault_reflect import maps_to_vault_tier
from services.creek_vault_relay import forwarded_key_vendor
from services.marginalia import InferenceReceipt, vault_receipt
from services.reflection_boundary import VaultSourceUnavailableError, VaultSourceUnavailableReason

if TYPE_CHECKING:
    from collections.abc import Sequence

    from domain.detection import DetectionCandidate
    from domain.resonance import ResonanceLLM


def _spent_key_of(check: VaultCompletionCheck) -> VaultKeyProvider | None:
    """The writer's key an answer says it spent, refusing hits a relayed one did not buy.

    As with a reflection (#3483): hits a relayed key was to pay for are no answer
    when the vault's receipt does not say it did.
    """
    spent = spent_request_key(check.inference_source)
    if check.hits and forwarded_key_vendor() not in {None, spent}:
        raise VaultSourceUnavailableError(VaultSourceUnavailableReason.KEY_NOT_SPENT)
    return spent


class VaultDetectionLLM:
    """A :class:`~domain.resonance.ResonanceLLM` backed by a vault's completion check."""

    def __init__(self, client: ChecksCompletions, request: VaultCompletionCheckRequest) -> None:
        """Bind the vault and the one check it will be asked."""
        self._client = client
        self._request = request
        self._spent_key: VaultKeyProvider | None = None

    @property
    def receipt(self) -> InferenceReceipt:
        """The vault's receipt, naming the writer's key once an answer says it paid."""
        return vault_receipt(self._spent_key)

    async def complete(self, prompt: str) -> str:
        """Return the vault's hits in the detection contract.

        ``prompt`` is unused: the vault writes its own from the entry and the
        candidates.

        Raises:
            VaultSourceUnavailableError: The vault did not check the entry.
        """
        del prompt
        try:
            check = await self._client.check_completions(self._request)
        except CreekVaultError as error:
            log_read_degraded(CreekCapability.COMPLETION_CHECKS, error)
            raise VaultSourceUnavailableError(VaultSourceUnavailableReason.VAULT_ERROR) from None
        if not check.checked:
            raise VaultSourceUnavailableError(VaultSourceUnavailableReason.NO_ANSWER)
        self._spent_key = _spent_key_of(check)
        return json.dumps({"hits": list(check.hits)})


def _may_be_asked(classification: str, deadline_seconds: float | None) -> bool:
    """Whether an entry of this tier, with this long left, may be sent to a vault at all."""
    has_time = deadline_seconds is None or deadline_seconds > 0
    return has_time and maps_to_vault_tier(classification)


def _named(candidates: Sequence[DetectionCandidate]) -> list[DetectionCandidate]:
    """The candidates with a name: one blank would have the vault refuse the whole check."""
    return [candidate for candidate in candidates if candidate.name.strip()]


def vault_detection_llm(
    client: CreekVaultClient,
    *,
    body: str,
    classification: str,
    candidates: Sequence[DetectionCandidate],
    deadline_seconds: float | None = None,
) -> VaultDetectionLLM | None:
    """Bind an entry's check to a vault that has already shaken hands, or ``None``.

    ``None``, with nothing sent, for a classification that maps to no vault tier
    (intimate among them), a vault that does not offer the check, and a pass with
    no time left for one.
    """
    if not _may_be_asked(classification, deadline_seconds):
        return None
    if not isinstance(client, ChecksCompletions) or not client.offers_completion_checks():
        return None
    return VaultDetectionLLM(
        client,
        VaultCompletionCheckRequest(
            body=body,
            tier_ceiling=tier_ceiling_for(classification),
            candidates=_named(candidates),
            deadline_seconds=deadline_seconds,
        ),
    )


def vault_check_receipt(llm: ResonanceLLM) -> InferenceReceipt | None:
    """The receipt of a check a vault was asked for, or ``None`` when ``llm`` is no vault."""
    return llm.receipt if isinstance(llm, VaultDetectionLLM) else None
