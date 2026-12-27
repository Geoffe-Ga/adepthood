"""The Course's map of the wavelength, as a letter to a writer reads it (#4178).

One text holding the ten Aspects, each with its Frequency's color, its Mode and
its practice, and under each the medicine and the overdose of every Phase with
what they mean. It is assembled from the same vendored curriculum, Frequency
vocabulary and practice copy the rest of the app teaches from, so a letter and a
chapter can never name a place differently.

The whole map goes along rather than one place on it: where a page stands is for
the model reading the page to say, never for code to guess from its words.
"""

from __future__ import annotations

from collections.abc import Iterator
from functools import cache

from curriculum import PhaseManifestation, StageCurriculum, all_stages
from domain.frequencies import FREQUENCY_COLORS, FREQUENCY_MODES, FREQUENCY_NAMES, Frequency
from domain.vault_letter_beside import CoursePiece
from seed_practice_copy import PRESET_COPY
from seed_practices import STAGE_TO_PRESET_NAME


@cache
def course_map() -> str:
    """The whole map as prompt text: one block for each Aspect, in Course order."""
    return "\n\n".join(_aspect_block(stage) for stage in all_stages())


def _aspect_block(stage: StageCurriculum) -> str:
    """One Aspect: its color, Mode and practice, then a line for each Phase it has."""
    code = Frequency(f"F{stage.stage_number}")
    practice = STAGE_TO_PRESET_NAME[stage.stage_number]
    lines = [f"{_aspect_title(code)}. Mode: {FREQUENCY_MODES[code]}."]
    lines += [f"- {_phase_line(manifestation)}" for manifestation in stage.manifestations]
    if stage.mode is not None:
        lines.append(f"- {stage.mode.description}")
    lines.append(f"- Practice: {practice}. {PRESET_COPY[practice][0]}")
    return "\n".join(lines)


@cache
def course_pieces() -> tuple[CoursePiece, ...]:
    """The same map in pieces, for a vault that uses only those about one place (#4180).

    One for each Aspect and Phase, and one for each Aspect as a whole: its
    practice, and what its Mode holds where it has no Phases of its own.
    """
    return tuple(piece for stage in all_stages() for piece in _aspect_pieces(stage))


def _aspect_pieces(stage: StageCurriculum) -> Iterator[CoursePiece]:
    """One Aspect's pieces: the whole of it first, then a piece for each Phase."""
    code = Frequency(f"F{stage.stage_number}")
    practice = STAGE_TO_PRESET_NAME[stage.stage_number]
    whole = [] if stage.mode is None else [stage.mode.description]
    whole.append(f"Practice: {practice}. {PRESET_COPY[practice][0]}")
    yield CoursePiece(code, None, _aspect_title(code), "\n".join(whole))
    for manifestation in stage.manifestations:
        title = f"{_aspect_title(code)}, {manifestation.phase.value}"
        yield CoursePiece(code, manifestation.phase, title, _phase_line(manifestation))


def _aspect_title(code: Frequency) -> str:
    """An Aspect as the map names it: its color, then its name."""
    return f"{FREQUENCY_COLORS[code]}: {FREQUENCY_NAMES[code]}"


def _phase_line(manifestation: PhaseManifestation) -> str:
    """One Phase's two dosages, each with its name and what it means."""
    medicine, overdose = manifestation.integrated, manifestation.shadow
    return (
        f"{manifestation.phase.value}: medicine {medicine.name} ({medicine.description}) "
        f"Overdose {overdose.name} ({overdose.description})"
    )
