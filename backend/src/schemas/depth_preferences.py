"""Depth-preference schemas for the optional program rings."""

from __future__ import annotations

from pydantic import BaseModel

from schemas.partial_update import PartialUpdateModel


class DepthPreferencesResponse(BaseModel):
    """The ring and screen toggles returned to the caller.

    The four rings (habits, practices, course, sangha) and, since #4017, the
    three screens that had no ring of their own (journal, prompts, map).

    ``user_id`` is intentionally excluded — the caller already knows its own
    identity from the JWT, and surfacing surrogate keys aids enumeration.
    """

    enable_habits: bool
    enable_practices: bool
    enable_course: bool
    enable_sangha: bool
    enable_journal: bool
    enable_prompts: bool
    enable_map: bool


class DepthPreferencesUpdate(PartialUpdateModel):
    """Partial update for the ring and screen toggles (PATCH).

    Every field is a plain boolean defaulting to its column's own default, so an
    explicit ``null`` is refused by the annotation at a ``loc`` naming the ring
    rather than reaching a NOT NULL column. Only the fields the caller sets are
    applied -- unspecified rings keep their stored value, because the router
    dumps with ``exclude_unset=True`` and no default here is ever written on its
    own. An empty payload is rejected (422) by
    :class:`~schemas.partial_update.PartialUpdateModel`. A payload that would
    leave all six screens off is refused (422) by the router, against the
    stored row, not here -- a single field cannot know the others' state.
    """

    enable_habits: bool = True
    enable_practices: bool = True
    enable_course: bool = True
    enable_sangha: bool = True
    enable_journal: bool = True
    enable_prompts: bool = True
    enable_map: bool = True
