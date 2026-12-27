"""The map a letter is read beside says what the Course says, place for place (#4179)."""

from __future__ import annotations

import csv
from pathlib import Path

import pytest

from curriculum import WavelengthPhase, all_stages
from domain.frequencies import FREQUENCY_COLORS, FREQUENCY_MODES, Frequency
from seed_practices import STAGE_TO_PRESET_NAME
from services.course_lens import course_map, course_pieces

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


def test_the_pieces_hold_the_same_map_each_with_its_place() -> None:
    """One piece for each Phase of each Aspect, and one for each Aspect as a whole."""
    pieces = course_pieces()

    assert {(piece.frequency, piece.phase) for piece in pieces} == {
        (Frequency(f"F{stage.stage_number}"), phase)
        for stage in all_stages()
        for phase in (None, *(one.phase for one in stage.manifestations))
    }
    lines = "\n".join(line for piece in pieces for line in piece.text.splitlines())
    whole = "\n".join(
        line.removeprefix("- ") for line in course_map().splitlines() if line.startswith("- ")
    )
    assert sorted(lines.splitlines()) == sorted(whole.splitlines())


def test_the_pieces_fit_the_vaults_published_bounds() -> None:
    """Creek's contract 0.67 takes at most 80, each with at most 1,200 characters."""
    pieces = course_pieces()

    assert len(pieces) <= 80
    assert max(len(piece.text) for piece in pieces) <= 1_200
    assert max(len(piece.title) for piece in pieces) <= 255


def test_a_piece_is_spelled_the_vaults_way() -> None:
    """Creek's phases are lower case with underscores; a piece about every Phase names none."""
    bottom = next(
        piece for piece in course_pieces() if piece.phase is WavelengthPhase.BOTTOMING_OUT
    )

    assert bottom.wire() == {
        "frequency": "F1",
        "phase": "bottoming_out",
        "title": bottom.title,
        "text": bottom.text,
    }
    assert "phase" not in course_pieces()[0].wire()
