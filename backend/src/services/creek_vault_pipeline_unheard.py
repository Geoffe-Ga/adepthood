"""A resumed job whose vault has not answered yet waits a tick, not a refusal (#3900).

A job poll is gated on the last handshake the vault actually answered (#3865),
so a slow vault no longer reads as one without the pipeline. But a client that
has just been resolved -- by a process that has just started, or by any tick of
the recovery loop (#3864) -- has no answered handshake at all. When the resume's
own first probe then times out, the gate had nothing to read, refused the poll
locally, and the job was taken for lost: its id forgotten and, after the
lost-job cooldown (#3854), a second whole-corpus pass sent beside the first.

So a resume that holds a job id, and whose probe the vault did not answer, is
set back instead. The row keeps its job id, the scan releases its claim, and the
next recovery tick takes it again and probes afresh. Only an answer ends the
job: a handshake that succeeds without the pipeline still reaches the poll and
is refused there, as before.

"Did not answer" is read from the adapter's own degrade reason, and narrowly. A
probe that timed out, could not complete, or heard the vault say it is
temporarily unavailable says nothing about what the vault can do, so it waits.
A refused credential, a malformed document or a contract the adapter cannot
speak is the vault answering, and waiting a tick would not change it. A client
with no degrade reason to give -- the no-vault fallback -- has nothing behind it
that a later tick could reach, so it is never set back either.
"""

from __future__ import annotations

import logging
from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import CreekVaultPipelineClient
from services.creek_vault_client import HandshakeDegradeReason

_LOGGER = logging.getLogger(__name__)

#: The one line a set-back resume leaves, with ids and the probe's reason only.
UNHEARD_EVENT: Final[str] = "creek vault pipeline set back a resumed job its vault has not answered"

#: The degrade reasons that say the vault was not heard, rather than what it said.
_UNHEARD: Final[frozenset[HandshakeDegradeReason]] = frozenset(
    {
        HandshakeDegradeReason.TIMED_OUT,
        HandshakeDegradeReason.UNREACHABLE,
        HandshakeDegradeReason.VAULT_REPORTED_UNAVAILABLE,
    }
)


@runtime_checkable
class _ReportsDegrade(Protocol):
    """A client that can say why its last handshake degraded."""

    @property
    def last_degrade_reason(self) -> HandshakeDegradeReason | None:
        """Why the last handshake degraded, or ``None`` if it was answered."""


def resume_waits_for_vault(
    client: CreekVaultPipelineClient, *, run_id: int, user_id: int, job_id: str | None
) -> bool:
    """Whether a resume of ``job_id`` should wait a tick for the vault to answer.

    Called right after the resume's own handshake. A run with no job id has
    nothing in flight to lose, so it never waits here.
    """
    if job_id is None or not isinstance(client, _ReportsDegrade):
        return False
    reason = client.last_degrade_reason
    if reason not in _UNHEARD:
        return False
    _LOGGER.warning(UNHEARD_EVENT, extra={"run_id": run_id, "user_id": user_id, "reason": reason})
    return True
