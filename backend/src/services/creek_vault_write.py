"""Creek Vault write path: store a journal entry durably, degrading safely.

This is the thin orchestration layer the journal router calls after an entry is
committed. It sits atop the pure :mod:`domain.creek_vault` seam, and its whole
job is to turn the seam's fine-grained handshake/ingest surface into one
best-effort call that *never raises a vault error* -- so the user's entry is
saved regardless of whether a vault is present, reachable, or capable.

Every function here takes the client as a parameter and constructs none, which
is what keeps this module out of the tenancy decision entirely. Choosing whether
a caller may hold a real vault client at all belongs to
:func:`dependencies.creek_vault.get_creek_vault_client`, since a vault reached
under adepthood's one deployment-wide identity is a single shared corpus rather
than any one user's; a provider living here would be reachable from a router
without passing that gate.

The governing rule is **graceful degradation**: a missing, unreachable, or
capability-poor vault collapses to a well-defined :class:`VaultWriteStatus`
rather than an exception the router must special-case. Per-entry vault
classification is deferred: the write path never calls a classify capability,
so a successful write always carries an empty tag tuple.

**A failed replication is dropped, not queued.** This module never retries,
and there is no dead-letter queue: a write that degrades is logged with a
countable :class:`VaultDegradeReason` and then forgotten here, and the entry is
re-sent only when the user edits it again or presses Sort, which offers every
entry the vault has not stored (:mod:`services.corpus_sort_run`). What this
module does say is whether sending again could help --
:attr:`VaultWriteOutcome.retryable` -- so a caller sending many entries in a row
can wait out a vault that is shedding load instead of moving past it. That is a
deliberate floor, not an oversight -- the local Postgres row is the system of
record, the user's save already succeeded, and the vault holds a convenience
copy. Nothing the user can see is lost by dropping it, whereas a queue would
need durable storage of entry bodies outside Postgres, which is a privacy
decision nobody has made. The logs exist so an operator can tell *why*
replication is failing, and how often, before that decision is ever needed.

**Intimate content is deliberately not sent here.** An entry classified
``intimate`` short-circuits to :attr:`VaultWriteStatus.SKIPPED_INTIMATE` before
any vault call -- not even a handshake. This is a considered deferral, not a
permanent prohibition: the future intimate-transit path recorded in Decision 6
of ``docs/adr/0004-creek-vault-http-application-boundary.md`` remains entirely
unshipped. An ordinary managed Fly vault is provider-managed and
operator-readable; it is not an attested enclave. Until a real confidential
contract exists, routing intimate bodies through this plaintext ingest surface
would violate the writer's chosen depth, so the safe answer is to withhold them.
"""

from __future__ import annotations

import enum
import logging
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultAuthError,
    CreekVaultClient,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultUnavailableError,
    VaultErrorCode,
    VaultIngestRequest,
    VaultIngestResult,
    VaultSendSuspendedError,
    VaultTierCeiling,
    tier_ceiling_for,
)
from domain.privacy_tier import admits_egress
from domain.vault_journal_revision import CreekVaultStaleRevisionError

_LOGGER = logging.getLogger(__name__)


class VaultWriteStatus(enum.StrEnum):
    """The terminal outcome of a :func:`store_and_classify` attempt.

    Exactly one of these is always returned; the router branches on it to decide
    whether to persist a vault ref. ``INGESTED`` is the only status that carries a
    ``vault_ref``; every other status is a no-op for the entry's stored columns.

    ``DEGRADED`` and ``SUSPENDED`` are deliberately distinct (#3107).
    ``DEGRADED`` means the ingest was dialled and its answer was lost or
    negative, so the body *may* be in the vault and callers count it as sent.
    ``SUSPENDED`` means the operator's ``PRIVACY_SUSPEND_VAULT_SEND`` switch
    refused the one ingest attempt at the adapter's request site, before the
    wire, so nothing left the server. Values are appended, never reordered.

    ``SUPERSEDED`` (#3917) is a write Creek refused ``409 stale_revision``: the
    entry was already written or withdrawn at this write's revision or a later
    one, so nothing was written. It is settled, not a failure to retry, and the
    same revision is never sent again; any later send carries a new one.
    """

    INGESTED = "ingested"
    SKIPPED_INTIMATE = "skipped_intimate"
    UNAVAILABLE = "unavailable"
    DEGRADED = "degraded"
    SUSPENDED = "suspended"
    SUPERSEDED = "superseded"


class VaultDegradeReason(enum.StrEnum):
    """Why one vault write failed to replicate, in terms an operator can act on.

    The caller sees a single :attr:`VaultWriteStatus.DEGRADED` -- that is the
    point of degrading -- so these reasons exist purely so the failures stay
    countable *apart*, and every one of them has a different remedy: ``CONTRACT``
    is a defect in adepthood's own request, ``AUTH`` is a credential to rotate,
    ``UNAVAILABLE`` is infrastructure, ``UNSUPPORTED_CAPABILITY`` is a vault that
    never offered journal ingest, and ``NOT_STORED`` is a vault that answered
    successfully yet did not durably keep the entry. Values are the wire strings
    telemetry counts by, so they are part of this module's contract and must not
    be reworded casually.
    """

    CONTRACT = "contract"
    AUTH = "auth"
    UNAVAILABLE = "unavailable"
    UNSUPPORTED_CAPABILITY = "unsupported_capability"
    NOT_STORED = "not_stored"


# The three static log events this module emits. Static because a vault error's
# own message can carry the entry body or a string the vault chose: everything
# variable travels in the structured ``extra`` fields instead, each of which is
# either an id, one of our own enum values, or a capability wire name.
_DEGRADED_EVENT = "creek vault write degraded"
_INGESTED_EVENT = "creek vault write ingested"
_SUSPENDED_EVENT = "creek vault write suspended"
_SUPERSEDED_EVENT = "creek vault write superseded"


@dataclass(frozen=True)
class VaultWriteOutcome:
    """Immutable result of a vault write attempt: a status plus any earned metadata.

    ``vault_ref`` is populated only on :attr:`VaultWriteStatus.INGESTED`; ``tags``
    is always empty for now, since per-entry vault classification is deferred.
    Frozen so a recorded outcome cannot mutate between the write path and the
    caller that persists it.

    ``retryable`` is ``True`` only on a :attr:`VaultWriteStatus.DEGRADED` write
    whose ingest the vault refused for a passing reason (:func:`_passes`): Creek
    publishes ``temporarily_unavailable`` as clearing with backoff, and its
    managed edge sheds that way under load. Sending again is safe, because the
    ingest is an upsert keyed by the entry id. The journal save ignores it; the
    background sort waits and sends the same entry again.
    """

    status: VaultWriteStatus
    vault_ref: str | None
    tags: tuple[str, ...]
    retryable: bool = False


# The non-ingested outcomes are value-identical every time, so they are
# interned as module constants rather than rebuilt on each degrade path.
_SKIPPED_INTIMATE_OUTCOME = VaultWriteOutcome(
    status=VaultWriteStatus.SKIPPED_INTIMATE, vault_ref=None, tags=()
)
_UNAVAILABLE_OUTCOME = VaultWriteOutcome(
    status=VaultWriteStatus.UNAVAILABLE, vault_ref=None, tags=()
)
_DEGRADED_OUTCOME = VaultWriteOutcome(status=VaultWriteStatus.DEGRADED, vault_ref=None, tags=())
_RETRYABLE_DEGRADED_OUTCOME = VaultWriteOutcome(
    status=VaultWriteStatus.DEGRADED, vault_ref=None, tags=(), retryable=True
)
_SUSPENDED_OUTCOME = VaultWriteOutcome(status=VaultWriteStatus.SUSPENDED, vault_ref=None, tags=())
_SUPERSEDED_OUTCOME = VaultWriteOutcome(status=VaultWriteStatus.SUPERSEDED, vault_ref=None, tags=())


def _ingest_ready(client: CreekVaultClient) -> bool:
    """Return whether the last handshake found a vault that can ingest.

    Both conditions must hold: the vault is available at all, and it advertised
    the JOURNAL capability. Either being false degrades the write to UNAVAILABLE.
    """
    return client.is_available() and client.supports(CreekCapability.JOURNAL)


def _degrade_reason_for(error: CreekVaultError) -> VaultDegradeReason:
    """Attribute one vault error to the reason an operator would act on.

    Ordered most-specific first, and ``UNAVAILABLE`` is the catch-all rather
    than a match: a vault error type this module has not heard of is far more
    likely to be an availability fault than a contract one, and guessing
    "contract" would send someone hunting a bug in adepthood that is not there.
    """
    if isinstance(error, CreekVaultContractError):
        return VaultDegradeReason.CONTRACT
    if isinstance(error, CreekVaultAuthError):
        return VaultDegradeReason.AUTH
    if isinstance(error, CreekCapabilityUnsupportedError):
        return VaultDegradeReason.UNSUPPORTED_CAPABILITY
    return VaultDegradeReason.UNAVAILABLE


def _passes(error: CreekVaultError) -> bool:
    """Return whether the vault refused for a reason that waiting clears.

    An availability failure -- a shed (``temporarily_unavailable``), a rate
    limit, a timeout, or no answer at all -- passes on its own, the same
    judgement the pipeline's retry ladder makes. The vault's own
    ``unavailable`` does not: Creek publishes it as needing an operator first,
    so backing off would only hear it again.
    """
    return (
        isinstance(error, CreekVaultUnavailableError)
        and error.code is not VaultErrorCode.UNAVAILABLE
    )


def _degrade_fields(error: CreekVaultError) -> dict[str, object]:
    """Build the content-free fields describing why a write degraded.

    ``code`` appears only when the error carries one of *our own*
    :class:`~domain.creek_vault.VaultErrorCode` members: the adapter has already
    dropped anything a vault sent that we do not recognize, so this can never
    put a vault-chosen string into a log line.
    """
    fields: dict[str, object] = {"reason": _degrade_reason_for(error).value}
    if isinstance(error, CreekVaultContractError) and error.code is not None:
        fields["code"] = error.code.value
    return fields


def _log_extra(request: VaultIngestRequest, fields: Mapping[str, object]) -> dict[str, object]:
    """Compose the structured payload every vault-write log record carries.

    Deliberately only identifiers and closed vocabularies -- the entry body, the
    API key, and any raw vault-supplied string are absent by construction rather
    than by redaction, so there is nothing here to forget to scrub.
    """
    return {
        "capability": CreekCapability.JOURNAL.value,
        "entry_id": request.entry_id,
        **fields,
    }


def _log_degraded(request: VaultIngestRequest, fields: Mapping[str, object]) -> None:
    """Record a dropped replication at WARNING with a static message.

    The exception is deliberately neither formatted into the message nor passed
    as ``exc_info``: its text may quote the entry body or the vault's own prose,
    and this record is the one place both would otherwise escape. What an
    operator needs -- which entry, which capability, which reason -- is in the
    structured fields.
    """
    _LOGGER.warning(_DEGRADED_EVENT, extra=_log_extra(request, fields))


def _log_ingested(request: VaultIngestRequest, result: VaultIngestResult) -> None:
    """Record a durable write at INFO, carrying which action the vault took.

    INFO rather than WARNING because nothing is wrong; the action is worth
    keeping because it is how an operator sees that a re-sent entry edited its
    existing fragment instead of creating a second one. Transports that do not
    report an action log ``None``, which honestly says "the vault did not say".
    """
    action = result.action.value if result.action is not None else None
    _LOGGER.info(_INGESTED_EVENT, extra=_log_extra(request, {"action": action}))


def _refused_outcome(request: VaultIngestRequest, error: CreekVaultError) -> VaultWriteOutcome:
    """Say how an ingest the adapter raised for ended, logging it content-free.

    Suspended and superseded first, in that order: neither is a degrade.
    """
    if isinstance(error, VaultSendSuspendedError):
        _LOGGER.info(_SUSPENDED_EVENT, extra=_log_extra(request, {}))
        return _SUSPENDED_OUTCOME
    if isinstance(error, CreekVaultStaleRevisionError):
        _LOGGER.info(_SUPERSEDED_EVENT, extra=_log_extra(request, {}))
        return _SUPERSEDED_OUTCOME
    _log_degraded(request, _degrade_fields(error))
    return _RETRYABLE_DEGRADED_OUTCOME if _passes(error) else _DEGRADED_OUTCOME


async def _try_ingest(client: CreekVaultClient, request: VaultIngestRequest) -> VaultWriteOutcome:
    """Attempt one ingest and say how it ended.

    A :class:`CreekVaultError` (the seam's normalized transport failure) and a
    ``stored=False`` result both collapse to DEGRADED -- the caller treats either
    as a write that may have reached the vault rather than propagating the error
    or fabricating a ref. Each path logs its own reason on the way out, because
    this is where the replication is dropped and nothing downstream will ever
    hear of it again.

    :class:`VaultSendSuspendedError` is matched first and is *not* a degrade
    (#3107): the adapter raises it at its single request site, before the
    credential header is built, and an ingest is one attempt, so its refusal
    proves this body never left the server. It is logged at INFO under its own
    event rather than as a degraded write, since there is no fault to chase.

    :class:`~domain.vault_journal_revision.CreekVaultStaleRevisionError` is
    matched before the wide vault error too (#3917): a later write or a
    withdrawal superseded this one, Creek wrote nothing, and the outcome is
    settled rather than retryable.
    """
    try:
        result = await client.ingest(request)
    except CreekVaultError as error:
        return _refused_outcome(request, error)
    if not result.stored:
        _log_degraded(request, {"reason": VaultDegradeReason.NOT_STORED.value})
        return _DEGRADED_OUTCOME
    _log_ingested(request, result)
    return VaultWriteOutcome(status=VaultWriteStatus.INGESTED, vault_ref=result.vault_ref, tags=())


async def store_and_classify(
    client: CreekVaultClient,
    *,
    entry_id: int,
    body: str,
    classification: str,
    created_at: datetime,
) -> VaultWriteOutcome:
    """Store ``body`` in the vault, degrading rather than raising.

    The order of checks is load-bearing:

    1. A classification outside the egress allowlist
       (:func:`domain.privacy_tier.admits_egress`, #3059) -- intimate, unknown,
       empty or wrongly spelled -- short-circuits to
       :attr:`VaultWriteStatus.SKIPPED_INTIMATE` *before touching the client*,
       so an unrecognized tier is withheld rather than widened to OPEN. See the
       module docstring for why intimate bodies are withheld.
    2. :func:`~domain.creek_vault.tier_ceiling_for` resolves the ceiling,
       raising ``ValueError`` only if its map has drifted from the allowlist. A
       tier that resolves to
       :attr:`~domain.creek_vault.VaultTierCeiling.INTIMATE` short-circuits as
       step 1 does, and that is not a duplicate of it: the allowlist judges the
       *journal* tier, this judges the *vault* ceiling it maps to, so a map edit
       that sent an eligible tier to intimate is withheld by this line rather
       than discovered at the wire.
    3. A handshake probes the vault; an unavailable or non-ingesting vault
       degrades to :attr:`VaultWriteStatus.UNAVAILABLE`.
    4. Ingest runs; a transport failure or a ``stored=False`` result degrades to
       :attr:`VaultWriteStatus.DEGRADED`, while an operator suspension refused
       before the wire is :attr:`VaultWriteStatus.SUSPENDED` (#3107).
    5. On a durable ingest the call returns :attr:`VaultWriteStatus.INGESTED`
       with the ref and an empty tag tuple -- per-entry vault classification is
       deferred, so no classify capability is ever called here. Creek does
       publish classification, at the pinned contract version 0.10.0, under the
       wire name ``pipeline``; that is a different request, not this one
       withheld. The published pass is whole-vault and names no fragment, so it
       cannot answer "what is *this* entry about" at the moment this function
       has an entry in hand. The deferral is therefore a reading of the
       published request shape rather than a gap in it, and what would reopen
       it is a fragment selector appearing there.

    The entry's own tier and the write ceiling are both set to the resolved
    tier, so the vault stores at exactly the tier the writer chose. Never
    raises :class:`~domain.creek_vault.CreekVaultError`: the caller can persist
    the entry unconditionally and only records vault metadata on INGESTED.
    """
    prepared = await prepare_ingest(
        client,
        entry_id=entry_id,
        body=body,
        classification=classification,
        created_at=created_at,
    )
    if isinstance(prepared, VaultWriteOutcome):
        return prepared
    return await send_ingest(client, prepared)


async def prepare_ingest(
    client: CreekVaultClient,
    *,
    entry_id: int,
    body: str,
    classification: str,
    created_at: datetime,
) -> VaultIngestRequest | VaultWriteOutcome:
    """Steps 1-3 of :func:`store_and_classify`: everything before the body leaves.

    Returns the ingest to dial, or the outcome of a write that sends nothing (an
    Intimate skip, an unavailable vault). Split out so a caller can tell a send
    cut short before its dial, which sent nothing, from one cut short during it,
    whose body may yet be applied (#3905).
    """
    if not admits_egress(classification):
        return _SKIPPED_INTIMATE_OUTCOME
    tier_ceiling = tier_ceiling_for(classification)
    if tier_ceiling is VaultTierCeiling.INTIMATE:
        return _SKIPPED_INTIMATE_OUTCOME
    await client.handshake()
    if not _ingest_ready(client):
        return _UNAVAILABLE_OUTCOME
    return VaultIngestRequest(
        entry_id=entry_id,
        body=body,
        tier=tier_ceiling,
        tier_ceiling=tier_ceiling,
        created_at=created_at,
    )


async def send_ingest(client: CreekVaultClient, request: VaultIngestRequest) -> VaultWriteOutcome:
    """Steps 4-5 of :func:`store_and_classify`: dial one prepared ingest.

    Never raises a vault error.
    """
    return await _try_ingest(client, request)
