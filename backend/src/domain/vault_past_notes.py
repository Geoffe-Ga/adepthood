"""Creek contract 0.63: the past note a reflection's margin note draws on (Creek-Vault#2288).

A vault reads an entry beside at most three of the writer's own past notes,
found by where the entry stands in the APTITUDE frequencies and the Archetypal
Wavelength. When a margin note draws on one, the vault names it and copies a
span of it, checked against the note itself. Only what the writer is shown is
read here: the title, the day, why it was chosen, the copied words, and which
page of this journal it is, when it is one.

The call that asks also names the entry by the id its journal write used, so the
vault never reads an entry beside its own saved copy. Both halves are spoken
only to a vault whose handshake lists 0.63
(:func:`services.creek_vault_key_rejected.reflection_minor`).
"""

from __future__ import annotations

import enum
from dataclasses import dataclass
from datetime import date
from typing import Final

#: The first minor whose reflections name past notes and take the entry's id.
PAST_NOTES_SINCE_MINOR: Final = "0.63"


class VaultPastNoteRelation(enum.StrEnum):
    """Why a past note was read beside the entry, spelled Creek's way.

    ``SAME_PLACE`` stands where the entry stands, ``OTHER_DOSAGE`` in the same
    place on its other side (medicine beside toxic, or the reverse), and
    ``NEAREST`` shares some of its labels or links.
    """

    SAME_PLACE = "same_place"
    OTHER_DOSAGE = "other_dosage"
    NEAREST = "nearest"


@dataclass(frozen=True)
class VaultPastNote:
    """One past note, as far as a margin note shows it.

    ``quote`` is the writer's own words, verified by their vault against the
    note; ``title`` is the note's
    own, or ``None`` when nobody gave it one. ``entry_id`` is the page of this journal it
    is, or ``None`` for a note the vault holds from elsewhere.
    """

    entry_id: int | None
    title: str | None
    written_on: date
    relation: VaultPastNoteRelation
    quote: str
