"""The backend's bell vocabulary equals the app's ``bells.ts``.

``frontend/src/features/Practice/engine/bells.ts`` decides what the app plays;
:mod:`schemas.practice_mode_config` decides what a stored config may hold. The
two must name the same five bells, map the same retired tones to the same
successors, and ring the same default at each place -- otherwise a config the
server fills with its default would play a different bell from one the app
fills with its own, or a bell the picker offers would be refused with a 422.

The TypeScript is read as text, not executed: the three constants are plain
literals, so a small, strict parse is enough, and an unparsable file fails
loudly rather than passing on nothing.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import get_args

from schemas.practice_mode_config import DEFAULT_BELL_SOUND, LEGACY_BELL_SOUNDS, BellSound

_BELLS_TS = (
    Path(__file__).resolve().parents[3]
    / "frontend"
    / "src"
    / "features"
    / "Practice"
    / "engine"
    / "bells.ts"
)

_QUOTED = re.compile(r"'([a-z_]+)'")
_ENTRY = re.compile(r"^\s*([a-z_]+)\s*:\s*'([a-z_]+)'\s*,?\s*$", re.MULTILINE)
_LINE_COMMENT = re.compile(r"//[^\n]*")


def _block(name: str, opener: str, closer: str) -> str:
    """Return the body of ``export const <name> ... = <opener> ... <closer>``."""
    source = _BELLS_TS.read_text(encoding="utf-8")
    pattern = re.compile(
        rf"export const {name}\b[^=]*=\s*{re.escape(opener)}(?P<body>.*?){re.escape(closer)}",
        re.DOTALL,
    )
    match = pattern.search(source)
    assert match is not None, f"could not find export const {name} in {_BELLS_TS}"
    return _LINE_COMMENT.sub("", match.group("body"))


def _object_entries(name: str) -> dict[str, str]:
    entries = dict(_ENTRY.findall(_block(name, "{", "}")))
    assert entries, f"{name} in bells.ts parsed to no entries"
    return entries


def test_bell_sounds_match() -> None:
    """Same five bells, same order (the picker's order)."""
    frontend = tuple(_QUOTED.findall(_block("BELL_SOUNDS", "[", "]")))
    assert frontend == get_args(BellSound)


def test_default_bell_per_place_matches() -> None:
    """A config the server fills in rings what the app would have picked."""
    assert _object_entries("DEFAULT_BELL_SOUND") == dict(DEFAULT_BELL_SOUND)


def test_legacy_bell_map_matches() -> None:
    """A retired tone becomes the same bell whichever side reads it first."""
    assert _object_entries("LEGACY_BELL_SOUNDS") == dict(LEGACY_BELL_SOUNDS)
