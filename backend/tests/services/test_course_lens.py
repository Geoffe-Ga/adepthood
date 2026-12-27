"""The map a letter is read beside says what the Course says, place for place (#4179)."""

from __future__ import annotations

import csv
from pathlib import Path

import pytest

from curriculum import all_stages
from domain.frequencies import FREQUENCY_COLORS, FREQUENCY_MODES, Frequency
from seed_practices import STAGE_TO_PRESET_NAME
from services.course_lens import course_map

_MODES_CSV = (
    Path(__file__).resolve().parents[2] / "content" / "curriculum" / "modes_of_the_wavelength.csv"
)
#: The map rides with every letter, so its size is a cost worth noticing.
_MAX_MAP_CHARS = 12_000


def test_the_map_names_every_place_with_both_dosages() -> None:
    """Every Aspect, Phase, medicine and overdose of the curriculum is on the map."""
    rendered = course_map()
    for stage in all_stages():
        for manifestation in stage.manifestations:
            line = (
                f"- {manifestation.phase.value}: medicine {manifestation.integrated.name} "
                f"({manifestation.integrated.description}) Overdose {manifestation.shadow.name} "
                f"({manifestation.shadow.description})"
            )
            assert line in rendered
    assert len(rendered) <= _MAX_MAP_CHARS


@pytest.mark.parametrize("frequency", list(Frequency))
def test_each_aspect_is_headed_by_its_color_and_mode_and_ends_on_its_practice(
    frequency: Frequency,
) -> None:
    """The block for one Frequency carries its color, its Mode and the Course's practice."""
    number = int(frequency.value.removeprefix("F"))
    block = course_map().split("\n\n")[number - 1]
    assert block.startswith(f"{FREQUENCY_COLORS[frequency]}: ")
    assert f"Mode: {FREQUENCY_MODES[frequency]}." in block.splitlines()[0]
    assert f"- Practice: {STAGE_TO_PRESET_NAME[number]}. " in block.splitlines()[-1]


def test_the_all_modes_aspect_says_what_it_holds() -> None:
    """Clear Light has no Phases of its own, so the map says how it relates to the rest."""
    assert "Clear Light is the Neither/Both Mode." in course_map()


def test_the_modes_match_the_vendored_course() -> None:
    """``FREQUENCY_MODES`` is a copy, held equal to the Course's own table."""
    with _MODES_CSV.open(encoding="utf-8", newline="") as handle:
        vendored = {
            row["stage"]: f"{row['mode']} ({row['orientation']})" for row in csv.DictReader(handle)
        }
    ours = {FREQUENCY_COLORS[code]: mode for code, mode in FREQUENCY_MODES.items()}
    assert {color: ours[color] for color in vendored} == vendored
    assert set(ours) - set(vendored) == {"Clear Light"}
