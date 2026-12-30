"""What a page's check-off cards are read from: the cards kept, and what may still be offered.

The writer chooses which rings are on. A ring they turned off is left out before
anything is read, so its names reach no model and no vault, and its unanswered
cards wait (#3073).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from sqlalchemy import or_
from sqlmodel import col, select

from domain.depth_preferences import DepthRing, load_enabled_rings
from models.completion_suggestion import (
    CompletionSuggestion,
    CompletionTargetType,
    SuggestionStatus,
)
from services.completion_candidates import gather_candidates

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy.ext.asyncio import AsyncSession

    from domain.detection import DetectionCandidate

#: The ring each kind of check-off card belongs to.
_RING_OF_TARGET: Final = {
    CompletionTargetType.HABIT: DepthRing.HABITS,
    CompletionTargetType.PRACTICE: DepthRing.PRACTICES,
}


async def _offered_targets(session: AsyncSession, user_id: int) -> set[CompletionTargetType]:
    """The kinds of check-off this writer is offered: those whose ring is on."""
    rings = await load_enabled_rings(session, user_id)
    return {target for target, ring in _RING_OF_TARGET.items() if ring in rings}


async def listed_suggestions(
    session: AsyncSession, entry_id: int, user_id: int, status: SuggestionStatus | None
) -> Sequence[CompletionSuggestion]:
    """The entry's cards by anchor, all or in one ``status``.

    An unanswered card about a ring since turned off is held back, and is there
    again if it is turned on. One already answered is the writer's own record.
    """
    query = (
        select(CompletionSuggestion)
        .where(
            CompletionSuggestion.journal_entry_id == entry_id,
            CompletionSuggestion.user_id == user_id,  # defense-in-depth
        )
        .order_by(col(CompletionSuggestion.anchor_start))
    )
    quiet = _RING_OF_TARGET.keys() - await _offered_targets(session, user_id)
    if quiet:
        query = query.where(
            or_(
                col(CompletionSuggestion.status) != SuggestionStatus.PENDING,
                col(CompletionSuggestion.target_type).not_in(quiet),
            )
        )
    if status is not None:
        query = query.where(CompletionSuggestion.status == status)
    return (await session.execute(query)).scalars().all()


async def offered_already(
    session: AsyncSession, entry_id: int, user_id: int
) -> set[tuple[str, int]]:
    """Targets this entry has already offered, including decided suggestions."""
    result = await session.execute(
        select(CompletionSuggestion).where(
            CompletionSuggestion.journal_entry_id == entry_id,
            CompletionSuggestion.user_id == user_id,
        )
    )
    targets: set[tuple[str, int]] = set()
    for row in result.scalars().all():
        target_id = (
            row.goal_id if row.target_type == CompletionTargetType.HABIT else row.user_practice_id
        )
        if target_id is not None:
            targets.add((row.target_type, target_id))
    return targets


async def unoffered_candidates(
    session: AsyncSession, *, entry_id: int, user_id: int
) -> list[DetectionCandidate]:
    """Return only tracked targets this entry has never offered before.

    With both rings off nothing is left to ask, and neither route dials.
    """
    offered = await _offered_targets(session, user_id)
    candidates = await gather_candidates(
        session,
        user_id,
        include_habits=CompletionTargetType.HABIT in offered,
        include_practices=CompletionTargetType.PRACTICE in offered,
    )
    existing = await offered_already(session, entry_id, user_id)
    return [
        candidate
        for candidate in candidates
        if (candidate.target_type, candidate.target_id) not in existing
    ]
