"""Whether a vault runs the owner's voice pass, and from which contract minor (#3816).

Creek 0.45 (Creek-Vault#2153) publishes ``voice-profiles``: ``POST
/v1/voice-profiles`` rebuilds the per-register profiles under ``07-Voice/`` and
the register samples under ``07-Voice/Register-Samples/`` as one durable job,
read back as counts only. Creek 0.50 (Creek-Vault#2161) makes that pass a
model's judgment and deletes the hand-weighted exemplar ranking and keyword
metaphor and rhetoric lists 0.45 still ran.

**Both halves of the handshake.** A vault that advertises the name but does not
list 0.50 would answer with those keyword stand-ins, which this app never
records as progress (#3817), so the rung is offered only to a vault that
advertises ``voice-profiles`` *and* lists :data:`VOICE_PROFILES_SINCE_MINOR`.
Every other vault is sent nothing and records no voice row, so the dashboard has
no Voice line to show for it.

The pass is the ladder's ``voice`` rung (``VaultPipelineStage.VOICE``), after
classification because it reads the voice register classification writes;
``CreekCapability.VOICE_PROFILES`` is its handshake name and
``VaultVoicePass`` its counts. ``tests/test_creek_contract_0_50_voice_profiles.py``
pins the wire against Creek's vendored 0.50 bundle.

Offering it is a fact about the vault an adapter last heard, not about the
stage alone: :class:`CreekVaultVoiceProfiles` is how an adapter says so, and an
adapter that does not implement it is never asked for the pass.
"""

from __future__ import annotations

from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import (
    CreekCapability,
    HandshakeResult,
    VaultPipelineJob,
)

#: The Creek minor whose voice pass is a model's judgment (Creek-Vault#2161).
VOICE_PROFILES_SINCE_MINOR: Final = "0.50"


def voice_profiles_offered(handshake: HandshakeResult) -> bool:
    """Whether ``handshake`` advertises ``voice-profiles`` and lists 0.50."""
    return CreekCapability.VOICE_PROFILES in handshake.capabilities and handshake.serves_minor(
        VOICE_PROFILES_SINCE_MINOR
    )


@runtime_checkable
class CreekVaultVoiceProfiles(Protocol):
    """An adapter that can say whether its vault runs the voice pass, and run it."""

    def offers_voice_profiles(self) -> bool:
        """Whether the adapter's cached handshake offers the model-judged voice pass."""
        ...

    async def voice_corpus(self) -> VaultPipelineJob:
        """Ask the vault for one voice pass, answered with its durable job.

        Always a job: Creek publishes no synchronous voice answer. The job's
        result, read through ``pipeline_job``, is a :class:`VaultVoicePass`.
        """
        ...


def offers_voice_profiles(client: object) -> bool:
    """Whether ``client`` is an adapter whose vault runs the model-judged voice pass."""
    return isinstance(client, CreekVaultVoiceProfiles) and client.offers_voice_profiles()
