"""Write a letter without a vault: what it is read beside, and the one dial (#4179).

Such a letter is read beside the Course's map, up to
:data:`~services.higher_self_grounding.GROUNDING_LIMIT` pieces of the writer's
own earlier writing -- the same pieces a reflection gets -- and the last letters
the app wrote them. A page the local distress screen flags is read beside
nothing: on such a page care comes before teaching.

The journal pages among that writing are named beside it, for
:mod:`services.letter_sources` to record with the letter. Writing that came from
somewhere else, such as an upload, is no journal page and is not named.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import cast
from zoneinfo import ZoneInfo

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.letter_prompt import LetterContext, LetterPassage
from domain.resonance import MarginaliaAnchored, generate_essay
from errors import bad_gateway
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia
from services.botmason import (
    LLMCreditExhaustedError,
    LLMProviderError,
    credit_exhausted_error,
)
from services.course_lens import course_map
from services.higher_self_grounding import Grounding, gather_grounding
from services.marginalia import BotmasonResonanceLLM
from services.resonance_care import care_for
from services.users import get_user_timezone


@dataclass(frozen=True, slots=True)
class LetterReading:
    """What one letter is read beside, and the journal pages among it."""

    context: LetterContext
    entry_ids: frozenset[int] = frozenset()


async def read_for_letter(
    session: AsyncSession, note: Marginalia, body: str, *, prior_letters: Sequence[str]
) -> LetterReading:
    """Gather what ``note``'s letter about ``body`` is read beside.

    Reads only the account's own rows, on the connection the caller holds, and
    makes no model call.
    """
    if care_for(body) is not None:
        return LetterReading(LetterContext(careful=True))
    grounding = await gather_grounding(
        session, user_id=note.user_id, exclude_entry_id=note.journal_entry_id
    )
    entry_ids = frozenset(entry_id for entry_id in grounding.entry_ids if entry_id is not None)
    days = await _days_written(session, user_id=note.user_id, entry_ids=entry_ids)
    context = LetterContext(
        passages=_passages(grounding, days),
        prior_letters=tuple(prior_letters),
        course_map=course_map(),
    )
    return LetterReading(context, entry_ids)


def _passages(grounding: Grounding, days: Mapping[int, date]) -> tuple[LetterPassage, ...]:
    """The gathered pieces, each with its day when it is a page of this journal."""
    return tuple(
        LetterPassage(text, None if entry_id is None else days.get(entry_id))
        for text, entry_id in zip(grounding.bodies, grounding.entry_ids, strict=True)
    )


async def _days_written(
    session: AsyncSession, *, user_id: int, entry_ids: frozenset[int]
) -> Mapping[int, date]:
    """The day, where the writer lives, each of their pages ``entry_ids`` was written."""
    if not entry_ids:
        return {}
    zone = ZoneInfo(await get_user_timezone(session, user_id))
    rows = await session.execute(
        select(JournalEntry.id, JournalEntry.timestamp).where(
            JournalEntry.user_id == user_id, col(JournalEntry.id).in_(entry_ids)
        )
    )
    return {cast("int", entry_id): _day_in(zone, written) for entry_id, written in rows}


def _day_in(zone: ZoneInfo, moment: datetime) -> date:
    """The calendar day ``moment`` falls on in ``zone``; SQLite hands it back naive, as UTC."""
    aware = moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)
    return aware.astimezone(zone).date()


async def dial_letter(
    llm: BotmasonResonanceLLM,
    note: Marginalia,
    body: str,
    context: LetterContext,
) -> str | None:
    """Ask the provider for the letter, mapping its failures to HTTP errors.

    Raises before anything is staged, so the caller's ``finally`` refunds the
    charge; ``None`` is the domain's "not a letter" verdict.
    """
    try:
        return await generate_essay(
            llm=llm,
            body=body,
            note=MarginaliaAnchored(
                kind=note.kind,
                anchor_start=note.anchor_start,
                anchor_end=note.anchor_end,
                anchor_text=note.anchor_text,
                note=note.note,
            ),
            context=context,
        )
    except LLMCreditExhaustedError as exc:
        raise credit_exhausted_error(exc) from exc
    except LLMProviderError as exc:
        raise bad_gateway("llm_provider_error") from exc
