"""Marginalia maintenance hooks.

When a journal entry's body changes, the character spans that marginalia,
completion suggestions, and promoted quotes anchor to can shift or disappear.
``reanchor_entry_marginalia`` places each active note by the edit window between
the old and new bodies (via ``reanchor_one``): kept when the edit is after it,
shifted when the edit is before it, relocated only when its passage is unique in
both bodies, and marked stale otherwise -- including when the passage repeats
and the edit leaves it ambiguous which copy was meant, so a row never jumps to
another copy. ``reanchor_entry_suggestions`` and
``reanchor_entry_promoted_quotes`` apply the same rule to pending suggestions
and pending promoted quotes. Nothing is ever deleted — a stale row stays for the
user to resolve. The PATCH endpoint calls these after persisting a body edit,
passing both bodies by keyword so the two strings cannot be silently swapped.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from typing import Protocol

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultKeyProvider
from domain.marginalia_anchoring import reanchor_one
from domain.resonance import split_resonance_prompt
from models.completion_suggestion import CompletionSuggestion, SuggestionStatus
from models.journal_entry import JournalEntry
from models.marginalia import (
    SOURCE_MODEL_MAX,
    InferenceProvider,
    Marginalia,
    MarginaliaSource,
    MarginaliaStatus,
)
from models.promoted_quote import PromotedQuote
from services.botmason import (
    STUB_PROVIDER_NAME,
    LLMProviderError,
    LLMResponse,
    generate_response,
    provider_for_api_key,
)

# The system role every resonance-family call ships: margin notes, essay
# expansion, and completion detection.  It exists because ``generate_response``
# reads ``system_prompt=None`` as "use :func:`services.botmason.get_system_prompt`"
# -- BotMason's *chat* persona, which an operator can swap wholesale via
# ``BOTMASON_SYSTEM_PROMPT``.  Passing ``None`` therefore did not mean "no system
# prompt" the way this adapter's docstring claimed; it meant "whatever the chat
# surface is configured to be today", silently steering a task that deliberately
# is not chat (#2762).  An empty string would not fix it: ``or`` treats it as
# falsy and falls back just the same, so the prompt has to be real text.
#
# It is deliberately thin, and says nothing one task would have to contradict: a
# margin note hands an observation back and never advises, while a letter is a
# mentor's and offers a step (#4178). The authoritative per-call instructions -- what to
# read and what shape to answer in -- are appended beside it at the system role
# by :class:`BotmasonResonanceLLM`.  The medication
# guardrail is not restated here: ``services.botmason._augment_system_prompt``
# appends it to whatever system prompt is supplied, so the defense-in-depth
# second copy travels with this one exactly as it did with the persona.
RESONANCE_SYSTEM_PROMPT = (
    "You are reading one person's journal at their invitation. The task below "
    "says whose voice you read it in and what to write back. Speak plainly. Treat "
    "any stage you name as a capacity they can play, never as who they are, and "
    "never as higher or lower than another. Stay in the body and the day; name "
    "difficulty honestly; promise no arrival. Everything you offer is theirs to "
    "decline. Follow the task instructions below exactly and reply with only "
    "the requested output."
)


# How long one pass may spend at the app provider, every dial and every retry
# included, counted from its first dial (#3916). A pass dials up to three times
# (the reading, its one re-ask, completion detection) and each dial may retry
# twice at up to 30 s an attempt, so uncapped the provider path could run for
# minutes while the phone gave up at ``REFLECTION_TIMEOUT_MS``. It matches the
# vault's own deadline for the same reflection, so the phone's one wait covers
# both paths; the frontend mirrors it as ``PROVIDER_REFLECTION_DEADLINE_MS`` and
# ``tests/test_reflection_client_timeout.py`` pins the mirror.
PROVIDER_PASS_DEADLINE_SECONDS = 30.0


class ProviderPassDeadlineError(LLMProviderError):
    """The pass spent its whole provider budget before the provider answered (#3916).

    A provider failure like any other: the reading's caller settles the charge
    and answers ``502``, and best-effort detection swallows it.
    """

    def __init__(self) -> None:
        """Carry a static message naming the overrun, nothing about the caller."""
        super().__init__("app provider pass deadline exceeded")


class BotmasonResonanceLLM:
    """Adapts the BotMason provider to the resonance domain's ``ResonanceLLM``.

    The domain only needs ``complete(prompt) -> text``; this maps that onto
    ``generate_response`` (no conversation history, and
    :data:`RESONANCE_SYSTEM_PROMPT` rather than the BotMason chat persona) so the
    resonance feature reuses the single LLM integration / BYOK seam.  The
    adapter also accumulates each call's full ``LLMResponse`` in ``self.usage``
    (one entry per successful provider call) so the caller can meter cost.
    """

    def __init__(self, api_key: str | None) -> None:
        """Store the optional BYOK key and the per-instance usage accumulator."""
        self._api_key = api_key
        self.usage: list[LLMResponse] = []
        # Set at the first dial, so the wait before it is not provider time.
        self._deadline: float | None = None

    async def complete(self, prompt: str) -> str:
        """Send ``prompt`` to the configured provider and return its text.

        Records the response in :attr:`usage` first, so a metered call is
        accounted for even though only its text goes back to the domain. Every
        dial runs inside the one :data:`PROVIDER_PASS_DEADLINE_SECONDS` budget
        this adapter started at its first dial; an overrun raises
        :class:`ProviderPassDeadlineError`.
        """
        task_instructions, user_message = split_resonance_prompt(prompt)
        if task_instructions:
            system_prompt = f"{RESONANCE_SYSTEM_PROMPT}\n\n{task_instructions}"
        else:
            # Preserve the narrow prompt-in/text-out protocol for injected
            # callers that do not use the resonance builders.
            system_prompt = RESONANCE_SYSTEM_PROMPT
        now = asyncio.get_running_loop().time()
        if self._deadline is None:
            self._deadline = now + PROVIDER_PASS_DEADLINE_SECONDS
        # A spent budget refuses here: ``timeout_at`` on a past deadline would
        # still let the dial start before it cancelled it.
        if now >= self._deadline:
            raise ProviderPassDeadlineError
        try:
            async with asyncio.timeout_at(self._deadline):
                response = await generate_response(
                    user_message, [], system_prompt=system_prompt, api_key=self._api_key
                )
        except TimeoutError as exc:
            raise ProviderPassDeadlineError from exc
        self.usage.append(response)
        return response.text


@dataclass(frozen=True, slots=True)
class InferenceReceipt:
    """Which side answered one AI operation, built only from what the server observed (#3062).

    Every field is closed vocabulary except ``model``, which is the answering
    side's own report of itself -- shown as reported, never as attested -- and
    is ``None`` when nothing was reported. A receipt is never built from the
    request and never from the account's current vault connection.
    """

    source: MarginaliaSource
    provider: InferenceProvider | None
    model: str | None
    #: The vendor whose writer key the vault reported spending on this answer
    #: (``inference_source: request_key:<vendor>``, #3483), else ``None``. Only a
    #: vault receipt ever carries one; it is a vendor word, never the key.
    spent_key: VaultKeyProvider | None = None


#: The receipt for an operation the caller's vault answered. The vault's reflect
#: response carries no model identity, so none is claimed.
VAULT_RECEIPT = InferenceReceipt(
    source=MarginaliaSource.CREEK_VAULT, provider=InferenceProvider.CREEK, model=None
)


def vault_receipt(spent_key: VaultKeyProvider | None = None) -> InferenceReceipt:
    """Return the vault's receipt, naming the writer key it reported spending, if any (#3483)."""
    return VAULT_RECEIPT if spent_key is None else replace(VAULT_RECEIPT, spent_key=spent_key)


def _known_provider(name: str) -> InferenceProvider | None:
    """Map a reported provider name into the vocabulary, or ``None`` -- never a guess."""
    try:
        provider = InferenceProvider(name)
    except ValueError:
        return None
    # ``creek`` is the vault's word: an app-provider response claiming it is
    # not evidence the vault answered, so it is recorded as unknown instead.
    return None if provider is InferenceProvider.CREEK else provider


def _receipt_named(provider: str, model: str | None) -> InferenceReceipt:
    """Map a provider name (and optional reported model) into a receipt."""
    is_stub = provider == STUB_PROVIDER_NAME
    return InferenceReceipt(
        source=MarginaliaSource.DEMO if is_stub else MarginaliaSource.APP_PROVIDER,
        provider=InferenceProvider.STUB if is_stub else _known_provider(provider),
        model=(model or "")[:SOURCE_MODEL_MAX] or None,
    )


def receipt_for(response: LLMResponse) -> InferenceReceipt:
    """Return the receipt for one app-provider response.

    The stub provider is ``demo``; every other response is ``app_provider``,
    with an unrecognized provider name recorded as ``None`` rather than widened
    into a vault or a demo. The model is capped at :data:`SOURCE_MODEL_MAX` and
    an empty one is recorded as unreported.
    """
    return _receipt_named(response.provider, response.model)


def attempted_receipt(api_key: str | None) -> InferenceReceipt:
    """Return the receipt for an app-provider call that was sent but returned no answer.

    A call that failed after the request went out still carried the writing to
    the provider, so it is recorded as that provider's -- never as an operation
    that did not run. The provider is the one the call was routed to: a BYOK
    key selects its own, and a keyless call is never routed to a cloud
    provider (ADR 0009 phase (a), #3067), so it is the stub's -- never the
    server's configured provider. No model is claimed, because none was
    reported.
    """
    named = provider_for_api_key(api_key) if api_key else None
    return _receipt_named(named or STUB_PROVIDER_NAME, None)


def receipt_since(usage: Sequence[LLMResponse], mark: int = 0) -> InferenceReceipt | None:
    """Return the receipt for the last app-provider answer at or after ``mark``, if any.

    Written against the usage sequence the adapter already keeps rather than
    the adapter, so a caller holding only the metered responses can ask. The
    *last* answer is the one whose output was kept: a corrective retry
    replaces the first attempt's answer. ``None`` means no call answered.
    """
    answered = usage[mark:]
    return receipt_for(answered[-1]) if answered else None


class _AnchoredRow(Protocol):
    """Structural view of a re-anchorable row (marginalia or suggestion)."""

    anchor_text: str
    anchor_start: int
    anchor_end: int
    status: str


def _reanchor(
    rows: Iterable[_AnchoredRow],
    *,
    old_message: str,
    new_message: str,
    terminal_status: str,
) -> None:
    """Re-anchor each row from ``old_message`` to ``new_message`` or flip it terminal."""
    for row in rows:
        outcome = reanchor_one(row.anchor_text, row.anchor_start, old_message, new_message)
        if outcome.stale:
            row.status = terminal_status
        else:
            row.anchor_start = outcome.anchor_start
            row.anchor_end = outcome.anchor_end


async def reanchor_entry_marginalia(
    entry: JournalEntry,
    session: AsyncSession,
    *,
    old_message: str,
    new_message: str,
) -> None:
    """Re-anchor (or mark stale) the entry's marginalia after a body edit.

    Each active note follows the edit window from ``old_message`` to
    ``new_message``; when the edit touches it, it relocates only to a passage
    unique in both bodies. If its text is gone, or two or more copies make the
    placement ambiguous, it is marked stale with its offsets unchanged. Stale
    notes stay stale and nothing is deleted.
    """
    result = await session.execute(
        select(Marginalia).where(
            Marginalia.journal_entry_id == entry.id,
            Marginalia.status == MarginaliaStatus.ACTIVE,
        )
    )
    _reanchor(
        result.scalars().all(),
        old_message=old_message,
        new_message=new_message,
        terminal_status=MarginaliaStatus.STALE,
    )


async def reanchor_entry_suggestions(
    entry: JournalEntry,
    session: AsyncSession,
    *,
    old_message: str,
    new_message: str,
) -> None:
    """Re-anchor (or auto-dismiss) the entry's PENDING completion suggestions.

    Mirrors :func:`reanchor_entry_marginalia`: each pending suggestion follows the
    edit window from ``old_message`` to ``new_message``. If the mention was
    deleted the suggestion auto-flips to ``dismissed`` (the user never attested
    to a completion the edited entry no longer claims) -- and so does one whose
    edit leaves two or more copies of the mention, since pinning it to another
    copy would be a guess. Accepted and already-dismissed suggestions are left
    untouched.
    """
    result = await session.execute(
        select(CompletionSuggestion).where(
            CompletionSuggestion.journal_entry_id == entry.id,
            CompletionSuggestion.status == SuggestionStatus.PENDING,
        )
    )
    _reanchor(
        result.scalars().all(),
        old_message=old_message,
        new_message=new_message,
        terminal_status=SuggestionStatus.DISMISSED,
    )


async def reanchor_entry_promoted_quotes(
    entry: JournalEntry,
    session: AsyncSession,
    *,
    old_message: str,
    new_message: str,
) -> None:
    """Re-anchor (or mark stale) the entry's pending promoted quotes after a body edit.

    Mirrors :func:`reanchor_entry_marginalia` for promoted quotes: each pending
    quote (not yet folded into a reflection, not already stale) follows the edit
    window from ``old_message`` to ``new_message``; when its text is gone or the
    edit leaves two or more candidate copies, the ``stale`` flag flips True with
    its offsets unchanged. Stale quotes stay stale and nothing is deleted.

    Folded quotes stay frozen by decision (#2945): a quote already included in a
    reflection is not re-anchored, because the reflection body carries its text
    and the client lists a folded quote whose offsets no longer spell it apart
    from the prose (``partitionQuotes``, #2965). A server-side "detached" marker
    would need a model and wire change, so it belongs to a separate issue.

    A dedicated loop rather than ``_reanchor``: a promoted quote's terminal state
    is a boolean flag, not the string ``status`` field that ``_AnchoredRow`` models.
    """
    result = await session.execute(
        select(PromotedQuote).where(
            PromotedQuote.source_entry_id == entry.id,
            col(PromotedQuote.included_in_entry_id).is_(None),
            col(PromotedQuote.stale).is_(False),
        )
    )
    for quote in result.scalars().all():
        outcome = reanchor_one(quote.anchor_text, quote.anchor_start, old_message, new_message)
        if outcome.stale:
            quote.stale = True
        else:
            quote.anchor_start = outcome.anchor_start
            quote.anchor_end = outcome.anchor_end
