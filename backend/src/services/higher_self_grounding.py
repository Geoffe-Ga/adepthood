"""Choose the writing one reflection is grounded in.

The Higher Self speaks about an entry by reading other things the same person
wrote. This module decides *which* other things, and it is the only place that
decision is made.

**Two sources, never both.** A non-empty corpus answers, through
:func:`services.corpus_store.retrieve_fragments`; an empty one falls back to the
account's most recent other entries, which is what shipped before the corpus
existed. They are alternatives rather than layers: appending one to the other
would double what leaves the deployment for a third-party provider while every
count-based guard stayed green, since each source alone would still be inside
its own limit.

**The count is published.** :data:`GROUNDING_LIMIT` is the number
``docs/legal/privacy-policy.md`` states in words to somebody deciding whether to
write something down, and ``backend/tests/test_legal_documents.py`` pins the
document to this constant. Raising it widens what is shared with the provider,
so raising it fails the build in the file where the promise is written. It
bounds both sources; neither may hand back more.

**An empty corpus is a legitimate state.** Every account begins with one, and
an account that has not consented to ontologizing what it writes stays there
(:mod:`services.corpus_consent`). So does an account whose only fragment is the
one being excluded on this request. Answering an empty corpus with silence
would ship a Higher Self that has nothing to say to a new user, so the recency
window is a documented fallback rather than dead code.

**Position, not recency.** The retrieval is biased toward where the reader
currently stands on the ten-fold ontology, resolved from their course stage by
colour. That bias is the whole difference between this and the window it
replaces: NORTH-STAR §2 asks for a corpus "calibrated to where you are right
now", and the newest three things somebody wrote is not calibration. No stage,
or a stage whose colour names no position, is not an error — it is a retrieval
with no bias to apply, which the store documents as a supported mode.

**Nothing is grounded in itself.** ``exclude_entry_id`` keeps the entry under
reflection out of its own context, and it now reaches both sources: the corpus
side through ``CorpusFragment.source_entry_id``, the fallback through the
journal id it always used. Before the corpus had a writer this mattered only in
theory, because nothing put a journal entry into the corpus. It stopped being
theoretical on the same commit that added the writer — the entry would be
classified, stored, retrieved by its own reflection, and the model asked to
draw a ``connection`` note between a passage and itself.

**INTIMATE is not re-decided here.** The corpus cannot hold an intimate
fragment and cannot return one — three independent barriers in
:mod:`services.corpus_store` see to that — so this module calls through that
door rather than adding a fourth reading of the rule. The fallback carries the
one exclusion that is genuinely its own, because it reads the journal table
directly: an intimate entry is never gathered as context for a newer one
(issue #895).

**Cost.** At most :data:`GROUNDING_STATEMENT_BUDGET` statements and no network
call, on a request that is about to spend seconds inside an LLM. Nothing here
scales with the size of the corpus: the stage lookup is two indexed reads and
the retrieval is one bounded query.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.folded_passages import withhold_passages
from domain.frequencies import Frequency
from domain.privacy_tier import egress_eligible_clause
from domain.stage_authority import open_through
from domain.stage_progress import get_user_progress
from models.corpus_fragment import CorpusFragment
from models.journal_entry import JournalEntry
from security import sanitize_user_text
from services.corpus_store import (
    RetrievalQuery,
    RetrievedFragment,
    resolve_stage_frequency,
    retrieve_fragments,
)
from services.folded_quote_privacy import egress_bodies, restricted_folded_passages
from services.journal_withdrawal_obligation import deletion_in_progress_clause
from services.privacy_lineage import LineageOperation, observe_lineage

# How many pieces of the reader's own writing may accompany their entry to the
# language-model provider. Published in ``docs/legal/privacy-policy.md`` and
# pinned to it by ``backend/tests/test_legal_documents.py``: this is the number
# a person uses to decide whether to write something down, so it is a promise
# before it is a parameter. It bounds both grounding sources.
GROUNDING_LIMIT = 3

# The most SQL statements one grounding may issue: the stage lookup, the colour
# lookup, the corpus retrieval, and — only when the corpus came back empty —
# the fallback window; plus one more for the folded-quote lineage shadow count
# (#3059), a single grouped read whatever the window's size. The corpus path,
# which skips the window, spends that slot on reading the fragments' source
# entry ids and then makes the same one count. One more reads the passages those
# entries hold from folds of Intimate sources, so they can be masked (#3059,
# owner decision R5-2); it walks further only along a chain of folds of
# Personal quotes, one statement per level, bounded by
# ``services.folded_quote_privacy.MAX_FOLD_LEVELS`` and never by the corpus.
# Asserted as a count rather than a duration because a wall-clock budget fails
# under unrelated load, while a query that starts running per fragment shows up
# in a count immediately.
GROUNDING_STATEMENT_BUDGET = 6


class GroundingSource(StrEnum):
    """Which of the two sources answered.

    Recorded alongside the reflection so an operator can tell a corpus-grounded
    pass from a fallback one without reading a word of either.
    """

    CORPUS = "corpus"
    RECENT_ENTRIES = "recent_entries"


@dataclass(frozen=True)
class Grounding:
    """The writing one reflection was grounded in, and where it came from.

    ``fragment_ids`` is empty on the fallback path — the recency window returns
    journal entries, which are not fragments — so it is an attribution of the
    corpus path specifically rather than a general identifier list.

    ``entry_ids`` names, body for body, the journal page each one came from, so
    a letter that recalls a page can go when the page does (#4179). ``None`` for
    a fragment that came from somewhere else, such as an upload.
    """

    bodies: tuple[str, ...]
    source: GroundingSource
    fragment_ids: tuple[int, ...]
    entry_ids: tuple[int | None, ...] = ()


async def _current_frequency(session: AsyncSession, user_id: int) -> Frequency | None:
    """The position on the ontology the reader currently stands at, if any.

    Resolved through :func:`domain.stage_authority.open_through` rather than
    off ``current_stage``: what the reflection speaks in is part of what the
    program *offers*, which ``NORTH-STAR.md`` line 34 paces by the calendar, so
    a reader whose record lags is still met at the position the schedule has
    carried them to.

    ``None`` for an account with no progress row and for a stage whose colour
    names no frequency. Both are ordinary states rather than failures, and the
    store reads an absent bias as a retrieval that ranks on meaning and recency
    alone.
    """
    progress = await get_user_progress(session, user_id)
    if progress is None:
        return None
    return await resolve_stage_frequency(session, open_through(progress))


async def _recent_entries(
    session: AsyncSession, user_id: int, exclude_id: int
) -> list[tuple[int, str]]:
    """The caller's most recent other entries, as ``(id, body)``, for connection context.

    Intimate entries (issue #895) -- and any tier outside the egress allowlist
    (#3059) -- are excluded: these bodies are embedded in the
    resonance prompt and sent to the cloud LLM, so an intimate entry must never
    reach the cloud even as *prior context* for a newer non-intimate entry's
    pass. The classification is read off the persisted row (never client-supplied
    at resonance time), mirroring the per-entry privacy floor in ``run_resonance``.
    Legacy rows are run through today's exact text boundary again: sanitized-empty
    bodies disappear, while non-empty bodies become the same canonical prose a
    current write would have persisted. Each id stays paired with the body it
    produced, so the ids describe exactly what is sent.
    """
    result = await session.execute(
        select(col(JournalEntry.id), col(JournalEntry.message))
        .where(
            JournalEntry.user_id == user_id,
            JournalEntry.id != exclude_id,
            col(JournalEntry.deleted_at).is_(None),
            # A page whose deletion is in progress is going, not context (#3098).
            ~deletion_in_progress_clause(col(JournalEntry.id)),
            egress_eligible_clause(col(JournalEntry.classification)),
        )
        .order_by(col(JournalEntry.id).desc())
        .limit(GROUNDING_LIMIT)
    )
    return [
        (entry_id, sanitized)
        for entry_id, body in result.all()
        if (sanitized := sanitize_user_text(body))
    ]


async def _fragment_source_entries(
    session: AsyncSession, fragment_ids: list[int]
) -> dict[int, int]:
    """The journal entry each chosen corpus fragment was derived from, keyed by fragment id.

    A fragment from an upload or an import has no entry and is absent.
    """
    result = await session.execute(
        select(col(CorpusFragment.id), col(CorpusFragment.source_entry_id)).where(
            col(CorpusFragment.id).in_(fragment_ids),
            col(CorpusFragment.source_entry_id).is_not(None),
        )
    )
    return {
        int(fragment_id): int(entry_id)
        for fragment_id, entry_id in result.all()
        if fragment_id is not None and entry_id is not None
    }


async def gather_grounding(
    session: AsyncSession, *, user_id: int, exclude_entry_id: int
) -> Grounding:
    """Gather what ``user_id``'s next reflection may read, best material first.

    The corpus answers when it holds anything at all; otherwise the recency
    window does. See the module docstring for why those are alternatives rather
    than layers, and for the published bound both of them obey.

    ``exclude_entry_id`` keeps the entry under reflection out of its own
    context, on both sources: the corpus recognises the entry through the
    fragment's ``source_entry_id`` and the window through the journal id. An
    account whose only fragment is the excluded one has an empty corpus for
    this request and is answered by the window, which is the same legitimate
    state a brand-new account is in.
    """
    bias = await _current_frequency(session, user_id)
    fragments = await retrieve_fragments(
        session,
        user_id=user_id,
        query=RetrievalQuery(
            frequency_bias=bias, exclude_entry_id=exclude_entry_id, limit=GROUNDING_LIMIT
        ),
    )
    if fragments:
        return await _corpus_grounding(
            session, fragments, user_id=user_id, subject_entry_id=exclude_entry_id
        )
    return await _window_grounding(session, user_id=user_id, subject_entry_id=exclude_entry_id)


async def _corpus_grounding(
    session: AsyncSession,
    fragments: list[RetrievedFragment],
    *,
    user_id: int,
    subject_entry_id: int,
) -> Grounding:
    """The corpus answer, after shadow-counting the entries its fragments came from."""
    fragment_ids = [fragment.fragment_id for fragment in fragments]
    sources = await _fragment_source_entries(session, fragment_ids)
    await _observe_prior_lineage(
        session,
        user_id=user_id,
        subject_entry_id=subject_entry_id,
        entry_ids=list(sources.values()),
    )
    passages = await restricted_folded_passages(
        session, user_id=user_id, entry_ids=set(sources.values())
    )
    return Grounding(
        bodies=tuple(
            withhold_passages(
                fragment.content, passages.get(sources.get(fragment.fragment_id, -1), ())
            )
            for fragment in fragments
        ),
        source=GroundingSource.CORPUS,
        fragment_ids=tuple(fragment_ids),
        entry_ids=tuple(sources.get(fragment_id) for fragment_id in fragment_ids),
    )


async def _window_grounding(
    session: AsyncSession, *, user_id: int, subject_entry_id: int
) -> Grounding:
    """The recency-window answer, after shadow-counting the entries it carries."""
    window = await _recent_entries(session, user_id, subject_entry_id)
    await _observe_prior_lineage(
        session,
        user_id=user_id,
        subject_entry_id=subject_entry_id,
        entry_ids=[entry_id for entry_id, _ in window],
    )
    bodies = await egress_bodies(session, user_id=user_id, bodies=dict(window))
    return Grounding(
        bodies=tuple(bodies[entry_id] for entry_id, _ in window),
        source=GroundingSource.RECENT_ENTRIES,
        fragment_ids=(),
        entry_ids=tuple(entry_id for entry_id, _ in window),
    )


async def _observe_prior_lineage(
    session: AsyncSession, *, user_id: int, subject_entry_id: int, entry_ids: list[int]
) -> None:
    """Shadow-count restricted folded quotes in the context about to be sent (#3059).

    Observation only: the context is unchanged. ``gather_grounding`` is reached
    only for a subject the caller already admitted to egress, so no subject
    check is repeated here.
    """
    await observe_lineage(
        session,
        LineageOperation.PRIOR_CONTEXT,
        user_id=user_id,
        subject_entry_id=subject_entry_id,
        entry_ids=entry_ids,
    )
