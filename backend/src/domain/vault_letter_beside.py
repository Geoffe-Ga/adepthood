"""Creek contract 0.67: what a vault letter is read beside (Creek-Vault#2531, #4180).

A vault of this minor takes three more things with the entry and margin note a
letter is about: the Course's map, the id the entry's journal write used, and
whether this app's own distress screen flagged the entry. It places the entry on
the wavelength itself, uses only the pieces of the map about that place, and
reads the entry beside a few of the writer's own past notes. It then names every
past note the letter was shown, so that the letter can go when one of those
pages does.

All of it is spoken only to a vault whose handshake lists 0.67
(:func:`services.creek_vault_key_rejected.letter_minor`); any other gets the
letter request it always got.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Final

from curriculum import WavelengthPhase
from domain.frequencies import Frequency

#: The first minor whose letters take a course and name the past notes they were shown.
LETTER_BESIDE_SINCE_MINOR: Final = "0.67"


@dataclass(frozen=True, slots=True)
class CoursePiece:
    """One piece of the Course and the place on its map it is about.

    ``phase`` is ``None`` for a piece about the whole of its Frequency.
    """

    frequency: Frequency
    phase: WavelengthPhase | None
    title: str
    text: str

    def wire(self) -> Mapping[str, str]:
        """This piece as Creek's ``LetterCourseNote``."""
        place = {"frequency": self.frequency.value}
        if self.phase is not None:
            place["phase"] = self.phase.value.lower().replace(" ", "_")
        return {**place, "title": self.title, "text": self.text}


@dataclass(frozen=True, slots=True)
class VaultLetterBeside:
    """What one letter request says besides the entry and its margin note.

    ``entry_id`` keeps the vault from reading the entry beside its own saved
    copy. ``careful`` asks for a letter read beside nothing, so no course goes
    with it.
    """

    entry_id: int
    careful: bool = False
    course: tuple[CoursePiece, ...] = field(default=(), repr=False)

    def wire(self, journal_external_id: str) -> Mapping[str, object]:
        """The ``LetterRequest`` fields 0.67 added, empty ones left out."""
        fields: dict[str, object] = {"journal_external_id": journal_external_id}
        if self.careful:
            fields["care"] = True
        elif self.course:
            fields["course"] = [piece.wire() for piece in self.course]
        return fields
