"""Which linker stages a vault admits as durable jobs, and from which contract minor.

Creek 0.55 (#3995) answers the two clustering stages -- ``eddies`` and
``threads`` -- with a durable job handle, exactly as it answers classification
and embedding preparation, so a vault restart or a long cold-cache pass no
longer loses them inside one synchronous request. It does so only for a submit
declaring 0.55, and a vault declares only the minors its handshake lists, so an
older vault is asked exactly what it was asked before and keeps answering them
inline.

Job-ness is therefore a fact about the vault an adapter last heard, not about
the stage alone: :class:`CreekVaultLinkJobs` is how an adapter says so, and an
adapter that does not implement it keeps the clustering stages synchronous.
"""

from __future__ import annotations

from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import HandshakeResult, VaultLinkStage

#: The Creek minor that admits the clustering stages as jobs (#3995).
LINK_JOBS_SINCE_MINOR: Final = "0.55"

#: The linker stages that minor admits as jobs. ``embeddings`` is absent: it
#: has answered with a job handle since contract 0.14, at every minor.
LINK_JOB_STAGES: Final = frozenset({VaultLinkStage.EDDIES, VaultLinkStage.THREADS})


@runtime_checkable
class CreekVaultLinkJobs(Protocol):
    """An adapter that can say whether its vault admits the clustering stages as jobs."""

    def admits_link_jobs(self) -> bool:
        """Whether the adapter's cached handshake lists :data:`LINK_JOBS_SINCE_MINOR`."""
        ...


def link_departures(
    handshake: HandshakeResult, stage: VaultLinkStage, inline: tuple[float | None, str]
) -> tuple[float | None, str]:
    """The deadline and minor a ``stage`` submit departs with.

    ``inline`` is the pair it departs with when answered inside the request.
    A clustering stage, to a vault whose handshake lists
    :data:`LINK_JOBS_SINCE_MINOR`, declares that minor instead and is admitted
    as a job under the standing (``None``) deadline. An older vault is asked
    exactly what it was asked before.
    """
    if stage in LINK_JOB_STAGES and handshake.serves_minor(LINK_JOBS_SINCE_MINOR):
        return None, LINK_JOBS_SINCE_MINOR
    return inline
