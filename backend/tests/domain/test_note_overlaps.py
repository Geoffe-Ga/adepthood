"""Pins domain.resonance._overlaps, the half-open span check between two notes."""

from __future__ import annotations

from domain.resonance import MarginaliaAnchored, _overlaps


def _marginalia(start: int, end: int) -> MarginaliaAnchored:
    return MarginaliaAnchored(
        kind="theme", anchor_start=start, anchor_end=end, anchor_text="x", note="n"
    )


def test_overlaps_true_for_overlapping_marginalia_spans() -> None:
    assert _overlaps(_marginalia(0, 10), _marginalia(5, 15)) is True


def test_overlaps_false_for_disjoint_marginalia_spans() -> None:
    assert _overlaps(_marginalia(0, 5), _marginalia(10, 15)) is False


def test_overlaps_false_for_adjacent_marginalia_spans() -> None:
    assert _overlaps(_marginalia(0, 5), _marginalia(5, 10)) is False
