"""Journal entry schemas for request/response validation."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal, Self

from pydantic import BaseModel, Field, model_validator

from bounds import RowIdField
from domain.constants import TOTAL_STAGES
from domain.reflection_hierarchy import ReflectionLevel, scope_weeks
from models.journal_entry import (
    JOURNAL_TITLE_MAX_LENGTH,
    EntryStatus,
    JournalClassification,
    JournalTag,
)
from schemas.journal_title import JournalTitle

JOURNAL_MESSAGE_MAX_LENGTH = 10_000

# An Aspect tag is a stage 1..TOTAL_STAGES; the bounds are derived from the
# curriculum length so they can't drift from it.
ASPECT_MIN = 1
ASPECT_MAX = TOTAL_STAGES


def _validate_chord_shape(primary: int | None, secondary: int | None) -> None:
    """Enforce the chord shape shared by create and update payloads.

    A secondary Aspect is only meaningful atop a primary, and a chord's two
    notes must differ. Raises ``ValueError`` on a secondary with no primary, or
    a secondary equal to the primary.
    """
    if secondary is None:
        return
    if primary is None:
        msg = "secondary_aspect requires a primary_aspect"
        raise ValueError(msg)
    if secondary == primary:
        msg = "secondary_aspect must differ from primary_aspect"
        raise ValueError(msg)


def _validate_reflection_scope(level: ReflectionLevel | None, key: str | None) -> None:
    """Enforce the both-or-neither reflection-scope pairing and its key grammar.

    The layer and its ``c{cycle}:{token}`` key are an atomic pair: supplying
    exactly one is rejected. When both are present the key is run through
    :func:`scope_weeks`, whose ``ValueError`` for a malformed key, a
    level/token mismatch, or an out-of-range index surfaces here as a 422.
    """
    if (level is None) != (key is None):
        msg = "reflection_level and reflection_scope_key must be set together"
        raise ValueError(msg)
    if level is None or key is None:
        return
    scope_weeks(level, key)


class JournalMessageCreate(BaseModel):
    """Payload for creating a user journal message.

    ``user_id`` and ``sender`` are set server-side — clients cannot
    impersonate other users or forge bot messages.
    """

    message: str = Field(min_length=1, max_length=JOURNAL_MESSAGE_MAX_LENGTH)
    title: JournalTitle | None = Field(default=None, max_length=JOURNAL_TITLE_MAX_LENGTH)
    tag: JournalTag = JournalTag.FREEFORM
    classification: JournalClassification = JournalClassification.PERSONAL
    practice_session_id: RowIdField | None = None
    user_practice_id: RowIdField | None = None
    primary_aspect: int | None = Field(default=None, ge=ASPECT_MIN, le=ASPECT_MAX)
    secondary_aspect: int | None = Field(default=None, ge=ASPECT_MIN, le=ASPECT_MAX)
    reflection_level: ReflectionLevel | None = None
    reflection_scope_key: str | None = None
    # A calendar date to backdate the entry to; ``None`` stamps the current
    # instant. Like ``user_id`` and ``sender``, the stored ``timestamp`` is
    # derived server-side (noon UTC of this date) — clients never set it directly.
    entry_date: date | None = None

    @model_validator(mode="after")
    def _validate_chord(self) -> Self:
        _validate_chord_shape(self.primary_aspect, self.secondary_aspect)
        _validate_reflection_scope(self.reflection_level, self.reflection_scope_key)
        return self


class JournalEntryUpdate(BaseModel):
    """Partial update for a journal entry (PATCH).

    Every field is optional; an empty payload is rejected (422) so a no-op PATCH
    can't silently bump ``updated_at``. ``message`` is re-sanitized server-side.
    """

    message: str | None = Field(default=None, min_length=1, max_length=JOURNAL_MESSAGE_MAX_LENGTH)
    title: JournalTitle | None = Field(default=None, max_length=JOURNAL_TITLE_MAX_LENGTH)
    status: EntryStatus | None = None
    classification: JournalClassification | None = None
    primary_aspect: int | None = Field(default=None, ge=ASPECT_MIN, le=ASPECT_MAX)
    secondary_aspect: int | None = Field(default=None, ge=ASPECT_MIN, le=ASPECT_MAX)
    reflection_level: ReflectionLevel | None = None
    reflection_scope_key: str | None = None

    @model_validator(mode="after")
    def _require_at_least_one_field(self) -> Self:
        # An explicit null still counts as "provided" (it clears a field), so
        # gate on whether ANY field was supplied — not on their values. This
        # lets a PATCH that nulls the chord through while still rejecting {}.
        if not self.model_fields_set:
            msg = "at least one field must be provided"
            raise ValueError(msg)
        _validate_chord_shape(self.primary_aspect, self.secondary_aspect)
        _validate_reflection_scope(self.reflection_level, self.reflection_scope_key)
        return self


class JournalMessageResponse(BaseModel):
    """Full journal entry returned to clients.

    ``user_id`` is intentionally excluded — the client already knows its own
    identity and exposing surrogate keys aids enumeration (BUG-JOURNAL-004).
    """

    id: int
    title: str | None
    message: str
    status: EntryStatus
    sender: str
    timestamp: datetime
    updated_at: datetime
    tag: str
    classification: JournalClassification
    practice_session_id: int | None
    user_practice_id: int | None
    primary_aspect: int | None = None
    secondary_aspect: int | None = None
    reflection_level: str | None = None
    reflection_scope_key: str | None = None


#: Where a vault copy nobody has confirmed gone may be, relative to the vault
#: connected now (:class:`services.journal_withdrawal_obligation.CopyLocation`).
CopyLocationName = Literal[
    "connected_vault", "previous_vault", "disconnected_vault", "unrecorded_vault"
]


class JournalEntryResponse(JournalMessageResponse):
    """One page, opened on its own.

    ``pending_copy`` is set while an Intimate page's words may still be in a
    vault that has not confirmed them gone: its own copy, or that of a review
    quoting it. ``None`` says nothing is owed, and only then (#3060).
    """

    pending_copy: CopyLocationName | None = None


class JournalListResponse(BaseModel):
    """Paginated list of journal entries."""

    items: list[JournalMessageResponse]
    total: int
    has_more: bool


class JournalErasureReceipt(BaseModel):
    """What ``POST /journal/{id}/erase-locally`` did, in closed, content-free terms.

    The page is always gone from Adepthood when this is returned.
    ``remote_copy`` is ``confirmed_absent`` only when the vault holding the copy
    confirmed it absent; otherwise it is ``unconfirmed`` and ``copy_location``
    says, relative to the vault connected now, where a copy may remain --
    ``unrecorded_vault`` for a copy made before Adepthood recorded which vault
    received it, which no vault can ever confirm (#3095). There is
    deliberately no "withdrawn" value: a copy nobody confirmed is not one.
    """

    entry_id: int
    remote_copy: Literal["confirmed_absent", "unconfirmed"]
    copy_location: CopyLocationName | None
