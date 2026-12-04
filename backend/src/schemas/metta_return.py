"""Schemas for the Return (Metta arc) endpoints.

The Return is a declinable five-week arc offered as a skillful rest. These DTOs
project the sequence, the caller's eligibility, and the caller's active arc.
``user_id`` and the surrogate row ``id`` are intentionally excluded — the caller
knows its own identity from the JWT, and surfacing the owner key would aid
enumeration.
"""

from __future__ import annotations

from datetime import date, datetime

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from bounds import RowIdField

# Upper bound on how many habits one release request may name. A generous cap
# that no real caller reaches, present only to reject pathological payloads
# before any DB work.
MAX_RELEASE_BATCH = 50
# A correlation identity may change encoding, but must stay bounded on the wire.
MAX_OFFER_EPISODE_LENGTH = 128


class ReturnWeekResponse(BaseModel):
    """One week of the Return arc projected for the caller.

    Carries the focus of loving-kindness plus its warm, non-shaming title and
    framing copy — a Return week is a gentle pacing hint, never a deadline.
    """

    week_number: int
    focus: str
    title: str
    framing: str


class ReturnArcResponse(BaseModel):
    """The caller's active Return arc, without any owner key.

    ``week`` is the arc's current (or, when paused, frozen) week; ``paused``
    reflects whether the arc is resting. No ``user_id`` or row ``id`` is exposed.
    ``complete`` is True once the fifth week has fully closed — a reflective
    close, never a reward or rank.
    """

    started_at: datetime
    paused: bool
    week: int
    focus: str
    complete: bool
    # The local day of the arc's latest finished daily sit, or None before the
    # first (#3951). A day, not a streak: the client compares it with today.
    last_sat_on: date | None = None


class RecordSitRequest(BaseModel):
    """A finished daily Metta sit: when it began and ended, both timezone-aware.

    The server derives the minutes and the local day from these instants rather
    than trusting a client-sent duration.
    """

    model_config = ConfigDict(extra="forbid")

    started_at: AwareDatetime
    ended_at: AwareDatetime


class ReleaseHabitsRequest(BaseModel):
    """A request to release (or re-commit) a batch of the caller's habits.

    ``habit_ids`` names the habits to act on; it must hold between one and
    :data:`MAX_RELEASE_BATCH` ids. An id the caller does not own, that does not
    exist, or that is not eligible for the action is silently skipped, so an
    unowned id and a nonexistent id are indistinguishable in the response.
    """

    habit_ids: list[RowIdField] = Field(min_length=1, max_length=MAX_RELEASE_BATCH)


class ReleasedHabitResponse(BaseModel):
    """One released habit projected for the caller, without any owner key.

    Carries the habit's ``name`` and ``icon`` so the caller can render the
    release without a second lookup, plus ``recommitted`` — ``True`` once the
    habit has been re-committed in this arc. No ``user_id`` or surrogate row
    ``id`` is exposed, matching this module's DTO discipline.
    """

    habit_id: int
    name: str
    icon: str
    recommitted: bool


class MettaReturnStateResponse(BaseModel):
    """The full Return surface for the caller.

    ``eligible`` gates whether the arc may be started, ``weeks`` is the whole
    five-week sequence in order, ``arc`` is the caller's active arc or ``None``
    when there is none, ``offer_dismissed`` is whether the caller has waved
    away the offer for the current episode, and ``released_habits`` is every
    habit the caller has released, across all their arcs (empty when they have
    released none).

    ``released_habits`` deliberately outlives the arc that produced it. A
    release is a soft pause on a habit rather than a fact about an arc, so a
    habit released in an arc the caller has since left must stay visible for the
    client to offer it back — scoping the list to the active arc made those
    habits unrecoverable through the surface that paused them. Each entry's
    ``recommitted`` flag says whether it is still resting.
    """

    # Identity belongs to the eligible episode even while its card is hidden
    # by an active arc or a prior dismissal. It does not decide visibility.
    eligible: bool
    offer_episode: str | None = Field(min_length=1, max_length=MAX_OFFER_EPISODE_LENGTH)
    weeks: list[ReturnWeekResponse]
    arc: ReturnArcResponse | None
    offer_dismissed: bool
    released_habits: list[ReleasedHabitResponse]


class DismissReturnOfferRequest(BaseModel):
    """The exact account-bound offer that the caller chose to set aside."""

    expected_offer_episode: str = Field(min_length=1, max_length=MAX_OFFER_EPISODE_LENGTH)
