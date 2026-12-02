"""One full vault pass when a bulk upload drains, run in the background (#3773).

A bulk upload sends many documents under one ``upload_run`` id, and none of
them drives the vault's ontologization ladder inline any more: a minute-long
pass inside each of forty requests was forty passes nobody needed, and the
six-hour clustering window closed behind the first, so most of a morning's
import was not clustered that day. Instead the client presses
``POST /corpus/import/complete`` once when its queue drains, and this module
carries that press to its end.

**The key stays in the request (#3815).** When the owner agreed to their own
AI key for this upload, the press carries it, and the press itself -- while it
holds the header -- hands the pass on (steps 1 and 2 below): the classification
job is admitted with the key and only its job id is recorded, on the pipeline's
own row. The key is never retained (R1-1 is skipped for this consent), never on
this module's row and never in a log, and the background driver that follows
only polls, exactly as it polls a keyless pass. Creek admits a key on
classification only today; the linkers (``embeddings``, ``eddies``,
``threads``) join this admission once Creek advertises keyed links
(Geoffe-Ga/Creek-Vault#2154), and until then climb keyless behind it.

**The run.** A background driver, off the request and holding no relayed key
(#3437):

1. handshakes the account's vault under the account barrier, recording a
   ``stopped`` run when the vault cannot be reached (#3679) or advertises no
   batch pipeline;
2. hands one ``bulk_import`` pass to the durable pipeline
   (:func:`services.creek_vault_pipeline.drive_vault_pipeline`): classification
   (Creek writes Praxis pages in that same pass), then embeddings, eddies
   and threads, every stage due whatever its window, each recorded in
   ``vaultpipelinerun``. The pipeline owns, heartbeats and resumes that pass;
   this run records that it was handed on (``dispatched_at``) so a resumed run
   never hands it on twice;
3. waits until the pass has ended on whichever worker drives it, read from
   the pipeline's own rows rather than this process's continuations
   (:mod:`services.vault_bulk_import_pass`, #3867), and records whether every
   stage of it completed (``pass_settled``), judged from the rows above the
   floor it recorded when it handed the pass on;
4. starts or joins the corpus sweep (:mod:`services.corpus_sort_run`) when a
   standing yes covers it and some writing is still unsorted -- only once the
   pass has ended, so the sweep never dials a vault still busy with it.

**Idempotent and single-flight.** One row per ``(account, batch)``, so a
second press of a batch joins its run; at most one ``running`` row per account,
enforced by the database, so a different batch pressed mid-run is recorded
``queued`` and promoted when the running one ends -- its documents landed after
the running pass's snapshot, so it is owed a pass of its own.

**Durable.** The running row carries a lease, refreshed by a heartbeat while
the driver waits. A run whose heartbeat goes stale is claimed by the next press
or by :func:`resume_bulk_import_runs` on the recovery loop. A shutdown cancels
drivers without marking anything, so their rows stay running and resumable.

**Never raises into a request, and content-free.** The route records a row and
returns; a stage's failure is the pipeline's own row, and the run that waited
for it completes with ``pass_settled`` false; any other fault marks the run
``failed``. Rows and log lines carry ids, counts and closed words only.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import Enum
from functools import partial
from typing import Final

from fastapi import HTTPException, status
from sqlalchemy import or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import CreekCapability, CreekVaultClient, VaultProviderKey
from domain.dates import ensure_aware
from models.vault_bulk_import_run import (
    BulkImportRunState,
    BulkImportStopReason,
    VaultBulkImportRun,
)
from services import corpus_sort_run
from services.account_egress_barrier import ensure_account_live, hold_account
from services.corpus_consent import load_consent
from services.corpus_ingest import INGEST_SOURCE
from services.creek_vault_pipeline import (
    VaultPipelineTrigger,
    drive_vault_pipeline,
    wait_for_account_pipeline,
)
from services.creek_vault_pipeline_unresolved import resolve_or_set_aside
from services.creek_vault_relay import forwarding_provider_key, keyless_context
from services.vault_bulk_import_pass import (
    MAX_PASS_WAIT,
    open_stages,
    pass_floor,
    pass_settled,
    read_clock,
    wait_for_pass_end,
)

logger = logging.getLogger(__name__)

#: How long a running row's heartbeat may go unrefreshed before the run counts
#: as abandoned. The driver refreshes it every :data:`HEARTBEAT_SECONDS` while
#: it waits on the pipeline, and its own dials -- one handshake, one admission
#: commit -- are bounded by the vault adapter's whole-request deadline (30s), so
#: three minutes is several heartbeats before a live driver could be mistaken
#: for a dead one. The :mod:`services.corpus_sort_run` horizon, for the same
#: reasons.
STALE_AFTER: Final[timedelta] = timedelta(minutes=3)

#: How often a waiting driver proves it is alive.
HEARTBEAT_SECONDS: Final[float] = 30.0

#: The log lines a run writes: ids and the closed vocabulary only.
FINISHED_EVENT: Final[str] = "vault_bulk_import_run_finished"
FAULT_EVENT: Final[str] = "vault_bulk_import_run_fault"
ORDERING_REFUSED_EVENT: Final[str] = "vault_bulk_import_run_ordering_refused"
#: A run stopped waiting for a pass that outlived ``MAX_PASS_WAIT`` (#3914).
BOUND_REACHED_EVENT: Final[str] = "vault_bulk_import_run_wait_bound_reached"
#: Recovery set a run aside: its account's vault client could not be resolved (#3904).
UNRESOLVED_EVENT: Final[str] = "vault_bulk_import_run_set_aside_unresolved"

#: Builds a vault client for an account, for a run resumed off any request.
VaultClientResolver = Callable[[AsyncSession, int], Awaitable[CreekVaultClient]]

#: In-process drivers by run id, so a shutdown can stop them and a test can
#: wait for them. The row, not this map, is the source of truth for a run.
_TASKS: dict[int, asyncio.Task[None]] = {}


class _UnrecordedFloor(Enum):
    """A run handed on before floors were recorded (#3867), so its pass's rows are unknown.

    Its pass cannot be told apart from an earlier one's: judged from floor ``0``,
    an older pass's completed rung would count for a stage this pass never
    reached (#3913). So such a run never reads as settled. A floor read now, at
    resume, would not help: it would sit above the rungs the pass already
    landed, and stand in the row for a floor nobody read at hand-on.
    """

    UNRECORDED = "unrecorded"


#: What a driver knows of its run's floor: ``None`` until the pass is handed on.
_Floor = int | _UnrecordedFloor | None


class _LeaseLostError(Exception):
    """The run's row is gone (its account was erased) or another driver holds it."""


class _NoBatchRunError(RuntimeError):
    """A press lost every insert race, yet no row for its batch exists."""

    def __init__(self) -> None:
        """Carry a static message; nothing about the account."""
        super().__init__("bulk import run conflict with no row for the batch")


@dataclass(frozen=True, slots=True)
class _Drive:
    """One driver's hold on one run."""

    run_id: int
    user_id: int
    owner: str
    #: The floor recorded with the hand-on; ``None`` until the pass is handed on.
    floor: _Floor
    #: When the pass was handed on, as recorded; ``None`` until it is.
    dispatched_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class _Ending:
    """How a run ended, in the closed vocabulary."""

    state: BulkImportRunState
    reason: BulkImportStopReason | None = None
    #: Whether every stage of the pass completed; on a completed run alone.
    settled: bool | None = None


def factory_for(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Background sessions against the same engine as ``session``."""
    if session.bind is None:
        msg = "vault bulk import run session is not bound"
        raise RuntimeError(msg)
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


def _new_owner() -> str:
    """A fresh, opaque lease token."""
    return uuid.uuid4().hex


def _is_live(run: VaultBulkImportRun, now: datetime) -> bool:
    """Whether a running row's driver has proved itself alive recently enough."""
    return run.heartbeat_at is not None and ensure_aware(run.heartbeat_at) > now - STALE_AFTER


async def find_run(session: AsyncSession, user_id: int, batch_id: str) -> VaultBulkImportRun | None:
    """This account's run for ``batch_id``, or ``None`` if the batch was never pressed.

    Scoped by the account, so a batch id another account minted reads as never
    pressed -- the id is the client's own, never a handle on anybody else's run.
    """
    result = await session.execute(
        select(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.user_id) == user_id,
            col(VaultBulkImportRun.batch_id) == batch_id,
        )
        .execution_options(populate_existing=True)
    )
    return result.scalars().first()


async def _claim(session: AsyncSession, run_id: int, now: datetime | None = None) -> str | None:
    """Take over a running row whose lease is stale; the new token, or ``None``.

    A compare-and-swap, so two claimants racing for one orphan cannot both win.
    The staleness test runs in SQL only, as in :mod:`services.corpus_sort_run`.
    ``now`` is the claimant's clock, the wall clock unless one is injected.
    """
    owner = _new_owner()
    now = datetime.now(UTC) if now is None else now
    result = await session.execute(
        update(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.id) == run_id,
            col(VaultBulkImportRun.state) == BulkImportRunState.RUNNING.value,
            or_(
                col(VaultBulkImportRun.heartbeat_at).is_(None),
                col(VaultBulkImportRun.heartbeat_at) <= now - STALE_AFTER,
            ),
        )
        .values(owner_id=owner, heartbeat_at=now)
        .returning(col(VaultBulkImportRun.id))
        .execution_options(synchronize_session=False)
    )
    claimed = result.scalar_one_or_none() is not None
    await session.commit()
    return owner if claimed else None


async def _promote(
    session: AsyncSession, user_id: int, now: datetime | None = None
) -> tuple[int, str] | None:
    """Start this account's oldest queued run, if none is running; its id and token.

    The single-flight index refuses the promotion while another row runs, and a
    refusal is simply "not yet": the running driver, or recovery, promotes it
    once that run ends. ``now`` stamps the new lease, the wall clock unless one
    is injected.
    """
    oldest = await session.execute(
        select(col(VaultBulkImportRun.id))
        .where(
            col(VaultBulkImportRun.user_id) == user_id,
            col(VaultBulkImportRun.state) == BulkImportRunState.QUEUED.value,
        )
        .order_by(col(VaultBulkImportRun.id))
        .limit(1)
    )
    run_id = oldest.scalar_one_or_none()
    if run_id is None:
        await session.commit()
        return None
    owner = _new_owner()
    try:
        result = await session.execute(
            update(VaultBulkImportRun)
            .where(
                col(VaultBulkImportRun.id) == run_id,
                col(VaultBulkImportRun.state) == BulkImportRunState.QUEUED.value,
            )
            .values(
                state=BulkImportRunState.RUNNING.value,
                owner_id=owner,
                heartbeat_at=datetime.now(UTC) if now is None else now,
            )
            .returning(col(VaultBulkImportRun.id))
            .execution_options(synchronize_session=False)
        )
        promoted = result.scalar_one_or_none() is not None
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return None
    return (run_id, owner) if promoted else None


def _forget(run_id: int, task: asyncio.Task[None]) -> None:
    """Drop a finished driver and observe its fault without leaking anything."""
    if _TASKS.get(run_id) is task:
        _TASKS.pop(run_id, None)
    if not task.cancelled() and task.exception() is not None:
        logger.warning(FAULT_EVENT, extra={"run_id": run_id})


def _spawn(
    factory: async_sessionmaker[AsyncSession], run_id: int, owner: str, client: CreekVaultClient
) -> None:
    """Start a driver for ``run_id`` off the request, holding no relayed key."""
    task = asyncio.create_task(
        _drive(factory, run_id=run_id, owner=owner, client=client), context=keyless_context()
    )
    _TASKS[run_id] = task
    task.add_done_callback(partial(_forget, run_id), context=keyless_context())


async def _take_over(
    session: AsyncSession, run: VaultBulkImportRun, client: CreekVaultClient
) -> None:
    """Claim a running row whose driver is dead, and carry it on from here."""
    if run.id is None or _is_live(run, datetime.now(UTC)):
        return
    owner = await _claim(session, run.id)
    if owner is not None:
        _spawn(factory_for(session), run.id, owner, client)


async def _start_if_its_turn(
    session: AsyncSession, run: VaultBulkImportRun, client: CreekVaultClient
) -> None:
    """Start the account's oldest queued run, if nothing is running any more."""
    promoted = await _promote(session, run.user_id)
    if promoted is not None:
        _spawn(factory_for(session), *promoted, client)


#: What joining a batch's run does, by the state it is in. A finished run is
#: simply answered: a repeated press of one drain is that drain's press. A
#: retry that landed more is pressed as a drain of its own, a new batch (#3870).
_JOINERS: Final = {
    BulkImportRunState.RUNNING.value: _take_over,
    BulkImportRunState.QUEUED.value: _start_if_its_turn,
}


async def _join(
    session: AsyncSession, run: VaultBulkImportRun, client: CreekVaultClient
) -> VaultBulkImportRun:
    """Join a batch's run; take over a dead driver, or start a queued run whose turn came."""
    joiner = _JOINERS.get(run.state)
    if joiner is not None:
        await joiner(session, run, client)
    await session.refresh(run)
    return run


async def _insert(session: AsyncSession, run: VaultBulkImportRun) -> bool:
    """Commit a new row; ``False`` when a uniqueness rule refused it."""
    session.add(run)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return False
    return True


@dataclass(frozen=True, slots=True)
class BulkImportPress:
    """One press: whose batch, which one, how much of it landed, and the key it may spend.

    ``relay_key`` is the owner's own key, for this press only (#3815). It is
    never written to the run's row and never handed to the driver.
    """

    user_id: int
    batch_id: str
    landed: int
    relay_key: VaultProviderKey | None = field(default=None, repr=False)


async def _hand_on_keyed(
    session: AsyncSession,
    drive: _Drive,
    client: CreekVaultClient,
    key: VaultProviderKey,
) -> None:
    """Hand the pass on inside the press, while it holds the owner's key (#3815).

    The classification job is admitted with the key and only its job id is
    committed, on the pipeline's own row; the key is relayed without being
    retained. A vault that cannot take the pass is left to the driver, which
    hands on keyless and records why it stopped: the key had nowhere to go. A
    lease lost meanwhile means another driver holds the run, and it carries on.
    Only classification is keyed today: Creek takes a key on its links once it
    advertises them (Geoffe-Ga/Creek-Vault#2154), and the linkers then join
    this same admission.
    """
    with forwarding_provider_key(key, retain=False), suppress(_LeaseLostError):
        await _hand_on(session, drive, client)


async def _start_running(
    session: AsyncSession, batch: BulkImportPress, client: CreekVaultClient
) -> VaultBulkImportRun | None:
    """Record the batch as the account's running run and start its driver; ``None`` if one runs.

    A keyed press hands the pass on itself before the driver starts, so the
    driver finds it dispatched and only follows it.
    """
    owner = _new_owner()
    running = VaultBulkImportRun(
        user_id=batch.user_id,
        batch_id=batch.batch_id,
        landed=batch.landed,
        state=BulkImportRunState.RUNNING.value,
        owner_id=owner,
        heartbeat_at=datetime.now(UTC),
    )
    if not await _insert(session, running):
        return None
    if running.id is None:
        return running
    if batch.relay_key is not None:
        drive = _Drive(running.id, batch.user_id, owner, floor=None)
        await _hand_on_keyed(session, drive, client, batch.relay_key)
        await session.refresh(running)
    _spawn(factory_for(session), running.id, owner, client)
    return running


async def _queue_behind(session: AsyncSession, batch: BulkImportPress) -> VaultBulkImportRun:
    """Record the batch queued behind the run going -- or answer the press that beat this one."""
    if await find_run(session, batch.user_id, batch.batch_id) is None:
        queued = VaultBulkImportRun(
            user_id=batch.user_id,
            batch_id=batch.batch_id,
            landed=batch.landed,
            state=BulkImportRunState.QUEUED.value,
        )
        if await _insert(session, queued):
            return queued
    winner = await find_run(session, batch.user_id, batch.batch_id)
    if winner is None:
        raise _NoBatchRunError
    return winner


async def _start(
    session: AsyncSession, batch: BulkImportPress, client: CreekVaultClient
) -> VaultBulkImportRun:
    """Record a new run and start its driver -- or queue it behind the one running."""
    started = await _start_running(session, batch, client)
    if started is not None:
        return started
    return await _queue_behind(session, batch)


async def start_or_join(
    session: AsyncSession, press: BulkImportPress, client: CreekVaultClient
) -> VaultBulkImportRun:
    """Start the vault pass this drained batch is owed, or join the one already recorded.

    Returns the run either way, so pressing twice is pressing once. ``client``
    is the vault this request resolved; the driver dials only through it.
    ``press.relay_key`` is the owner's key for this upload, when they agreed to
    it: it is spent only by a press that starts the run, inside this request. A
    press that joins a run, or queues behind one, spends nothing -- the run it
    joins was handed on already, and a queued run is promoted later by a
    driver that has no key.
    """
    existing = await find_run(session, press.user_id, press.batch_id)
    if existing is not None:
        return await _join(session, existing, client)
    return await _start(session, press, client)


def _recorded_floor(run: VaultBulkImportRun) -> _Floor:
    """The floor a dispatched run recorded; unrecorded for one dispatched before floors were."""
    if run.dispatched_at is None:
        return None
    if run.pass_floor_id is None:
        return _UnrecordedFloor.UNRECORDED
    return run.pass_floor_id


async def _judge(session: AsyncSession, user_id: int, floor: int | _UnrecordedFloor) -> bool:
    """Whether the pass above ``floor`` settled; never, when its floor went unrecorded."""
    if floor is _UnrecordedFloor.UNRECORDED:
        return False
    return await pass_settled(session, user_id, floor)


async def _prepare(session: AsyncSession, *, run_id: int, owner: str) -> _Drive | None:
    """Read the run this driver was started for; ``None`` if it no longer holds it."""
    run = await session.get(VaultBulkImportRun, run_id)
    if run is None or run.state != BulkImportRunState.RUNNING.value or run.owner_id != owner:
        await session.commit()
        return None
    drive = _Drive(
        run_id=run_id,
        user_id=run.user_id,
        owner=owner,
        floor=_recorded_floor(run),
        dispatched_at=None if run.dispatched_at is None else ensure_aware(run.dispatched_at),
    )
    await session.commit()
    return drive


async def _touch(session: AsyncSession, drive: _Drive, **values: object) -> None:
    """Write to the run this driver holds, refreshing its heartbeat; lose quietly if not held."""
    result = await session.execute(
        update(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.id) == drive.run_id,
            col(VaultBulkImportRun.owner_id) == drive.owner,
            col(VaultBulkImportRun.state) == BulkImportRunState.RUNNING.value,
        )
        .values(heartbeat_at=datetime.now(UTC), **values)
        .returning(col(VaultBulkImportRun.id))
        .execution_options(synchronize_session=False)
    )
    held = result.scalar_one_or_none() is not None
    await session.commit()
    if not held:
        raise _LeaseLostError


async def _beat(factory: async_sessionmaker[AsyncSession], drive: _Drive) -> None:
    """Refresh the heartbeat while the driver waits; stop once the lease is gone."""
    async with factory() as session:
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            try:
                await _touch(session, drive)
            except _LeaseLostError:
                return


async def _hand_on(session: AsyncSession, drive: _Drive, client: CreekVaultClient) -> _Ending | int:
    """Handshake, then hand one bulk pass to the durable pipeline; its floor, or why not.

    Inside the account barrier, as every dial to this account's vault is: the
    handshake is a dial, and the pass is admitted to the queue under it. The
    climb itself is the pipeline's keyless continuation, which orders each of
    its own dials. The floor is read just before the pass is admitted and
    recorded with ``dispatched_at``, so a driver that resumes the run judges
    the same rows.
    """
    async with hold_account(session, drive.user_id):
        await ensure_account_live(session, drive.user_id)
        handshake = await client.handshake()
        if not handshake.available:
            return _Ending(BulkImportRunState.STOPPED, BulkImportStopReason.VAULT_UNAVAILABLE)
        if not client.supports(CreekCapability.PIPELINE):
            return _Ending(BulkImportRunState.STOPPED, BulkImportStopReason.PIPELINE_UNSUPPORTED)
        floor = await pass_floor(session, drive.user_id)
        await drive_vault_pipeline(
            session, client, user_id=drive.user_id, trigger=VaultPipelineTrigger.BULK_IMPORT
        )
    await _touch(session, drive, dispatched_at=datetime.now(UTC), pass_floor_id=floor)
    return floor


async def _start_the_sweep(session: AsyncSession, user_id: int, client: CreekVaultClient) -> None:
    """Start or join the corpus sweep, when a standing yes covers it and writing waits.

    Guarded here rather than left to the sweep: without a yes it would record a
    refused sort the person never asked for, and with nothing pending it would
    record an empty one.
    """
    if not (await load_consent(session, user_id=user_id, source=INGEST_SOURCE)).granted:
        await session.commit()
        return
    if await corpus_sort_run.count_unsorted(session, user_id) == 0:
        await session.commit()
        return
    await corpus_sort_run.start_or_join(session, user_id=user_id, client=client)


async def _wait(session: AsyncSession, drive: _Drive) -> bool:
    """Wait for the pass to end, at most :data:`MAX_PASS_WAIT` from its hand-on; whether it did.

    The bound counts from the recorded hand-on, so a driver that resumes the
    run does not start the wait afresh. Past it, the stages still open are
    named, by closed stage word only, and the run steps aside unsettled.
    """
    handed_on_at = read_clock() if drive.dispatched_at is None else drive.dispatched_at
    if await wait_for_pass_end(
        session,
        drive.user_id,
        still_held=partial(_touch, session, drive),
        deadline=handed_on_at + MAX_PASS_WAIT,
    ):
        return True
    stages = await open_stages(session, drive.user_id, now=read_clock())
    logger.warning(BOUND_REACHED_EVENT, extra={"run_id": drive.run_id, "open_stages": stages})
    return False


async def _carry(session: AsyncSession, drive: _Drive, client: CreekVaultClient) -> _Ending:
    """Hand the pass on unless a previous driver already did, wait for it to end, then sweep.

    The wait reads the pipeline's rows, so it holds whoever drives the pass --
    this process, another worker, or recovery (#3867). This process's own
    continuation is awaited first, which spares the reads when it is the one.
    A pass that outlives its bound (#3914) completes the run unsettled and
    unswept: the vault may still be busy with it.
    """
    floor = drive.floor
    if floor is None:
        handed_on = await _hand_on(session, drive, client)
        if isinstance(handed_on, _Ending):
            return handed_on
        floor = handed_on
    await wait_for_account_pipeline(drive.user_id)
    if not await _wait(session, drive):
        return _Ending(BulkImportRunState.COMPLETED, settled=False)
    settled = await _judge(session, drive.user_id, floor)
    await _start_the_sweep(session, drive.user_id, client)
    return _Ending(BulkImportRunState.COMPLETED, settled=settled)


async def _finish(session: AsyncSession, drive: _Drive, ending: _Ending) -> None:
    """Close the run this driver holds, release its lease, and say how it ended."""
    now = datetime.now(UTC)
    await session.execute(
        update(VaultBulkImportRun)
        .where(
            col(VaultBulkImportRun.id) == drive.run_id,
            col(VaultBulkImportRun.owner_id) == drive.owner,
        )
        .values(
            state=ending.state.value,
            stop_reason=None if ending.reason is None else ending.reason.value,
            pass_settled=ending.settled,
            finished_at=now,
            # The run's one notice (#3878): this write is guarded by the lease,
            # so only the driver that ends the run records it, and only once.
            notice_at=now,
            owner_id=None,
            heartbeat_at=None,
        )
        .execution_options(synchronize_session=False)
    )
    await session.commit()
    logger.info(
        FINISHED_EVENT,
        extra={
            "user_id": drive.user_id,
            "run_id": drive.run_id,
            "state": ending.state.value,
            "stop_reason": None if ending.reason is None else ending.reason.value,
        },
    )


async def _on_refusal(session: AsyncSession, drive: _Drive, refusal: HTTPException) -> None:
    """Answer the account barrier refusing this driver, as the sort run does (#3675).

    A 401 is the account erased: its row went with it, and there is nothing to
    say. Anything else is the barrier unable to order egress, and the run fails
    after one line naming it, rather than going stale and being retried silently.
    """
    if refusal.status_code == status.HTTP_401_UNAUTHORIZED:
        return
    await session.rollback()
    logger.warning(ORDERING_REFUSED_EVENT, extra={"user_id": drive.user_id, "run_id": drive.run_id})
    await _finish(session, drive, _Ending(BulkImportRunState.FAILED))


async def _drive_one(
    factory: async_sessionmaker[AsyncSession],
    *,
    run_id: int,
    owner: str,
    client: CreekVaultClient,
) -> int | None:
    """Carry one run to its end in a session of its own; the account, once it has ended.

    Cancellation (a shutdown) is not caught, so the row stays running and is
    resumed. A lost lease ends this driver quietly. Any other fault marks the
    run failed and is re-raised for :func:`_forget` to note in ids only.
    """
    async with factory() as session:
        drive = await _prepare(session, run_id=run_id, owner=owner)
        if drive is None:
            return None
        heartbeat = asyncio.create_task(_beat(factory, drive))
        try:
            ending = await _carry(session, drive, client)
        except _LeaseLostError:
            return None
        except HTTPException as refusal:
            await _on_refusal(session, drive, refusal)
            return drive.user_id
        except Exception:
            await session.rollback()
            await _finish(session, drive, _Ending(BulkImportRunState.FAILED))
            raise
        finally:
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)
        await _finish(session, drive, ending)
        return drive.user_id


async def _drive(
    factory: async_sessionmaker[AsyncSession],
    *,
    run_id: int,
    owner: str,
    client: CreekVaultClient,
) -> None:
    """Carry one run to its end, then start the account's next queued run, if any."""
    user_id = await _drive_one(factory, run_id=run_id, owner=owner, client=client)
    if user_id is None:
        return
    async with factory() as session:
        promoted = await _promote(session, user_id)
    if promoted is not None:
        _spawn(factory, *promoted, client)


async def _start_recovered(
    session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    held: tuple[int, str],
    user_id: int,
) -> None:
    """Start the driver for a run this worker just claimed or promoted, if its client resolves.

    One whose client cannot be resolved is set aside alone (#3904): the rest of
    the tick goes on, and the lease just stamped on it, which no driver beats,
    keeps it out of recovery until that lease goes stale.
    """
    run_id, owner = held
    client = await resolve_or_set_aside(
        resolve_client, session, run_id=run_id, user_id=user_id, event=UNRESOLVED_EVENT
    )
    if client is not None:
        _spawn(factory, run_id, owner, client)


async def _resume_stale(
    session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    now: datetime,
) -> None:
    """Claim and restart every running row whose driver has gone stale by ``now``."""
    result = await session.execute(
        select(col(VaultBulkImportRun.id), col(VaultBulkImportRun.user_id)).where(
            col(VaultBulkImportRun.state) == BulkImportRunState.RUNNING.value,
            or_(
                col(VaultBulkImportRun.heartbeat_at).is_(None),
                col(VaultBulkImportRun.heartbeat_at) <= now - STALE_AFTER,
            ),
        )
    )
    for run_id, user_id in result.all():
        owner = await _claim(session, run_id, now)
        if owner is not None:
            await _start_recovered(session, factory, resolve_client, (run_id, owner), user_id)


async def _promote_waiting(
    session: AsyncSession,
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    now: datetime,
) -> None:
    """Start the oldest queued run of every account that has none running."""
    result = await session.execute(
        select(col(VaultBulkImportRun.user_id))
        .where(col(VaultBulkImportRun.state) == BulkImportRunState.QUEUED.value)
        .distinct()
    )
    for user_id in result.scalars().all():
        promoted = await _promote(session, user_id, now)
        if promoted is not None:
            await _start_recovered(session, factory, resolve_client, promoted, user_id)


async def resume_bulk_import_runs(
    factory: async_sessionmaker[AsyncSession],
    resolve_client: VaultClientResolver,
    *,
    now: datetime | None = None,
) -> None:
    """Resume every run a dead worker left, and start every run whose turn has come.

    Called on the recovery loop, so a pass a deploy interrupted is finished
    without anybody uploading again. Two workers racing for one row meet in the
    compare-and-swaps of :func:`_claim` and :func:`_promote`; one wins. ``now``
    is the tick's clock, the wall clock unless one is injected.
    """
    tick = datetime.now(UTC) if now is None else now
    async with factory() as session:
        await _resume_stale(session, factory, resolve_client, tick)
        await _promote_waiting(session, factory, resolve_client, tick)


async def wait_for_bulk_import_tasks() -> None:
    """Wait until no driver is running in this process; faults are noted, not raised."""
    while tasks := tuple(task for task in _TASKS.values() if not task.done()):
        await asyncio.gather(*tasks, return_exceptions=True)


async def close_bulk_import_tasks() -> None:
    """Cancel this process's drivers on shutdown; their rows stay running and resumable."""
    tasks = tuple(_TASKS.values())
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    _TASKS.clear()
