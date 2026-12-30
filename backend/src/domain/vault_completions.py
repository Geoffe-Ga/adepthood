"""What a vault is asked, and answers, about one entry's completed habits (contract 0.66, #4159).

``POST /v1/completion-checks`` (Creek-Vault#2392) reads one entry beside the
habits and practices the caller tracks and says which of them the writer says
they did. A model decides, or the vault refuses; neither side has a rule that
stands in for one.

The answer is a proposal, like an app provider's: an index and a quote per hit.
:mod:`domain.detection` resolves both against its own candidates and the entry,
so nothing a vault says about an id or an offset is trusted.

Asking is a fact about the vault an adapter last heard. :class:`ChecksCompletions`
is how an adapter says it can be asked, and one that does not implement it never is.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import CreekCapability, HandshakeResult, VaultTierCeiling
from domain.detection import DetectionCandidate

#: The Creek minor that publishes ``completion-checks``.
COMPLETION_CHECKS_SINCE_MINOR: Final = "0.66"


@dataclass(frozen=True, slots=True)
class VaultCompletionCheckRequest:
    """One entry, its tier, and what its writer tracks; the writing stays out of a repr."""

    body: str = field(repr=False)
    tier_ceiling: VaultTierCeiling
    candidates: Sequence[DetectionCandidate] = field(repr=False)
    #: How long this check may take, when its pass has less than a whole call left.
    deadline_seconds: float | None = None


@dataclass(frozen=True, slots=True)
class VaultCompletionCheck:
    """A vault's answer: whether a model read the entry, and the hits it proposed.

    ``checked`` false is the vault's care guard keeping the entry from a model.
    It is never the same as a model that found nothing.
    """

    checked: bool
    hits: tuple[Mapping[str, object], ...] = field(default=(), repr=False)
    inference_source: str | None = None


def completion_checks_offered(handshake: HandshakeResult) -> bool:
    """Whether ``handshake`` advertises ``completion-checks`` and lists 0.66."""
    return CreekCapability.COMPLETION_CHECKS in handshake.capabilities and handshake.serves_minor(
        COMPLETION_CHECKS_SINCE_MINOR
    )


@runtime_checkable
class ChecksCompletions(Protocol):
    """An adapter that can say whether its vault checks completions, and ask it to."""

    def offers_completion_checks(self) -> bool:
        """Whether the adapter's cached handshake offers the check."""
        ...

    async def check_completions(
        self, request: VaultCompletionCheckRequest, /
    ) -> VaultCompletionCheck:
        """Ask the vault which candidates the entry says were done.

        Fails as :meth:`~domain.creek_vault.CreekVaultClient.reflect` does, always
        with a :class:`~domain.creek_vault.CreekVaultError`.
        """
        ...
