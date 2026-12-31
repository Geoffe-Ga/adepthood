"""The phone waits past the server's whole budget for a reflection or a letter (#3871).

The client used its 30 s default for both calls, the same 30 s the server gives
the vault. Work the server does around the vault call came on top, so a slow
reading on a cold vault ended on the phone in "took too long" while the server
could still finish it. The frontend now waits ``REFLECTION_TIMEOUT_MS``: its
mirror of the vault deadline, ``VAULT_REFLECTION_DEADLINE_MS``, plus a margin.
Its own test holds the timeout above the mirror. This test holds the mirror to
the server's constant, so a wider server deadline fails here until the phone
is widened with it.

Without a vault the same reflection and letter go to the app provider instead.
That path spends ``PROVIDER_PASS_DEADLINE_SECONDS`` across all its dials and
retries (#3916), and the phone mirrors it as ``PROVIDER_REFLECTION_DEADLINE_MS``
and waits past the larger of the two, so either path widening alone fails here.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from routers.journal import _PASS_CHECK_BY_SECONDS
from services.creek_vault_client import _LETTER_CALL, _REFLECTION_CALL
from services.creek_vault_departures import (
    _PIPELINE_STATUS_CALLS,
    _PRAXIS_CALL,
    _CallDepartures,
)
from services.marginalia import PROVIDER_PASS_DEADLINE_SECONDS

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


@pytest.mark.parametrize("call", [*_PIPELINE_STATUS_CALLS.values(), _PRAXIS_CALL])
def test_the_frontend_mirrors_the_corpus_page_deadline(call: _CallDepartures) -> None:
    """Your Corpus waits past the same deadline for its status and praxis reads (#4209)."""
    assert call.deadline is not None
    mirrored = _frontend_constant("VAULT_READ_DEADLINE_MS")
    assert mirrored == call.deadline * _MS_PER_SECOND


def test_the_margin_leaves_the_server_room_around_the_vault_call() -> None:
    """The phone's margin is positive, so its wait ends after the server's budget."""
    assert _frontend_constant("REFLECTION_SERVER_MARGIN_MS") > 0


def test_a_vaults_completion_check_ends_before_the_phone_gives_up() -> None:
    """A check after the notes stops while the phone still waits for the pass (#4159)."""
    waited = _frontend_constant("VAULT_REFLECTION_DEADLINE_MS") + _frontend_constant(
        "REFLECTION_SERVER_MARGIN_MS"
    )
    assert waited > _PASS_CHECK_BY_SECONDS * _MS_PER_SECOND


def test_the_frontend_mirrors_the_provider_pass_deadline() -> None:
    """``PROVIDER_REFLECTION_DEADLINE_MS`` is the budget a provider-path pass spends (#3916)."""
    mirrored = _frontend_constant("PROVIDER_REFLECTION_DEADLINE_MS")
    assert mirrored == PROVIDER_PASS_DEADLINE_SECONDS * _MS_PER_SECOND
