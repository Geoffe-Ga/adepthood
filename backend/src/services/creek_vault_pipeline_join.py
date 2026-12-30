"""The scheduler's own rows: recording a rung, and joining a classification already going.

Split out of :mod:`services.creek_vault_pipeline` so the driver keeps to the
ladder. Everything here reads or writes ``vaultpipelinerun`` and
``vaultpipelinefollowup`` for one account under the per-user scheduler lock;
nothing dials a vault or owns a lease. The driver imports each name under its
old private spelling, so its call sites read as they always have.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import case, delete, text, update
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import SQLModel, col, select

from domain.creek_vault import VaultPipelineStage
from models.vault_pipeline_follow_up import VaultPipelineFollowUp
from models.vault_pipeline_run import LIVE_STAGES, VaultPipelineOutcome, VaultPipelineRun
from services.advisory_lock_namespaces import CLASSIFICATION_SCHEDULER_LOCK_NAMESPACE
from services.creek_vault_pipeline_results import StageCounts
from services.creek_vault_pipeline_scope import (
    VaultPipelineTrigger,
    kept_or_deeper,
    stronger_scope_expression,
    strongest_trigger,
)

#: What a rung that reached nothing records: zero counts, no reason.
NOTHING_REACHED = StageCounts()

#: Outcomes recorded before any socket opens, so they carry no attempt.
UNSENT_OUTCOMES: frozenset[VaultPipelineOutcome] = frozenset(
    {VaultPipelineOutcome.QUEUED, VaultPipelineOutcome.DEFERRED}
)


@dataclass(frozen=True)
class StageContext:
    """The persisted identity shared by every attempt at one logical rung."""

    user_id: int
    stage: VaultPipelineStage
    trigger: VaultPipelineTrigger
    resume_claim_id: str | None = None


def record(
    session: AsyncSession,
    context: StageContext,
    outcome: VaultPipelineOutcome,
    counts: StageCounts = NOTHING_REACHED,
) -> VaultPipelineRun:
    """Stage one attempt's row and hand it back. The caller owns the commit."""
    claimed_at = datetime.now(UTC) if context.resume_claim_id is not None else None
    run = VaultPipelineRun(
        user_id=context.user_id,
        stage=context.stage.value,
        trigger=context.trigger.value,
        outcome=outcome.value,
        attempt_count=0 if outcome in UNSENT_OUTCOMES else 1,
        resume_claim_id=context.resume_claim_id,
        resume_claimed_at=claimed_at,
        fragments_seen=counts.seen,
        fragments_touched=counts.touched,
        fragments_lost=counts.lost,
        praxis_marked=counts.praxis_marked,
    )
    session.add(run)
    return run


async def lock_classification_scheduler(session: AsyncSession, user_id: int) -> None:
    """Serialize run admission and terminalization for one PostgreSQL user.

    The lock is transaction-scoped, so every caller releases it by committing
    the scheduling mutation that it protects.  SQLite's deterministic writer
    queue supplies the equivalent test-only serialization.
    """
    if session.get_bind().dialect.name != "postgresql":
        return
    await session.execute(
        text("SELECT pg_advisory_xact_lock(:namespace, :user_id)"),
        {
            "namespace": CLASSIFICATION_SCHEDULER_LOCK_NAMESPACE,
            "user_id": user_id,
        },
    )


async def persist_follow_up_intent(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> None:
    """Durably merge one post-snapshot write into the per-user intent row."""
    table = SQLModel.metadata.tables["vaultpipelinefollowup"]
    insert = (
        postgresql_insert(table)
        if session.get_bind().dialect.name == "postgresql"
        else sqlite_insert(table)
    )
    incoming = trigger.value
    merged = kept_or_deeper(table.c.trigger, trigger)
    statement = insert.values(user_id=user_id, trigger=incoming).on_conflict_do_update(
        index_elements=[table.c.user_id],
        set_={"trigger": merged},
    )
    await session.execute(statement)
    # The marker must be visible while a terminalizer owns the run row.  Keeping
    # it in the later, potentially blocking UPDATE transaction recreates the
    # finish-vs-join deadlock this table exists to break.
    await session.commit()


async def pending_follow_up(
    session: AsyncSession,
    user_id: int,
    *,
    for_update: bool = False,
) -> VaultPipelineFollowUp | None:
    """Read the content-free follow-up marker for ``user_id``."""
    statement = select(VaultPipelineFollowUp).where(col(VaultPipelineFollowUp.user_id) == user_id)
    if for_update:
        statement = statement.with_for_update()
    result = await session.execute(statement)
    return result.scalars().one_or_none()


async def intent_for_queued_stage(
    session: AsyncSession, user_id: int, stage: VaultPipelineStage, trigger: str | None
) -> VaultPipelineFollowUp | None:
    """The joined-write intent a queued run takes over, locked, or ``None``.

    The intent row asks for a classification, so only a queued classification
    reads it and takes its scope. A linker queued on its own
    (:func:`services.creek_vault_pipeline_single.queue_linker_alone`) is not
    one: it leaves the intent for the classification it was written for.

    Nor is a classification pressed alone from its own row (``trigger`` is
    :attr:`~services.creek_vault_pipeline_scope.VaultPipelineTrigger.ON_DEMAND_STAGE`,
    #3874): the press promised that one stage, so it neither climbs for the
    deeper occasion nor spends its intent. Landing the pressed classification
    queues that occasion's own pass from the intent still standing.
    """
    if stage is not VaultPipelineStage.CLASSIFY:
        return None
    if trigger == VaultPipelineTrigger.ON_DEMAND_STAGE.value:
        return None
    return await pending_follow_up(session, user_id, for_update=True)


async def consume_follow_up(session: AsyncSession, user_id: int) -> None:
    """Delete a marker once an unadmitted queued run carries its scope."""
    await session.execute(
        delete(VaultPipelineFollowUp).where(col(VaultPipelineFollowUp.user_id) == user_id)
    )


@dataclass(frozen=True)
class ClassificationJoin:
    """Result of joining a snapshot, including work this caller must start."""

    joined: bool
    queued: VaultPipelineRun | None = None


async def observe_active_snapshot(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> tuple[str | None, str | None] | None:
    """Persist intent for the active run and return its immutable scope values."""
    observed = await active_classification(session, user_id)
    if observed is None:
        return None
    snapshot = observed.trigger, observed.follow_up_trigger
    await session.commit()
    await persist_follow_up_intent(session, user_id, trigger)
    return snapshot


async def finish_active_join(
    session: AsyncSession,
    user_id: int,
    active: VaultPipelineRun | None,
) -> ClassificationJoin | None:
    """Commit an active-row join, consuming intent when admission is still pending."""
    if active is None:
        return None
    queued = active if active.outcome == VaultPipelineOutcome.QUEUED.value else None
    if queued is not None:
        await consume_follow_up(session, user_id)
    await session.commit()
    return ClassificationJoin(joined=True, queued=queued)


async def materialize_missed_join(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
    observed_scope: tuple[str | None, str | None],
) -> ClassificationJoin:
    """Create the queue when the observed run terminalized before the join."""
    pending = await pending_follow_up(session, user_id, for_update=True)
    successor_scope = strongest_trigger(
        *observed_scope,
        trigger.value,
        None if pending is None else pending.trigger,
    )
    queued = record(
        session,
        StageContext(
            user_id=user_id,
            stage=VaultPipelineStage.CLASSIFY,
            trigger=successor_scope,
        ),
        VaultPipelineOutcome.QUEUED,
    )
    await consume_follow_up(session, user_id)
    await session.commit()
    return ClassificationJoin(joined=True, queued=queued)


async def join_active_classification(
    session: AsyncSession,
    user_id: int,
    trigger: VaultPipelineTrigger,
) -> ClassificationJoin:
    """Persist that this write is not covered by an admitted shared snapshot.

    An ``attempted`` row has already crossed the admission boundary, so a write
    joining it requests one later pass without rewriting the active pass's
    provenance.  A ``queued`` row has not opened a socket yet; a write joining
    that promise is safely coalesced into it, with document-import scope winning
    over journal scope.

    The first read establishes whether this successful write arrived while a
    snapshot was active.  If so, its scope is committed to the separate intent
    row *before* this function waits on the per-user scheduler lock.  A
    terminalizer can therefore consume that intent even while it owns the run
    row; if it committed first, this writer materializes the durable queue.

    This ordering is specifically stronger than one conditional PostgreSQL
    ``UPDATE``. Under READ COMMITTED a statement that found an attempted row,
    waited on its lock, and then saw it become terminal does not rescan for a
    successor inserted after its original statement snapshot.
    """
    observed_scope = await observe_active_snapshot(session, user_id, trigger)
    if observed_scope is None:
        return ClassificationJoin(joined=False)

    await lock_classification_scheduler(session, user_id)
    stronger_scope = stronger_scope_expression(trigger)
    joined = await session.execute(
        update(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value)
        .where(
            col(VaultPipelineRun.outcome).in_(
                (
                    VaultPipelineOutcome.QUEUED.value,
                    VaultPipelineOutcome.ATTEMPTED.value,
                )
            )
        )
        .values(
            trigger=case(
                (
                    col(VaultPipelineRun.outcome) == VaultPipelineOutcome.QUEUED.value,
                    stronger_scope,
                ),
                else_=col(VaultPipelineRun.trigger),
            ),
            follow_up_trigger=case(
                (
                    col(VaultPipelineRun.outcome) == VaultPipelineOutcome.ATTEMPTED.value,
                    stronger_scope,
                ),
                else_=col(VaultPipelineRun.follow_up_trigger),
            ),
        )
        .returning(VaultPipelineRun)
    )
    active = joined.scalars().one_or_none()
    finished = await finish_active_join(session, user_id, active)
    if finished is not None:
        return finished
    return await materialize_missed_join(
        session,
        user_id,
        trigger,
        observed_scope,
    )


async def active_classification(
    session: AsyncSession,
    user_id: int,
) -> VaultPipelineRun | None:
    """Return the one queued or attempted classification for this account."""
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value)
        .where(
            col(VaultPipelineRun.outcome).in_(
                (
                    VaultPipelineOutcome.QUEUED.value,
                    VaultPipelineOutcome.ATTEMPTED.value,
                )
            )
        )
    )
    return result.scalars().one_or_none()


async def pipeline_pass_in_flight(session: AsyncSession, user_id: int) -> bool:
    """Whether any rung of this account's ladder is queued or awaiting its answer.

    The rows the partial unique index ``ix_vaultpipelinerun_active_user_stage_unique``
    spans, less any left in flight for a rung the ladder no longer has
    (``temporal``, #3817): nothing will ever answer one. Read for the caller's
    own account alone, and committed before it returns, so no pooled connection
    outlives the answer.
    """
    result = await session.execute(
        select(col(VaultPipelineRun.id))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.stage).in_(LIVE_STAGES))
        .where(
            col(VaultPipelineRun.outcome).in_(
                (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)
            )
        )
        .limit(1)
    )
    found = result.first() is not None
    await session.commit()
    return found
