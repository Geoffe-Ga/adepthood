"""The phone waits past the server's provider budget on every provider call (#3920).

#3916 bounded a reflection's provider pass to one budget the phone's wait
covers. Three more calls reach the app provider while the phone waits:

* ``POST /journal/transcribe-page`` dialled ``generate_response`` directly, so a
  page could take three 30 s attempts plus backoff while the phone gave up at
  ``TRANSCRIBE_TIMEOUT_MS``. The route now spends at most
  ``TRANSCRIPTION_PROVIDER_DEADLINE_SECONDS``; the phone mirrors it as
  ``TRANSCRIBE_PROVIDER_DEADLINE_MS`` and waits that plus a margin.
* Frequency classification runs inline in a journal save, which the phone
  waits ``FETCH_TIMEOUT_MS`` for. It now defaults to
  ``PROVIDER_CLASSIFICATION_DEADLINE_SECONDS``, mirrored as
  ``PROVIDER_CLASSIFICATION_DEADLINE_MS``.
* ``POST /journal/{id}/suggestions/detect`` dials through
  ``BotmasonResonanceLLM`` and so spends ``PROVIDER_PASS_DEADLINE_SECONDS``,
  already mirrored as ``PROVIDER_REFLECTION_DEADLINE_MS``
  (``test_reflection_client_timeout.py``); the phone now waits
  ``DETECTION_TIMEOUT_MS`` above it rather than the 30 s default. A vault-bound
  writer's check waits on their vault instead (#4159), for the whole call a letter
  has, already mirrored as ``VAULT_REFLECTION_DEADLINE_MS``.

This file pins each mirror to its backend constant. The frontend's own tests
hold each wait above its mirror, so a change on either side alone fails.
"""

from __future__ import annotations

from routers.transcription import TRANSCRIPTION_PROVIDER_DEADLINE_SECONDS
from services.frequency_classification import PROVIDER_CLASSIFICATION_DEADLINE_SECONDS
from tests.support.frontend_constants import MS_PER_SECOND, frontend_constant


def test_the_frontend_mirrors_the_transcription_budget() -> None:
    """``TRANSCRIBE_PROVIDER_DEADLINE_MS`` is the budget a page spends at the provider."""
    mirrored = frontend_constant("TRANSCRIBE_PROVIDER_DEADLINE_MS")
    assert mirrored == TRANSCRIPTION_PROVIDER_DEADLINE_SECONDS * MS_PER_SECOND


def test_the_frontend_mirrors_the_classification_budget() -> None:
    """``PROVIDER_CLASSIFICATION_DEADLINE_MS`` is what a save's classification may spend."""
    mirrored = frontend_constant("PROVIDER_CLASSIFICATION_DEADLINE_MS")
    assert mirrored == PROVIDER_CLASSIFICATION_DEADLINE_SECONDS * MS_PER_SECOND


def test_the_transcription_margin_leaves_the_server_room() -> None:
    """The phone's page wait is the mirrored budget plus a positive margin."""
    assert frontend_constant("TRANSCRIBE_SERVER_MARGIN_MS") > 0
