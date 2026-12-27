"""What a letter is asked to be, and only beside the material it really carries (#4179)."""

from __future__ import annotations

from datetime import date

import pytest

from domain.letter_prompt import (
    CAREFUL_LETTER,
    LETTER_PASSAGE_CHARS,
    LetterContext,
    LetterPassage,
    earlier_pages_block,
    letter_instructions,
)

_MAP = "Beige: Agency. MAP_SENTINEL"
_PAGE = LetterPassage("The allotment flooded and I went anyway.", date(2026, 3, 4))
_FULL = LetterContext(passages=(_PAGE,), course_map=_MAP)


@pytest.mark.parametrize(
    "phrase",
    [
        "Whole Adept",
        "something they have not seen",
        "Frequency, Mode and Phase",
        "speak for that part",
        "the way to the medicine",
        "Remember with them",
        "one step",
        "Sound like them",
    ],
)
def test_a_letter_is_asked_to_teach(phrase: str) -> None:
    """Every part of what a letter does is in the ask when all its material is there."""
    assert phrase in letter_instructions(_FULL)


@pytest.mark.parametrize("gone", ["never advice", "take or leave", "handed back", "smart friend"])
def test_the_ask_no_longer_forbids_advising_or_invites_shrugging_it_off(gone: str) -> None:
    """The words that made every letter agree and let go are gone."""
    assert gone not in letter_instructions(_FULL)


def test_the_map_is_named_only_when_it_is_there() -> None:
    """No map means no rule about one, and nothing to name a place from."""
    with_map = letter_instructions(LetterContext(course_map=_MAP))
    without = letter_instructions(LetterContext())
    assert f"<course_map>\n{_MAP}\n</course_map>" in with_map
    for rule in ("The map below", "practice from the map", "names on the map"):
        assert rule in with_map
        assert rule not in without
    assert "course_map" not in without


def test_remembering_is_asked_for_only_when_there_are_pages_to_remember() -> None:
    """With no earlier page there is no shared past to recall, so none is invited."""
    assert "Remember with them" not in letter_instructions(LetterContext(course_map=_MAP))
    assert earlier_pages_block(LetterContext(course_map=_MAP)) == ""


def test_earlier_pages_carry_their_day_and_are_capped() -> None:
    """Each page is headed by its day when known, and none runs past its cap."""
    undated = LetterPassage("x" * LETTER_PASSAGE_CHARS + "OVERCAP")
    block = earlier_pages_block(LetterContext(passages=(_PAGE, undated)))
    assert "Written on 2026-03-04:\nThe allotment flooded and I went anyway.\n---\nxxx" in block
    assert block.startswith("\n\n<earlier_pages>\n")
    assert block.endswith("x\n</earlier_pages>")


def test_a_page_in_distress_gets_care_and_no_lesson() -> None:
    """A careful letter drops the map, the practice and the past, whatever it was handed."""
    careful = LetterContext(passages=(_PAGE,), course_map=_MAP, careful=True)
    assert letter_instructions(careful) == CAREFUL_LETTER
    assert earlier_pages_block(careful) == ""
    assert "MAP_SENTINEL" not in letter_instructions(careful)
    for rule in ("not the time for a lesson", "method, means, or plans", "someone they trust"):
        assert rule in CAREFUL_LETTER
