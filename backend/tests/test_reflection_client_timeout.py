"""The phone waits past the server's whole budget for a reflection or a letter (#3871).

The client used its 30 s default for both calls, the same 30 s the server gives
the vault. Work the server does around the vault call came on top, so a slow
reading on a cold vault ended on the phone in "took too long" while the server
could still finish it. The frontend now waits ``REFLECTION_TIMEOUT_MS``: its
mirror of the vault deadline, ``VAULT_REFLECTION_DEADLINE_MS``, plus a margin.
Its own test holds the timeout above the mirror. This test holds the mirror to
the server's constant, so a wider server deadline fails here until the phone
is widened with it.
"""

from __future__ import annotations

import re
from pathlib import Path

from services.creek_vault_client import _LETTER_CALL, _REFLECTION_CALL

_FRONTEND_API = Path(__file__).resolve().parents[2] / "frontend" / "src" / "api" / "index.ts"
_MS_PER_SECOND = 1000


def _frontend_constant(name: str) -> int:
    """Read one ``export const NAME = 12_345;`` integer from the frontend API module."""
    found = re.search(rf"export const {name} = ([\d_]+);", _FRONTEND_API.read_text())
    assert found is not None, name
    return int(found.group(1).replace("_", ""))


def test_the_frontend_mirrors_the_reflection_deadline() -> None:
    """``VAULT_REFLECTION_DEADLINE_MS`` is the deadline a reflection departs on."""
    assert _REFLECTION_CALL.deadline is not None
    mirrored = _frontend_constant("VAULT_REFLECTION_DEADLINE_MS")
    assert mirrored == _REFLECTION_CALL.deadline * _MS_PER_SECOND


def test_the_frontend_mirrors_the_letter_deadline() -> None:
    """A letter departs on the same deadline, so the one mirror covers it too."""
    assert _LETTER_CALL.deadline is not None
    mirrored = _frontend_constant("VAULT_REFLECTION_DEADLINE_MS")
    assert mirrored == _LETTER_CALL.deadline * _MS_PER_SECOND


def test_the_margin_leaves_the_server_room_around_the_vault_call() -> None:
    """The phone's margin is positive, so its wait ends after the server's budget."""
    assert _frontend_constant("REFLECTION_SERVER_MARGIN_MS") > 0
