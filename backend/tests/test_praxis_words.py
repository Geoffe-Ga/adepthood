"""A praxis page is read without what only its file needed (#4210)."""

from __future__ import annotations

import pytest

from domain.praxis_words import plain_praxis_text


@pytest.mark.parametrize(
    "text",
    [
        "Praxis `Rest first` is a insight (proposed); review as_needed.",
        "Praxis `Keep `this` near` is an insight (active); review weekly.\n",
        "Praxis `Rest first` is a habit (proposed).",
    ],
)
def test_a_sentence_made_from_the_pages_header_says_nothing(text: str) -> None:
    """The old template names a stored value and nothing of the practice."""
    assert plain_praxis_text(text) == ""


@pytest.mark.parametrize(
    ("text", "read"),
    [
        ("Rest before the page.\n\nFrom [[a-note|A note]].", "Rest before the page."),
        ("Rest before the page. From [[a-note|A no", "Rest before the page."),
        ("From [[a-note]].", ""),
    ],
)
def test_the_closing_link_to_the_source_is_left_out(text: str, read: str) -> None:
    """The page names its sources beside the text, so the vault's own marks go."""
    assert plain_praxis_text(text) == read


@pytest.mark.parametrize(
    "text",
    [
        "Praxis is a word I like (proposed); review as_needed.",
        "From [[a-note]] I learned to rest.",
        "I wrote: Praxis `x` is a insight (proposed); review as_needed.",
        "Ten minutes, before the phone.\n",
        "",
    ],
)
def test_the_writers_own_words_are_untouched(text: str) -> None:
    """Only the two exact shapes go."""
    assert plain_praxis_text(text) == text
