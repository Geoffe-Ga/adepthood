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

from functools import cache

from curriculum import PhaseManifestation, StageCurriculum, all_stages
from domain.frequencies import FREQUENCY_COLORS, FREQUENCY_MODES, FREQUENCY_NAMES, Frequency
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
    lines = [f"{FREQUENCY_COLORS[code]}: {FREQUENCY_NAMES[code]}. Mode: {FREQUENCY_MODES[code]}."]
    lines += [f"- {_phase_line(manifestation)}" for manifestation in stage.manifestations]
    if stage.mode is not None:
        lines.append(f"- {stage.mode.description}")
    lines.append(f"- Practice: {practice}. {PRESET_COPY[practice][0]}")
    return "\n".join(lines)


def _phase_line(manifestation: PhaseManifestation) -> str:
    """One Phase's two dosages, each with its name and what it means."""
    medicine, overdose = manifestation.integrated, manifestation.shadow
    return (
        f"{manifestation.phase.value}: medicine {medicine.name} ({medicine.description}) "
        f"Overdose {overdose.name} ({overdose.description})"
    )
