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

**An ingest once dialled is never abandoned (#3905).** Cancelling the client
side of a request does not stop Creek from applying it, and Creek orders
nothing between an ingest and a later withdrawal of the same entry. So a budget
that runs out *during* the ingest no longer cancels it: the dial is handed to
the continuation, which waits for its answer before it takes the locks again.
Only then does it reconcile: it adopts the answer when the entry would still
send the same thing, sends again when it would not, and, for an entry that is
Intimate or deleted by then, withdraws the copy once more
(:mod:`services.journal_vault_late_copy`) -- a withdrawal now ordered after the
landing. A budget that runs out before the dial still cancels: nothing was sent.

**The reconciliation outlives the process (#3918 review).** A shutdown cancels
every continuation, and the process then exits, so waiting in memory is not
enough. Before a budgeted save dials, it stamps the entry -- under the entry's
lock, in the pre-dial commit -- as having a landing in flight
(:mod:`services.journal_vault_landing`), and whoever reconciles the answer clears
it. The continuation's wait is shielded, so cancelling it never cancels the dial;
a stamp left behind by a cancelled continuation is reconciled by the recovery
loop (:mod:`services.journal_vault_landing_recovery`) exactly as the
continuation would have, with the answer taken as unknown.

**Every dial carries a fresh revision (#3917).** Waiting for an answer orders
nothing when the answer is lost. So each dial is stamped with the entry's next
per-entry revision (:mod:`services.journal_vault_revision`), staged in the same
pre-dial commit, and a vault on Creek contract 0.52 refuses a write at or below
the revision the entry was last written or withdrawn at. A lost write queued
behind a later withdrawal is refused (``SUPERSEDED``), and a resend -- the
continuation's, the recovery loop's -- is N+1, never a replay of N.
"""

from __future__ import annotations

import asyncio
import enum
import logging
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Final

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import resolved_vault_destination
from domain.creek_vault import CreekVaultClient, VaultTierCeiling, tier_ceiling_for
from domain.dates import ensure_aware
from domain.privacy_tier import admits_egress
from models.journal_entry import JournalEntry
from services.account_egress_barrier import account_is_live, hold_account
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.creek_vault_relay import keyless_context
from services.creek_vault_withdraw import is_pre_binding_copy
from services.creek_vault_write import (
    VaultWriteOutcome,
    VaultWriteStatus,
    prepare_ingest,
    send_ingest,
)
from services.folded_quote_privacy import egress_body
from services.journal_finish_classify import (
    classify_finished_entry,
    close_finish_classifications,
    wait_for_finish_classifications,
)
from services.journal_vault_landing import owe_landing, settle_landing
from services.journal_vault_late_copy import withdraw_late_copy
from services.journal_vault_revision import bump_vault_revision
from services.journal_withdrawal_obligation import settle_replaced_copy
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

#: Ingests dialled under a foreground budget, held so none is collected mid-flight.
_DIALLED: set[asyncio.Task[VaultWriteOutcome]] = set()

#: What a dialled ingest that failed outside the seam's own errors is taken to be:
#: a write that may have landed.
_UNKNOWN_LANDING: Final = VaultWriteOutcome(
    status=VaultWriteStatus.DEGRADED, vault_ref=None, tags=()
)

_DEFERRED_EVENT: Final = "journal_vault_write_deferred"
_DEFERRED_FAULT_EVENT: Final = "journal_vault_write_deferred_fault"


def _apply_vault_outcome(
    entry: JournalEntry, outcome: VaultWriteOutcome, sent_version: int
) -> bool:
    """Reconcile an entry's ``vault_ref`` / ``vault_tags`` columns to a write outcome.

    Returns whether a column actually changed, so the caller commits only then:

    - ``INGESTED`` writes the new ref + tags (a re-ingest overwrites any prior
      ref; tags are empty while per-entry vault classification is deferred),
      and the text version that send carried (#3881). An edit that landed
      while the send was in flight leaves the row behind, so it is owed again.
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
        entry.vault_ingested_version = sent_version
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
    unsaved entry, or one whose earlier copy is owed to another vault). A save
    ignores it; a background send reads it to stop on a vault that cannot take
    writing just now.

    ``foreground_budget`` bounds how long the vault calls may hold the caller
    (#3856). Past it, the replication carries on off-request and this returns
    a ``DEGRADED`` outcome: the ingest may have been dialled, and its answer
    belongs to the continuation. ``None``, the default, waits for the
    vault's own answer; the off-request continuation's own re-sends use it.
    Background sends (:func:`services.corpus_vault_sort.offer_to_vault`) pass
    the save's budget, because every save on the account waits on the barrier
    they hold.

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
    sent = _Sent(
        entry_id=entry.id,
        body=await egress_body(session, entry, entry.message),
        classification=entry.classification,
        destination=entry.vault_destination,
        version=entry.content_version,
        revision=_next_revision(session, entry, vault_client),
    )
    landing = _stamp_landing(session, entry, vault_client, foreground_budget)
    await session.commit()
    outcome = await _send_within(vault_client, sent, entry.timestamp, foreground_budget)
    if isinstance(outcome, _CutShort):
        # Nothing is reconciled here: a destination this write staged stays
        # staged, and so does the landing stamp, because the cut-short ingest
        # may yet land, and the continuation owns the outcome.
        _defer_replication(
            session,
            entry,
            vault_client,
            _Continuation(finished=finished, cut=outcome, landing=landing),
        )
        # Not ``None`` ("nothing offered"): the ingest may have been dialled and
        # its answer is not known yet, which is what DEGRADED says. A background
        # sender reads it as a vault too slow to keep sending to just now.
        return _UNKNOWN_LANDING
    await _record_answer(session, entry, _Answered(outcome, sent.version, landing=landing), binding)
    await _after_vault_write(session, entry, vault_client, outcome, finished=finished)
    return outcome


def _next_revision(
    session: AsyncSession, entry: JournalEntry, vault_client: CreekVaultClient
) -> int | None:
    """Stage the revision this write's dial carries (#3917); ``None`` when it cannot dial.

    Committed by the caller's pre-dial commit, so a dial whose answer is lost
    leaves its revision behind and every later dial is above it.
    """
    if _binding_without_a_dial(entry, vault_client) is not None:
        return None
    return bump_vault_revision(session, entry)


def _stamp_landing(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    foreground_budget: float | None,
) -> datetime | None:
    """Stamp a landing in flight before a dial a budget may cut short; return its token.

    Only a budgeted write can be cut short and leave its dial to a continuation a
    shutdown may cancel, and only a write that can dial at all owes anything.
    Staged here and committed by the caller's pre-dial commit (#3918 review).
    """
    if foreground_budget is None or _binding_without_a_dial(entry, vault_client) is not None:
        return None
    token = owe_landing(entry, entry.vault_destination)
    session.add(entry)
    return token


@dataclass(frozen=True)
class _Answered:
    """One write's answer and what reconciling it records or clears.

    ``version`` is the content version the write carried, recorded as the
    ingested one when it landed (#3881). ``landing`` is the stamp the write made
    before dialling, cleared now that its answer is reconciled (#3918 review).
    """

    outcome: VaultWriteOutcome
    version: int
    landing: datetime | None = None


async def _record_answer(
    session: AsyncSession, entry: JournalEntry, answered: _Answered, binding: _Binding
) -> None:
    """Reconcile the entry's vault columns to one answered write, committing only a change.

    A write that landed replaced the vault's copy, so it also settles what a
    review owed for holding a page's words after that page became Intimate
    (#3060), in the same commit.
    """
    outcome = answered.outcome
    # Bitwise ``|``, not ``or``: every helper mutates ``entry`` and must run.
    if (
        _apply_vault_outcome(entry, outcome, answered.version)
        | _unbind_if_nothing_sent(entry, binding, outcome)
        | settle_landing(entry, answered.landing)
    ):
        session.add(entry)
        if outcome.status is VaultWriteStatus.INGESTED:
            await settle_replaced_copy(session, entry)
        await session.commit()
        await session.refresh(entry)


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


@dataclass(frozen=True)
class _Sent:
    """What one write offered the vault, the destination it was bound to then, and its revision.

    ``version`` is the content version the write carries, recorded as the
    ingested one when it lands (#3881). ``revision`` is the per-entry revision
    the dial carries (#3917), or ``None`` for a write that cannot dial.
    """

    entry_id: int
    body: str
    classification: str
    destination: str | None
    version: int
    revision: int | None = None


@dataclass(frozen=True)
class _CutShort:
    """A send the foreground budget outlasted.

    ``ingest`` is the dial still in flight, or ``None`` when the budget ran out
    before the body was dialled and so nothing was sent.
    """

    sent: _Sent
    ingest: asyncio.Task[VaultWriteOutcome] | None


@dataclass(frozen=True)
class _Continuation:
    """What an off-request continuation finishes.

    A Finish or not, any cut-short send, and the landing stamp the save wrote
    before dialling, which the continuation clears once it has reconciled.
    """

    finished: bool
    cut: _CutShort | None = None
    landing: datetime | None = None


class _Dial:
    """Send one prepared write, keeping a budgeted ingest's dial so it can be handed on."""

    def __init__(self) -> None:
        """Nothing dialled yet."""
        self.ingest: asyncio.Task[VaultWriteOutcome] | None = None

    async def offer(
        self, client: CreekVaultClient, sent: _Sent, created_at: datetime, *, shielded: bool
    ) -> VaultWriteOutcome:
        """Prepare, then dial; a ``shielded`` dial outlives a deadline that cancels its caller."""
        prepared = await prepare_ingest(
            client,
            entry_id=sent.entry_id,
            body=sent.body,
            classification=sent.classification,
            created_at=created_at,
        )
        if isinstance(prepared, VaultWriteOutcome):
            return prepared
        # The revision committed before this dial (#3917); the adapter sends it
        # only to a vault that orders revisions.
        prepared = replace(prepared, revision=sent.revision)
        if not shielded:
            return await send_ingest(client, prepared)
        self.ingest = asyncio.ensure_future(send_ingest(client, prepared))
        _DIALLED.add(self.ingest)
        self.ingest.add_done_callback(_DIALLED.discard)
        return await asyncio.shield(self.ingest)


async def _send_within(
    client: CreekVaultClient, sent: _Sent, created_at: datetime, budget: float | None
) -> VaultWriteOutcome | _CutShort:
    """Send ``sent``, or hand it on as :class:`_CutShort` once ``budget`` seconds pass first.

    ``None``: no bound. Under a bound, a dialled ingest is shielded, never
    cancelled (#3905): Creek would apply it anyway, unordered against later
    requests, so only waiting for its answer keeps those requests after it.
    """
    dial = _Dial()
    if budget is None:
        return await dial.offer(client, sent, created_at, shielded=False)
    try:
        async with asyncio.timeout(budget):
            return await dial.offer(client, sent, created_at, shielded=True)
    except TimeoutError:
        return _CutShort(sent=sent, ingest=dial.ingest)


def _defer_replication(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    continuation: _Continuation,
) -> None:
    """Carry one save's cut-short replication on off-request (#3856).

    ``continuation.finished`` rides along, so a Finish whose replication ran long still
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
            factory,
            vault_client,
            user_id=entry.user_id,
            entry_id=entry.id,
            continuation=continuation,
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
    continuation: _Continuation,
) -> None:
    """Send one entry exactly as a save does, under the save's own two locks.

    An ingest the save had already dialled (``continuation.cut``) is answered first,
    outside the locks, so everything below is ordered after Creek applied it.

    The account barrier outermost and the entry's serializer innermost, the
    fixed nesting everywhere the two meet. The entry is reloaded inside them, so
    an erasure, a deletion or a move to Intimate that linearized first is
    honoured: a gone account or entry sends nothing, and an Intimate one is
    withheld by :func:`record_vault_outcome` itself. A refused barrier or a
    database fault is logged content-free, and the entry stays saved, as any
    degraded write leaves it.

    The landing stamp is cleared only after the reconciliation, so a
    continuation cancelled or failing part-way leaves it for the recovery loop.
    """
    # Deliberately outside the ``try``: the only thing ``_landed`` lets escape is
    # ``CancelledError`` (a shutdown), which must end this task. Its dial is
    # shielded and its landing stamp stays for the recovery loop (#3918 review).
    landed = await _landed(continuation.cut)
    try:
        async with (
            factory() as session,
            hold_account(session, user_id),
            journal_vault_mutations.hold(session, entry_id),
        ):
            if not await account_is_live(session, user_id):
                return
            entry = await _entry_row(session, user_id=user_id, entry_id=entry_id)
            if entry is not None:
                await _carry_on(
                    session, entry, vault_client, landed, finished=continuation.finished
                )
                await _settle_landing(session, entry, continuation.landing)
    except (SQLAlchemyError, HTTPException, OSError):
        # The barrier refusing (503), the database or its connection failing:
        # the entry stays saved, exactly as a degraded write leaves it.
        logger.warning(_DEFERRED_FAULT_EVENT, extra={"entry_id": entry_id})


@dataclass(frozen=True)
class _Landed:
    """An ingest the save dialled, with the answer it finally got."""

    sent: _Sent
    answer: VaultWriteOutcome


async def _landed(cut: _CutShort | None) -> _Landed | None:
    """Wait for a cut-short save's dialled ingest; ``None`` when nothing was dialled.

    The wait is shielded: cancelling the continuation (a shutdown) cancels only
    this wait, never the dial, whose outcome Creek applies regardless. A bare
    ``gather`` would cancel its child, the dial itself (#3918 review).
    """
    if cut is None or cut.ingest is None:
        return None
    (answer,) = await asyncio.gather(asyncio.shield(cut.ingest), return_exceptions=True)
    if not isinstance(answer, VaultWriteOutcome):
        answer = _UNKNOWN_LANDING
    return _Landed(sent=cut.sent, answer=answer)


async def _carry_on(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    landed: _Landed | None,
    *,
    finished: bool,
) -> None:
    """Finish a cut-short save for ``entry``, as it stands now under its locks."""
    if landed is None:
        await _send_if_live(session, entry, vault_client, finished=finished)
        return
    if entry.deleted_at is None and admits_egress(entry.classification):
        await _adopt_or_resend(session, entry, vault_client, landed, finished=finished)
    # Deleted, or still live but Intimate now: the entry may no longer hold a
    # copy, so a dial that may have landed is withdrawn again. A dial that
    # provably sent nothing (``_NOTHING_SENT``) left no copy to chase.
    elif landed.answer.status not in _NOTHING_SENT:
        await withdraw_late_copy(
            session,
            entry,
            vault_client,
            sent_to=landed.sent.destination,
            current=await resolved_vault_destination(session, entry.user_id),
        )


async def _settle_landing(
    session: AsyncSession, entry: JournalEntry, token: datetime | None
) -> None:
    """Clear ``entry``'s landing stamp if it is still ``token``, committing only a change."""
    if settle_landing(entry, token):
        session.add(entry)
        await session.commit()


async def reconcile_unanswered_landing(
    session: AsyncSession, entry: JournalEntry, vault_client: CreekVaultClient
) -> None:
    """Reconcile a stamped dial whose answer nobody recorded, then clear its stamp.

    For the recovery loop (:mod:`services.journal_vault_landing_recovery`): the
    continuation that owned the dial was cancelled -- a shutdown -- or its process
    died. Called under the account barrier and the entry's serializer. The answer
    is unknown, so it is taken as a write that may have landed, exactly as
    :func:`_carry_on` takes a dial that failed outside the seam's errors: a live
    entry that may egress is sent again (it is owed), and one that is Intimate or
    deleted now is withdrawn again from the vault the dial went to. An unknown
    answer is never adopted, so the dialled body is never compared and is not
    kept: the stamp is content-free.
    """
    if entry.id is None or entry.vault_landing_at is None:
        return
    token = ensure_aware(entry.vault_landing_at)
    sent = _Sent(
        entry_id=entry.id,
        body="",
        classification=entry.classification,
        destination=entry.vault_landing_destination,
        # Never recorded: an unknown answer is not adopted, and a re-send
        # builds its own write at the version current then.
        version=entry.content_version,
    )
    landed = _Landed(sent=sent, answer=_UNKNOWN_LANDING)
    await _carry_on(session, entry, vault_client, landed, finished=False)
    await _settle_landing(session, entry, token)


async def _send_if_live(
    session: AsyncSession, entry: JournalEntry, vault_client: CreekVaultClient, *, finished: bool
) -> None:
    """Send an entry whose save dialled nothing, unless it was deleted meanwhile."""
    if entry.deleted_at is None:
        await record_vault_outcome(session, entry, vault_client, finished=finished)


async def _adopt_or_resend(
    session: AsyncSession,
    entry: JournalEntry,
    vault_client: CreekVaultClient,
    landed: _Landed,
    *,
    finished: bool,
) -> None:
    """Record the landed ingest if the entry would send the same now; send again if not.

    Sending again also overwrites an older body that landed after a newer one.
    """
    if landed.answer.status is VaultWriteStatus.INGESTED and await _sends_the_same(
        session, entry, landed.sent
    ):
        await _record_answer(
            session, entry, _Answered(landed.answer, landed.sent.version), _Binding.UNCHANGED
        )
        await _after_vault_write(session, entry, vault_client, landed.answer, finished=finished)
        return
    await record_vault_outcome(session, entry, vault_client, finished=finished)


async def _sends_the_same(session: AsyncSession, entry: JournalEntry, sent: _Sent) -> bool:
    """Whether a send of ``entry`` now would offer what ``sent`` offered, to the same vault."""
    if (entry.classification, entry.vault_destination) != (sent.classification, sent.destination):
        return False
    return await egress_body(session, entry, entry.message) == sent.body


async def _entry_row(session: AsyncSession, *, user_id: int, entry_id: int) -> JournalEntry | None:
    """The account's own entry if its row still exists, deleted or not."""
    result = await session.execute(
        select(JournalEntry).where(
            col(JournalEntry.id) == entry_id,
            col(JournalEntry.user_id) == user_id,
        )
    )
    return result.scalars().first()


async def wait_for_deferred_journal_writes() -> None:
    """Wait for every off-request replication, and the Finish passes they start (tests, shutdown).

    A continuation can start a Finish's scoped pass as it ends, so the two are
    drained together until neither has anything running (#4038).
    """
    while True:
        while _DEFERRED:
            await asyncio.gather(*tuple(_DEFERRED), return_exceptions=True)
        await wait_for_finish_classifications()
        # Another continuation may have started while the passes drained: go round again.
        if not _DEFERRED:
            return


async def close_deferred_journal_writes() -> None:
    """Cancel off-request replications at shutdown; each entry stays saved.

    A continuation waiting on a dialled ingest stops waiting, but the dial is
    shielded and the entry's landing stamp stays, so the recovery loop
    reconciles it after the restart (#3918 review). A Finish's scoped pass
    still running off-request is cancelled too (#4038).
    """
    tasks = tuple(_DEFERRED)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    await close_finish_classifications()
