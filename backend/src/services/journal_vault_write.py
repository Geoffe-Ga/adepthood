"""Hand one saved journal entry to its writer's vault, exactly as a save does.

Moved out of :mod:`routers.journal` so a second caller -- the corpus sort for a
vault-bound writer (:mod:`services.corpus_vault_sort`) -- sends an entry down
the same path a journal save does rather than a copy of it: the same
destination binding (#3095), the same Intimate-fold masking (#3059), the same
ref reconciliation and the same lineage shadow.

**Only a Finish classifies, and only its own entry (#3859).** A save no longer
drives the vault's pipeline. Every save, autosaves included, used to end with
a whole-corpus classification job that walked and parsed the whole vault under
its content lock; on a shared-cpu-1x vault that blocked an upload. A save still
replicates its entry. The explicit Finish (``finished=True``) then asks for a
pass over that entry's fragments alone
(:func:`services.journal_finish_classify.classify_finished_entry`). A vault too
old to scope is asked nothing.

The caller holds the account barrier and the entry's vault-mutation lock, and
relays any provider key; this module takes neither, because both are
per-request facts the router already owns.

**A save is not held open by a struggling vault (#3856).** The entry is already
committed in Postgres when replication starts, yet the handshake and the ingest
each have a 30-second whole-request deadline. On 2026-11-29 a starved vault made
every journal save wait 10-30 s for an answer that never came. A save may pass a
foreground budget (:data:`JOURNAL_FOREGROUND_REPLICATION_SECONDS`). If the vault
has not answered within it, the save is answered at once and the same
replication carries on off-request: :func:`_replicate_off_request` takes the
account barrier and the entry's lock again, reloads the entry, and sends it
exactly as a save would. The ingest is idempotent by entry id, so a send the
budget cut short and its continuation address one fragment.
"""

from __future__ import annotations

import asyncio
import enum
import logging
from collections.abc import Coroutine
from typing import Final

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import resolved_vault_destination
from domain.creek_vault import CreekVaultClient, VaultTierCeiling, tier_ceiling_for
from models.journal_entry import JournalEntry
from services.account_egress_barrier import account_is_live, hold_account
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_relay import keyless_context
from services.creek_vault_withdraw import is_pre_binding_copy
from services.creek_vault_write import VaultWriteOutcome, VaultWriteStatus, store_and_classify
from services.folded_quote_privacy import egress_body
from services.journal_finish_classify import classify_finished_entry
from services.privacy_lineage import LineageOperation, observe_entry_lineage
from services.voice_draft_privacy import journal_vault_mutations

logger = logging.getLogger(__name__)

#: How long a journal save waits for its vault replication before answering and
#: carrying it on off-request (#3856). A healthy vault handshakes and ingests in
#: well under a second, so this is only ever reached by a vault that is
#: struggling, and then the person is not kept waiting on it.
JOURNAL_FOREGROUND_REPLICATION_SECONDS: Final = 5.0

#: The off-request continuations still running, so shutdown and tests can await them.
_DEFERRED: set[asyncio.Task[None]] = set()

_DEFERRED_EVENT: Final = "journal_vault_write_deferred"
_DEFERRED_FAULT_EVENT: Final = "journal_vault_write_deferred_fault"


def _apply_vault_outcome(entry: JournalEntry, outcome: VaultWriteOutcome) -> bool:
    """Reconcile an entry's ``vault_ref`` / ``vault_tags`` columns to a write outcome.

    Returns whether a column actually changed, so the caller commits only then:

    - ``INGESTED`` writes the new ref + tags (a re-ingest overwrites any prior
      ref; tags are empty while per-entry vault classification is deferred).
    - ``SKIPPED_INTIMATE`` leaves a prior ref untouched. That ref is the durable
      proof that a remote copy still needs withdrawal; only Creek's confirmed,
      content-free destructive inverse may clear it.
    - ``DEGRADED`` / ``UNAVAILABLE`` / ``SUSPENDED`` are transient, so any
      existing ref is kept untouched rather than dropped on a passing network
      blip or an operator's temporary suspension.
    """
    if outcome.status is VaultWriteStatus.INGESTED:
        entry.vault_ref = outcome.vault_ref
        entry.vault_tags = list(outcome.tags)
        return True
    return False


async def record_vault_outcome(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    *,
    finished: bool = False,
    foreground_budget: float | None = None,
) -> VaultWriteOutcome | None:
    """Store a committed entry via the Creek Vault, reconciling its ref columns.

    Returns the write's outcome, or ``None`` when nothing was offered (an
    unsaved entry, or one whose earlier copy is owed to another vault) or when
    the outcome was handed off-request. A save ignores it; a sort reads it to
    stop on a vault that cannot take writing.

    ``foreground_budget`` bounds how long the vault calls may hold the caller
    (#3856). Past it, the replication carries on off-request and this returns
    ``None``. ``None``, the default, waits for the vault as before: a sort runs
    off-request already and wants each answer.

    ``finished=True`` is the explicit Finish (#3859): after an ``INGESTED``
    write, and only then, the vault is asked to classify this entry's own
    fragments. Every other write -- an autosave, a create, a sort's send --
    replicates and starts no pipeline stage at all.

    Best-effort: :func:`store_and_classify` never raises a vault error, so a
    missing, unreachable, or intimate-skipped write leaves the entry saved. An
    entry with no id yet returns immediately -- the vault keys its stored
    fragment off the stable entry id, so an unsaved draft has nothing to
    send. Column reconciliation lives in :func:`_apply_vault_outcome`; only a
    real column change re-commits, so the common no-op paths stay free of a
    redundant write.

    The Finish's classification is last and is a non-event for this request: it
    asks nothing of a vault that cannot scope, bounds itself in elapsed time and
    never raises. It is reached only on an ``INGESTED`` outcome, after the
    outcome commit, so no pooled connection is held across its call either.

    The commit below the id check is what keeps a pooled connection out of the
    network round trip. Callers reach here having already committed the entry,
    but each then calls ``session.refresh``, which opens a *fresh* transaction
    -- and an open transaction is a checked-out connection. Left in place it
    would be held for the whole vault request, so pool capacity would be
    governed by the vault's latency rather than our own query time: the pool is
    at SQLAlchemy's defaults (five plus ten overflow) and the vault's
    whole-request deadline is thirty seconds, so fifteen concurrent writes
    against a *slow* vault would starve every other database-backed endpoint. A
    vault that is down is already safe; this is about one that answers slowly.
    Ending the transaction here returns the connection immediately, and the
    session transparently checks out a new one for the outcome write below.
    """
    if entry.id is None:
        return None
    binding = await _bind_vault_destination(session, entry, vault_client)
    if binding is _Binding.WITHHOLD:
        return None
    # A passage folded in from a quote of an Intimate source never reaches the
    # vault inside this entry (#3059, owner decision R5-2).
    body = await egress_body(session, entry, entry.message)
    await session.commit()
    outcome = await _send_within(
        store_and_classify(
            vault_client,
            entry_id=entry.id,
            body=body,
            classification=entry.classification,
            created_at=entry.timestamp,
        ),
        foreground_budget,
    )
    if outcome is None:
        # Nothing is reconciled here: a destination this write staged stays
        # staged, because the cut-short ingest may already have landed, and the
        # continuation owns the outcome.
        _defer_replication(session, entry, vault_client, finished=finished)
        return None
    # Bitwise ``|``, not ``or``: both helpers mutate ``entry`` and must both run.
    if _apply_vault_outcome(entry, outcome) | _unbind_if_nothing_sent(entry, binding, outcome):
        session.add(entry)
        await session.commit()
        await session.refresh(entry)
    await _after_vault_write(session, entry, vault_client, outcome, finished=finished)
    return outcome


async def _after_vault_write(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    outcome: VaultWriteOutcome,
    *,
    finished: bool,
) -> None:
    """Shadow-count a write that dialled, then classify a Finished one that stored.

    The shadow (#3059) fires whenever the ingest was dialled: a DEGRADED write
    -- a lost acknowledgement, or ``stored=False`` -- has still handed the body
    to the vault. ``_NOTHING_SENT`` is the same predicate that decides whether
    the staged destination is kept. It commits straight away so nothing is held
    across what follows; the Finish's scoped classification runs only on a
    durable INGESTED write.
    """
    if outcome.status not in _NOTHING_SENT:
        await observe_entry_lineage(session, LineageOperation.VAULT_WRITE, entry)
        await session.commit()
    if finished and outcome.status is VaultWriteStatus.INGESTED:
        await classify_finished_entry(session, vault_client, entry)


class _Binding(enum.Enum):
    """What staging a vault destination decided about one write."""

    WITHHOLD = "withhold"  # an earlier copy is owed to another vault: do not offer
    UNCHANGED = "unchanged"  # proceed; the recorded destination is already right
    BOUND = "bound"  # proceed; this write staged a new destination


#: Write outcomes that provably dialled no ingest: nothing reached any vault. A
#: SUSPENDED write was refused by the operator switch before the wire (#3107);
#: DEGRADED is absent because its ingest was dialled and may have landed.
_NOTHING_SENT = frozenset(
    {
        VaultWriteStatus.SKIPPED_INTIMATE,
        VaultWriteStatus.UNAVAILABLE,
        VaultWriteStatus.SUSPENDED,
    }
)


async def _bind_vault_destination(
    session: AsyncSession, entry: JournalEntry, vault_client: CreekVaultClient
) -> _Binding:
    """Record which vault is about to be offered this entry, or withhold the offer.

    Staged before the ingest dial (and committed with the caller's pre-dial
    commit), so a crash or a lost acknowledgement after Creek stores the entry
    still leaves a durable withdrawal marker bound to that vault. Nothing is
    staged when nothing can be sent: a local fallback dials nothing, and an
    Intimate entry is withheld from the wire before any dial. An entry whose
    earlier copy is owed to a *different* vault keeps that marker and is not
    offered to the new one: a single marker cannot describe two copies, and
    the owed one wins. A pre-binding copy is re-sent but never bound: its
    original may sit in an earlier vault, so adopting the connected one would
    let that vault report it withdrawn (#3095).

    The fingerprint comes from the same config read that built the request's
    client (:func:`resolved_vault_destination`), so a reconnect landing after
    that read cannot bind this write to a vault it does not dial.
    """
    undialled = _binding_without_a_dial(entry, vault_client)
    if undialled is not None:
        return undialled
    destination = await resolved_vault_destination(session, entry.user_id)
    if entry.vault_destination not in {None, destination}:
        logger.warning(
            "journal_vault_write_withheld",
            extra={"entry_id": entry.id, "reason": "destination_changed"},
        )
        return _Binding.WITHHOLD
    if _keeps_its_binding(entry, destination):
        return _Binding.UNCHANGED
    entry.vault_destination = destination
    session.add(entry)
    return _Binding.BOUND


def _keeps_its_binding(entry: JournalEntry, destination: str | None) -> bool:
    """Whether this send leaves ``entry``'s destination as it is.

    It is already bound, there is no vault to bind to, or its copy predates
    binding and so must never adopt the vault connected now (#3095).
    """
    return entry.vault_destination is not None or destination is None or is_pre_binding_copy(entry)


def _binding_without_a_dial(entry: JournalEntry, vault_client: CreekVaultClient) -> _Binding | None:
    """Decide the writes that can send nothing, so they stage nothing; ``None`` otherwise."""
    if type(vault_client) is LocalFallbackCreekVaultClient:
        return _Binding.UNCHANGED if entry.vault_destination is None else _Binding.WITHHOLD
    if tier_ceiling_for(entry.classification) is VaultTierCeiling.INTIMATE:
        return _Binding.UNCHANGED
    return None


def _unbind_if_nothing_sent(
    entry: JournalEntry, binding: _Binding, outcome: VaultWriteOutcome
) -> bool:
    """Drop a destination this write staged when the write provably sent nothing.

    A handshake that turned the write away, an Intimate skip, or an ingest the
    operator's vault-send suspension refused before the wire (#3107) sent no
    body; leaving the marker would make the entry owe a withdrawal for a copy
    that does not exist. A degraded ingest *was* dialled and keeps it.
    """
    if binding is not _Binding.BOUND or outcome.status not in _NOTHING_SENT:
        return False
    entry.vault_destination = None
    return True


async def _send_within(
    sending: Coroutine[object, object, VaultWriteOutcome], budget: float | None
) -> VaultWriteOutcome | None:
    """Await one send, or ``None`` once ``budget`` seconds pass first (``None``: no bound)."""
    if budget is None:
        return await sending
    try:
        async with asyncio.timeout(budget):
            return await sending
    except TimeoutError:
        return None


def _defer_replication(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    *,
    finished: bool,
) -> None:
    """Carry one save's cut-short replication on off-request (#3856).

    ``finished`` rides along, so a Finish whose replication ran long still
    classifies its entry once the continuation lands it, and an autosave's
    continuation still classifies nothing (#3859).

    Started in :func:`~services.creek_vault_relay.keyless_context`, so the
    request's relayed provider key ends with the request, and against the
    request's own engine. Content-free logging: the entry's id only.
    """
    if session.bind is None or entry.id is None:
        return
    factory = async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)
    logger.info(_DEFERRED_EVENT, extra={"entry_id": entry.id})
    task = asyncio.create_task(
        _replicate_off_request(
            factory, vault_client, user_id=entry.user_id, entry_id=entry.id, finished=finished
        ),
        context=keyless_context(),
    )
    _DEFERRED.add(task)
    task.add_done_callback(_DEFERRED.discard)


async def _replicate_off_request(
    factory: async_sessionmaker[AsyncSession],
    vault_client: CreekVaultClient,
    *,
    user_id: int,
    entry_id: int,
    finished: bool,
) -> None:
    """Send one entry exactly as a save does, under the save's own two locks.

    The account barrier outermost and the entry's serializer innermost, the
    fixed nesting everywhere the two meet. The entry is reloaded inside them, so
    an erasure, a deletion or a move to Intimate that linearized first is
    honoured: a gone account or entry sends nothing, and an Intimate one is
    withheld by :func:`record_vault_outcome` itself. A refused barrier or a
    database fault is logged content-free, and the entry stays saved, as any
    degraded write leaves it.
    """
    try:
        async with (
            factory() as session,
            hold_account(session, user_id),
            journal_vault_mutations.hold(session, entry_id),
        ):
            if not await account_is_live(session, user_id):
                return
            entry = await _live_entry(session, user_id=user_id, entry_id=entry_id)
            if entry is not None:
                await record_vault_outcome(session, entry, vault_client, finished=finished)
    except (SQLAlchemyError, HTTPException, OSError):
        # The barrier refusing (503), the database or its connection failing:
        # the entry stays saved, exactly as a degraded write leaves it.
        logger.warning(_DEFERRED_FAULT_EVENT, extra={"entry_id": entry_id})


async def _live_entry(session: AsyncSession, *, user_id: int, entry_id: int) -> JournalEntry | None:
    """The account's own entry if it still exists and is not deleted."""
    result = await session.execute(
        select(JournalEntry).where(
            col(JournalEntry.id) == entry_id,
            col(JournalEntry.user_id) == user_id,
            col(JournalEntry.deleted_at).is_(None),
        )
    )
    return result.scalars().first()


async def wait_for_deferred_journal_writes() -> None:
    """Wait for every off-request replication this process started (tests, shutdown)."""
    while _DEFERRED:
        await asyncio.gather(*tuple(_DEFERRED), return_exceptions=True)


async def close_deferred_journal_writes() -> None:
    """Cancel off-request replications at shutdown; each entry stays saved."""
    tasks = tuple(_DEFERRED)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
