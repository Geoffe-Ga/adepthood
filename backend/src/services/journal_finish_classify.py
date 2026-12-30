"""Classify the one entry a writer just finished, and nothing else (#3859).

Until #3859 every journal save, autosaves included, ended by driving the vault's
pipeline: a whole-corpus LLM classification job, debounced to once per fifteen
minutes. Creek skipped the fragments it had already stamped, but it still walked
and parsed the whole corpus under the vault's content lock, and on a
shared-cpu-1x managed vault that held the lock and the CPU often enough to block
an upload (2026-11-29).

Now only an explicit Finish classifies, and only that entry. Creek 0.40 accepts
``journal_external_ids`` on ``POST /v1/classifications`` (Creek-Vault#2182), and
the entry's id is the ``external_id`` its journal write used. A vault that does
not list 0.40 is asked nothing: a Finish there classifies nothing rather than
the whole corpus. Whole-corpus classification stays where a person asked for it
("Try to fix now") or a bulk import occasioned it.

**Only under the switch (#4002).** The owner's rule of 2026-12-22 is that
sorting follows "What reflections draw on": a Finish asks for a pass only while
the writer has a standing yes for their journal, re-read under the account
barrier. Without it the entry is still replicated and finished, and the vault is
asked to sort nothing.

Best-effort, like the replication before it: the entry is already saved, so a
vault that refuses, sheds or does not answer within
:data:`FINISH_CLASSIFY_SECONDS` is logged by entry id and the Finish still
succeeds. Nothing here records a ``VaultPipelineRun``: a pass over one entry is
not an attempt at the corpus-wide stage, and must not hold the debounce of the
pass that is.

**The pass is asked for after the Finish has answered (#4038).** Creek holds a
scoped ``POST /v1/classifications`` until the same consumer's active pipeline
job ends (its ``OWN_JOB_WAIT_SECONDS``, ten seconds), and every account's vault
sees adepthood as one consumer. After a bulk upload queues its ladder, every
Finish therefore waited out its whole submit bound, then five seconds, for an
answer nobody reads. So :func:`classify_finished_entry` now only checks the
entry and starts :func:`_classify_off_request`, which takes the account barrier
itself, re-reads the entry (one deleted or moved to Intimate meanwhile is left
alone) and submits under :data:`FINISH_CLASSIFY_SECONDS`, which outlasts
Creek's hold (#4040). The task runs in a copy of the
request's context, so a key the Finish relayed reaches this one pass and is
retained exactly as before; it is spent on nothing else and ends with the task,
which :data:`FINISH_PASS_DEADLINE_SECONDS` bounds end to end.
"""

from __future__ import annotations

import asyncio
import logging
from contextvars import copy_context
from typing import Final, Protocol

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import (
    CreekCapabilityUnsupportedError,
    CreekVaultClient,
    CreekVaultError,
    VaultPipelineStage,
    VaultProviderKey,
    VaultTierCeiling,
    tier_ceiling_for,
)
from domain.vault_classification_scope import CreekVaultScopedClassifyClient
from models.corpus_fragment import CorpusSource
from models.journal_entry import JournalEntry
from services.account_egress_barrier import account_is_live, hold_account
from services.corpus_consent import load_consent
from services.vault_classification_key import classification_submit_key, relaying

logger = logging.getLogger(__name__)

#: How long the off-request pass waits for the vault to accept its submit. The
#: answer is a ``202`` with a durable job id, so a healthy vault answers at once.
#: One running this consumer's own pipeline job holds the submit for up to ten
#: seconds (Creek's ``OWN_JOB_WAIT_SECONDS``) before it admits the pass or
#: refuses it, so the bound sits past that hold: at five seconds a Finish during
#: a bulk upload's ladder always gave up first (#4040). No reply waits on it.
FINISH_CLASSIFY_SECONDS: Final = 15.0

#: The longest a Finish's off-request pass may live, the wait for the account
#: barrier included (#4038). A key the Finish relayed rides in that task's
#: context, so this bounds how long past the response the key can exist: past
#: it the pass is abandoned, logged, and the entry stays finished unclassified.
FINISH_PASS_DEADLINE_SECONDS: Final = 30.0

#: The longest the pass holds the account barrier while its submit is out
#: (2026-12-22). Every save on the account waits on that barrier, so a submit
#: Creek holds for its own job (up to ten seconds) held the writer's next save
#: or Finish for as long. Past this the dial, already started under the
#: barrier, finishes outside it, as a save's cut-short ingest does (#3905):
#: the barrier ordered its start against an erasure, and a scoped pass sends
#: no text that a later write could need ordering against.
FINISH_PASS_BARRIER_SECONDS: Final = 5.0

_SUBMITTED_EVENT: Final = "journal_finish_classify_submitted"
_UNSCOPED_VAULT_EVENT: Final = "journal_finish_classify_unsupported"
_FAILED_EVENT: Final = "journal_finish_classify_failed"
_SCHEDULED_EVENT: Final = "journal_finish_classify_scheduled"
_FAULT_EVENT: Final = "journal_finish_classify_fault"

#: The scoped passes still running off-request, so shutdown and tests can await them.
_PENDING: set[asyncio.Task[None]] = set()


class _ScopingVaultClient(CreekVaultClient, CreekVaultScopedClassifyClient, Protocol):
    """A vault client that can also scope a pass: what the off-request pass is handed."""


async def classify_finished_entry(
    session: AsyncSession, vault_client: CreekVaultClient, entry: JournalEntry
) -> None:
    """Start the scoped pass over ``entry``'s own fragments, once, and never raise.

    Nothing is started for an unsaved entry, an Intimate one (it never reached
    the vault), a client that cannot scope (one without
    :meth:`~domain.creek_vault.CreekVaultScopedClassifyClient.classify_journal_entries`),
    or a session with no engine to open the pass's own session from. This
    commits, so the caller's pooled connection is not held while the pass
    waits for the barrier, and returns at once: the submit runs in
    :func:`_classify_off_request` (#4038).

    The writer's key is handled as at the pipeline's own classification
    admission (:func:`services.vault_classification_key.classification_submit_key`):
    a key this request relays is spent and retained for background passes, and
    a keyless Finish -- an off-request continuation included -- relays the
    account's stored copy when there is one.
    """
    if entry.id is None or tier_ceiling_for(entry.classification) is VaultTierCeiling.INTIMATE:
        return
    if not isinstance(vault_client, CreekVaultScopedClassifyClient):
        return
    if session.bind is None:
        return
    entry_id, user_id = entry.id, entry.user_id
    factory = async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)
    await session.commit()
    logger.info(_SCHEDULED_EVENT, extra={"entry_id": entry_id})
    # A copy of the request's own context, not ``keyless_context``: a key the
    # Finish relayed is meant for exactly this pass, which only moved off the
    # request. The task spends it once and ends.
    task = asyncio.create_task(
        _classify_off_request(factory, vault_client, user_id=user_id, entry_id=entry_id),
        context=copy_context(),
    )
    _PENDING.add(task)
    task.add_done_callback(_PENDING.discard)


async def _classify_off_request(
    factory: async_sessionmaker[AsyncSession],
    vault_client: _ScopingVaultClient,
    *,
    user_id: int,
    entry_id: int,
) -> None:
    """Submit one Finished entry's scoped pass under the account barrier.

    The barrier orders the submit's start against the account's erasure, as it
    did when the Finish request held it, and is held at most
    :data:`FINISH_PASS_BARRIER_SECONDS` while the submit is out.
    :data:`FINISH_PASS_DEADLINE_SECONDS` bounds the whole task, the barrier
    wait included, so a relayed key never outlives the response by more than
    that. The entry and the writer's journal corpus grant are re-read inside
    it: an entry deleted or moved to Intimate, or a grant withdrawn, after the
    Finish answered is not classified (#4002). A refused barrier
    or a database fault is logged by entry id; the entry stays saved and
    finished either way.
    """
    started: list[asyncio.Task[None]] = []
    try:
        async with asyncio.timeout(FINISH_PASS_DEADLINE_SECONDS):
            await _start_under_barrier(
                factory, vault_client, user_id=user_id, entry_id=entry_id, started=started
            )
            # The barrier is free here: a submit still out finishes on its own bound.
            await asyncio.gather(*started)
    except TimeoutError:
        logger.warning(_FAILED_EVENT, extra={"entry_id": entry_id, "error": "TimeoutError"})
    except (SQLAlchemyError, HTTPException, OSError):
        logger.warning(_FAULT_EVENT, extra={"entry_id": entry_id})
    finally:
        # The deadline or a shutdown ends the submit with the pass, so the key
        # it relays never outlives FINISH_PASS_DEADLINE_SECONDS.
        for submit in started:
            submit.cancel()


async def _start_under_barrier(
    factory: async_sessionmaker[AsyncSession],
    vault_client: _ScopingVaultClient,
    *,
    user_id: int,
    entry_id: int,
    started: list[asyncio.Task[None]],
) -> None:
    """Take the barrier, start the submit if due, and hold the barrier a bounded while.

    The started submit is appended to ``started`` before any wait, so the
    caller can cancel it whatever ends the pass.
    """
    async with factory() as session, hold_account(session, user_id):
        submit = await _classify_if_still_due(
            session, vault_client, user_id=user_id, entry_id=entry_id
        )
        if submit is not None:
            started.append(submit)
            await asyncio.wait({submit}, timeout=FINISH_PASS_BARRIER_SECONDS)


async def _classify_if_still_due(
    session: AsyncSession,
    vault_client: _ScopingVaultClient,
    *,
    user_id: int,
    entry_id: int,
) -> asyncio.Task[None] | None:
    """Under the caller's barrier: re-check the account and the entry, then start the submit.

    Commits after the reads, so no pooled connection is held while the key's
    handshake and the submit dial. Returns the started submit, or ``None`` when
    nothing is due; the caller decides how long the barrier waits on it. The
    task is created inside :func:`relaying`, so it carries exactly the key that
    block relays.
    """
    if not await account_is_live(session, user_id):
        return None
    if not await _sorting_is_on(session, user_id):
        return None
    if not await _still_classifiable(session, user_id=user_id, entry_id=entry_id):
        return None
    await session.commit()
    stored = await _submit_key(session, vault_client, user_id)
    with relaying(stored):
        return asyncio.create_task(_submit(vault_client, entry_id))


async def _sorting_is_on(session: AsyncSession, user_id: int) -> bool:
    """Whether the writer has a standing yes to sorting their journal (#4002).

    The owner's rule (2026-12-22): sorting follows the switch under "What
    reflections draw on". Read under the barrier, as the sort run re-reads it
    per entry (:mod:`services.corpus_sort_run`), so a withdrawal that lands
    after the Finish answered still stops the pass.
    """
    return (await load_consent(session, user_id=user_id, source=CorpusSource.JOURNAL)).granted


async def _still_classifiable(session: AsyncSession, *, user_id: int, entry_id: int) -> bool:
    """Whether the account's entry still exists, undeleted and above Intimate."""
    result = await session.execute(
        select(JournalEntry.classification).where(
            col(JournalEntry.id) == entry_id,
            col(JournalEntry.user_id) == user_id,
            col(JournalEntry.deleted_at).is_(None),
        )
    )
    classification = result.scalars().first()
    return (
        classification is not None
        and tier_ceiling_for(classification) is not VaultTierCeiling.INTIMATE
    )


async def wait_for_finish_classifications() -> None:
    """Wait for every off-request scoped pass this process started (tests, shutdown)."""
    while _PENDING:
        await asyncio.gather(*tuple(_PENDING), return_exceptions=True)


async def close_finish_classifications() -> None:
    """Cancel off-request scoped passes at shutdown; each entry stays finished.

    A pass cancelled before the vault answered leaves the entry unclassified,
    as a vault that timed out always has; a later whole-corpus pass covers it.
    """
    tasks = tuple(_PENDING)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _submit_key(
    session: AsyncSession, vault_client: CreekVaultClient, user_id: int
) -> VaultProviderKey | None:
    """The stored key a keyless Finish relays, retaining a relayed one; ``None`` on a DB fault."""
    try:
        return await classification_submit_key(
            session, vault_client, user_id, VaultPipelineStage.CLASSIFY
        )
    except SQLAlchemyError:
        await session.rollback()
        return None


async def _submit(vault_client: CreekVaultScopedClassifyClient, entry_id: int) -> None:
    """Send the scoped pass under :data:`FINISH_CLASSIFY_SECONDS`, logging any failure by id."""
    try:
        async with asyncio.timeout(FINISH_CLASSIFY_SECONDS):
            await vault_client.classify_journal_entries((entry_id,))
    except CreekCapabilityUnsupportedError:
        logger.info(_UNSCOPED_VAULT_EVENT, extra={"entry_id": entry_id})
        return
    except (CreekVaultError, TimeoutError) as exc:
        logger.warning(_FAILED_EVENT, extra={"entry_id": entry_id, "error": type(exc).__name__})
        return
    logger.info(_SUBMITTED_EVENT, extra={"entry_id": entry_id})
