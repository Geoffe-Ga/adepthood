"""Take a page's words back out of the reviews a vault already holds (#3060, #3059).

A review quotes earlier pages, and its vault copy is masked only when it is sent
(:func:`services.folded_quote_privacy.egress_body`). So when a quoted page
becomes Intimate, every review already mirrored still holds the words. Three
steps take them back, and the first is durable:

1. :func:`owe_quoting_reviews`, in the transaction that commits the tier,
   records a ``pending_withhold`` obligation for each mirrored review whose
   withheld passages grew, through quotes of quotes and quotes of letters. It
   also bumps the review's ``content_version``, so the ordinary re-send sees a
   stale copy. A process that dies here leaves the whole debt behind.
2. :func:`replace_owed_reviews`, in the same request, sends each of them again
   the way a save does -- masked, and no more bound to corpus consent than the
   save that first sent it. A copy it could not replace keeps the request from
   answering that the page's copies are gone.
3. Whatever is still owed is worked by the withdrawal sweep
   (:func:`services.creek_vault_voice_drafts.resume_voice_draft_retractions`).
   It *withdraws* the copy rather than sending a new one, because a withdrawal
   carries no writing: it needs no standing consent, and it runs while an
   operator has vault sends suspended. The background re-send then puts the
   masked review back for an account that consents to it.

A copy in a vault the account has since left is never dialled elsewhere and
stays owed until that vault is connected again; one made before destinations
were recorded is never called gone (#3095). Both are the rules a page's own copy
follows.

This decides nothing about a review's own tier: only the quoted words are held
back (owner decision R5-2). Content-free: ids, versions and states.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import cast

from sqlalchemy import ColumnElement, and_, or_, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import CreekVaultClient
from domain.privacy_tier import admits_egress, egress_denied_clause, egress_eligible_clause
from models.journal_entry import JournalEntry
from models.journal_withdrawal_obligation import (
    OPEN_STATES,
    JournalWithdrawalObligation,
    JournalWithdrawalState,
)
from services.account_egress_barrier import ensure_account_live, hold_account
from services.corpus_vault_sort import vault_copy_owed
from services.folded_quote_privacy import quoting_entry_ids, restricted_folded_passages
from services.journal_vault_resend import vault_struggled
from services.journal_vault_write import (
    JOURNAL_FOREGROUND_REPLICATION_SECONDS,
    record_vault_outcome,
)
from services.journal_withdrawal_obligation import (
    deletion_in_progress_clause,
    open_obligation,
    record_obligation,
)
from services.voice_draft_privacy import journal_vault_mutations

_WITHHOLD = JournalWithdrawalState.PENDING_WITHHOLD


@dataclass(frozen=True)
class QuotingReviews:
    """The entries a page's words were folded into, and what each withheld before its change."""

    entry_ids: frozenset[int]
    withheld: Mapping[int, tuple[str, ...]]

    def grew(self, now: Mapping[int, tuple[str, ...]]) -> set[int]:
        """The entries that must withhold something they did not before."""
        return {
            entry_id
            for entry_id in self.entry_ids
            if set(now.get(entry_id, ())) - set(self.withheld.get(entry_id, ()))
        }

    def changed(self, now: Mapping[int, tuple[str, ...]]) -> set[int]:
        """The entries whose vault copy would read differently if it were sent now."""
        return {
            entry_id
            for entry_id in self.entry_ids
            if now.get(entry_id, ()) != self.withheld.get(entry_id, ())
        }


async def quoting_reviews(
    session: AsyncSession, entry: JournalEntry, new_tier: str | None
) -> QuotingReviews | None:
    """What the entries quoting ``entry`` withhold today, read before its tier becomes ``new_tier``.

    ``None`` when the change moves nothing in or out of reach -- no tier was
    sent, or both tiers egress, or neither does -- and then costs no query.
    """
    if new_tier is None or admits_egress(new_tier) == admits_egress(entry.classification):
        return None
    ids = await quoting_entry_ids(session, user_id=entry.user_id, entry_id=cast("int", entry.id))
    withheld = await restricted_folded_passages(session, user_id=entry.user_id, entry_ids=ids)
    return QuotingReviews(entry_ids=ids, withheld=withheld)


async def owe_quoting_reviews(
    session: AsyncSession, entry: JournalEntry, before: QuotingReviews | None
) -> None:
    """Record what ``entry``'s new tier makes each quoting review's copy owe. Does not commit.

    ``before`` is :func:`quoting_reviews`, read before the tier changed; the
    caller commits this with the tier. A review that must now withhold more owes
    its vault copy. One that may carry more -- the page was made Personal again
    -- is only stale, for the ordinary re-send to refresh.
    """
    if before is None or not before.entry_ids:
        return
    # The tier has to be in the database for the resolver to read it.
    await session.flush()
    now = await restricted_folded_passages(
        session, user_id=entry.user_id, entry_ids=before.entry_ids
    )
    await _mark_copies_stale(session, before.changed(now))
    for review_id, destination in await _mirrored(session, before.grew(now)):
        await record_obligation(
            session,
            user_id=entry.user_id,
            entry_id=review_id,
            state=_WITHHOLD,
            destination=destination,
        )


async def _mark_copies_stale(session: AsyncSession, entry_ids: Collection[int]) -> None:
    """Bump each entry's content version; ``updated_at`` keeps its value, since nobody edited it."""
    if not entry_ids:
        return
    await session.execute(
        update(JournalEntry)
        .where(col(JournalEntry.id).in_(sorted(entry_ids)))
        .values(
            content_version=col(JournalEntry.content_version) + 1,
            updated_at=col(JournalEntry.updated_at),
        )
        .execution_options(synchronize_session=False)
    )


def _offered_to_a_vault() -> ColumnElement[bool]:
    """SQL: some vault was offered the entry and has not confirmed its copy gone."""
    return or_(
        col(JournalEntry.vault_ref).is_not(None),
        col(JournalEntry.vault_destination).is_not(None),
    )


async def _mirrored(
    session: AsyncSession, entry_ids: Collection[int]
) -> list[tuple[int, str | None]]:
    """Those of ``entry_ids`` a vault was offered and nothing else already withdraws.

    A deleted or Intimate review, and one whose deletion is under way, owes its
    whole copy by its own marker, which is more than this would ask.
    """
    if not entry_ids:
        return []
    result = await session.execute(
        select(col(JournalEntry.id), col(JournalEntry.vault_destination))
        .where(
            col(JournalEntry.id).in_(sorted(entry_ids)),
            col(JournalEntry.deleted_at).is_(None),
            egress_eligible_clause(col(JournalEntry.classification)),
            ~deletion_in_progress_clause(col(JournalEntry.id)),
            _offered_to_a_vault(),
        )
        .order_by(col(JournalEntry.id))
    )
    return [(cast("int", entry_id), destination) for entry_id, destination in result.all()]


async def replace_owed_reviews(
    session: AsyncSession, entry: JournalEntry, client: CreekVaultClient
) -> JournalEntry | None:
    """Send every review that owes ``entry``'s words again, masked; one still holding them, if any.

    Called once ``entry``'s own change is committed and its locks are released:
    each review is sent under the account barrier and its own lock, as any save
    of it is, and what is owed is already durable. ``None`` means no copy is
    left owed.
    """
    quoting = await quoting_entry_ids(
        session, user_id=entry.user_id, entry_id=cast("int", entry.id)
    )
    if not quoting:
        await session.commit()
        return None
    owing = await _owing_reviews(session, entry.user_id, quoting)
    still_owed = await _replace_each(session, entry.user_id, owing, client)
    return still_owed or await _leaving_but_not_gone(session, quoting)


async def review_still_owing(session: AsyncSession, entry: JournalEntry) -> JournalEntry | None:
    """One review whose vault copy still holds ``entry``'s words, if any. Reads only."""
    quoting = await quoting_entry_ids(
        session, user_id=entry.user_id, entry_id=cast("int", entry.id)
    )
    if not quoting:
        return None
    owing = await _owing_reviews(session, entry.user_id, quoting)
    if owing:
        return await session.get(JournalEntry, owing[0])
    return await _leaving_but_not_gone(session, quoting)


async def _replace_each(
    session: AsyncSession, user_id: int, review_ids: Collection[int], client: CreekVaultClient
) -> JournalEntry | None:
    """Replace each review's copy in turn; the first still owing, if any.

    A vault that cannot take writing just now is asked once, not once per
    review: the rest stay owed for the sweep.
    """
    still_owed: JournalEntry | None = None
    for review_id in review_ids:
        review, struggled = await _replace_one(session, user_id, review_id, client)
        still_owed = still_owed or review
        if struggled:
            break
    return still_owed


async def _owing_reviews(
    session: AsyncSession, user_id: int, quoting: Collection[int]
) -> list[int]:
    """Those of ``quoting`` that owe their copy, lowest id first. Commits its read."""
    result = await session.execute(
        select(col(JournalWithdrawalObligation.journal_entry_id))
        .where(
            col(JournalWithdrawalObligation.user_id) == user_id,
            col(JournalWithdrawalObligation.journal_entry_id).in_(sorted(quoting)),
            col(JournalWithdrawalObligation.state) == _WITHHOLD.value,
        )
        .order_by(col(JournalWithdrawalObligation.journal_entry_id))
    )
    owing = list(result.scalars().all())
    await session.commit()
    return owing


async def _leaving_but_not_gone(
    session: AsyncSession, quoting: Collection[int]
) -> JournalEntry | None:
    """A quoting entry whose own withdrawal is unfinished, if its copy predates the change.

    Erased here with its copy unconfirmed, being deleted, or Intimate itself, it
    owes its whole copy and is never sent again, so nothing here can hurry it --
    but until its vault confirms, the words are still there. Commits its read.
    """
    owes_its_copy = (
        select(JournalWithdrawalObligation.id)
        .where(
            col(JournalWithdrawalObligation.journal_entry_id) == col(JournalEntry.id),
            col(JournalWithdrawalObligation.state).in_(OPEN_STATES),
        )
        .exists()
    )
    result = await session.execute(
        select(JournalEntry)
        .where(
            col(JournalEntry.id).in_(sorted(quoting)),
            _offered_to_a_vault(),
            vault_copy_owed(),
            or_(
                owes_its_copy,
                and_(
                    col(JournalEntry.deleted_at).is_(None),
                    egress_denied_clause(col(JournalEntry.classification)),
                ),
            ),
        )
        .order_by(col(JournalEntry.id))
        .limit(1)
    )
    leaving = result.scalars().first()
    await session.commit()
    return leaving


async def _replace_one(
    session: AsyncSession, user_id: int, review_id: int, client: CreekVaultClient
) -> tuple[JournalEntry | None, bool]:
    """Send one review as a save does: the review if it still owes, and whether the vault struggled.

    A review that became Intimate, or was deleted, since it came to owe is left
    to its own withdrawal, which takes the whole copy.
    """
    async with (
        hold_account(session, user_id),
        journal_vault_mutations.hold(session, review_id),
    ):
        await ensure_account_live(session, user_id)
        review = await _sendable_review(session, user_id, review_id)
        if review is None:
            await session.commit()
            return None, False
        outcome = await record_vault_outcome(
            session, review, client, foreground_budget=JOURNAL_FOREGROUND_REPLICATION_SECONDS
        )
        owed = await open_obligation(session, user_id=user_id, entry_id=review_id)
        await session.commit()
    return (None if owed is None else review), vault_struggled(outcome)


async def _sendable_review(
    session: AsyncSession, user_id: int, review_id: int
) -> JournalEntry | None:
    """The account's live, sendable review as it stands now, re-read under its lock."""
    result = await session.execute(
        select(JournalEntry)
        .where(
            col(JournalEntry.id) == review_id,
            col(JournalEntry.user_id) == user_id,
            col(JournalEntry.deleted_at).is_(None),
            egress_eligible_clause(col(JournalEntry.classification)),
        )
        .execution_options(populate_existing=True)
    )
    return result.scalars().first()
