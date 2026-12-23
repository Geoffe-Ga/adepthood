"""The recorded bell library in practice configs, and the retired synthesized tones.

The app rings five recorded bells, chosen per place (start, halfway, interval,
end). Stored configs -- catalog rows, per-user overrides, recipes -- may still
name the three synthesized tones the app used to ship (``bowl``, ``chime``,
``gong``). These tests pin that every bell field reads those forever, that it
writes them back only as current bells, and that anything else is refused.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import date
from typing import Any, get_args

import pytest
from pydantic import ValidationError

from domain.practice_resolution import effective_config
from models.practice import Practice
from models.user_practice import UserPractice
from schemas.practice_mode_config import (
    DEFAULT_BELL_SOUND,
    LEGACY_BELL_SOUNDS,
    BellSound,
    CardMeditationConfig,
    IntervalBellConfig,
    MeditationTimerConfig,
    MetronomeConfig,
    ModeConfigAdapter,
    RandomIntervalBellConfig,
    TarotConfig,
)

_CURRENT_BELLS: tuple[str, ...] = get_args(BellSound)
_RETIRED_TONES = ("bowl", "chime")
_UNKNOWN_BELL = "kazoo"


def _timer_payload() -> dict[str, Any]:
    return {"mode": "meditation_timer", "duration_minutes": 10}


def _metronome_payload() -> dict[str, Any]:
    return {"mode": "metronome", "bpm": 60, "timer": _timer_payload()}


def _interval_payload() -> dict[str, Any]:
    return {"mode": "interval_bell", "duration_minutes": 20, "interval_minutes": 5}


def _random_interval_payload() -> dict[str, Any]:
    return {
        "mode": "random_interval_bell",
        "duration_minutes": 20,
        "min_interval_seconds": 30,
        "max_interval_seconds": 120,
    }


def _tarot_payload() -> dict[str, Any]:
    return {"mode": "tarot"}


def _card_meditation_payload() -> dict[str, Any]:
    return {"mode": "card_meditation", "deck_id": "rws"}


#: (payload builder, path to the bell field, the bell it rings by default).
#: A path of two names reaches into the metronome's nested timer.
_BELL_FIELDS: tuple[tuple[Callable[[], dict[str, Any]], tuple[str, ...], str], ...] = (
    (_timer_payload, ("start_bell_sound",), "meditation_bell"),
    (_timer_payload, ("halfway_bell_sound",), "tingsha"),
    (_timer_payload, ("end_bell_sound",), "singing_bowl"),
    (_metronome_payload, ("timer", "start_bell_sound"), "meditation_bell"),
    (_metronome_payload, ("timer", "halfway_bell_sound"), "tingsha"),
    (_metronome_payload, ("timer", "end_bell_sound"), "singing_bowl"),
    (_interval_payload, ("bell_tone",), "tibetan_bell"),
    (_interval_payload, ("start_bell_sound",), "meditation_bell"),
    (_interval_payload, ("end_bell_sound",), "singing_bowl"),
    (_random_interval_payload, ("bell_tone",), "tibetan_bell"),
    (_random_interval_payload, ("start_bell_sound",), "meditation_bell"),
    (_random_interval_payload, ("end_bell_sound",), "singing_bowl"),
    (_tarot_payload, ("end_bell_sound",), "singing_bowl"),
    (_card_meditation_payload, ("end_bell_sound",), "singing_bowl"),
)


def _field_id(field: tuple[Callable[[], dict[str, Any]], tuple[str, ...], str]) -> str:
    builder, path, _ = field
    return f"{builder()['mode']}.{'.'.join(path)}"


_FIELD_IDS = [_field_id(field) for field in _BELL_FIELDS]


def _with_bell(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], value: object
) -> dict[str, Any]:
    """Return the builder's payload with ``value`` set at ``path``."""
    payload = builder()
    target = payload
    for name in path[:-1]:
        target = target[name]
    target[path[-1]] = value
    return payload


def _read_bell(dumped: dict[str, Any], path: tuple[str, ...]) -> object:
    value: Any = dumped
    for name in path:
        value = value[name]
    return value


# -- The vocabulary ------------------------------------------------------------


def test_bell_sound_names_the_five_recorded_bells_in_picker_order() -> None:
    """The literal is the library, in the order the app's picker lists it."""
    assert _CURRENT_BELLS == ("meditation_bell", "tibetan_bell", "tingsha", "gong", "singing_bowl")


def test_legacy_map_rewrites_exactly_the_retired_tones() -> None:
    """``bowl`` and ``chime`` move to their successors; ``gong`` is still a bell."""
    assert dict(LEGACY_BELL_SOUNDS) == {"bowl": "tibetan_bell", "chime": "tingsha"}
    assert "gong" in _CURRENT_BELLS


def test_every_legacy_successor_is_a_current_bell() -> None:
    """A retired tone can only ever land on a bell the app can play."""
    assert set(LEGACY_BELL_SOUNDS.values()) <= set(_CURRENT_BELLS)
    assert not set(LEGACY_BELL_SOUNDS) & set(_CURRENT_BELLS)


def test_default_bell_per_place() -> None:
    """Each place rings its own default, and the end bell differs from the rest."""
    assert dict(DEFAULT_BELL_SOUND) == {
        "start": "meditation_bell",
        "halfway": "tingsha",
        "interval": "tibetan_bell",
        "end": "singing_bowl",
    }


# -- Every bell field ----------------------------------------------------------


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
def test_bell_field_defaults(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str
) -> None:
    """A config that names no bell rings the place's default."""
    cfg = ModeConfigAdapter.validate_python(builder())
    assert _read_bell(cfg.model_dump(), path) == default


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
@pytest.mark.parametrize("bell", _CURRENT_BELLS)
def test_bell_field_accepts_every_current_bell(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str, bell: str
) -> None:
    """Any of the five bells may ring at any place, unchanged."""
    del default
    cfg = ModeConfigAdapter.validate_python(_with_bell(builder, path, bell))
    assert _read_bell(cfg.model_dump(), path) == bell


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
@pytest.mark.parametrize("retired", _RETIRED_TONES)
def test_bell_field_reads_a_retired_tone_as_its_successor(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str, retired: str
) -> None:
    """A stored ``bowl`` or ``chime`` validates and comes back as a current bell."""
    del default
    cfg = ModeConfigAdapter.validate_python(_with_bell(builder, path, retired))
    assert _read_bell(cfg.model_dump(), path) == LEGACY_BELL_SOUNDS[retired]


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
@pytest.mark.parametrize("retired", _RETIRED_TONES)
def test_bell_field_reads_a_retired_tone_from_json(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str, retired: str
) -> None:
    """The JSON path (request bodies) upgrades a retired tone the same way."""
    del default
    raw = json.dumps(_with_bell(builder, path, retired))
    cfg = ModeConfigAdapter.validate_json(raw)
    assert _read_bell(cfg.model_dump(), path) == LEGACY_BELL_SOUNDS[retired]


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
@pytest.mark.parametrize("bad", [_UNKNOWN_BELL, "", "Tibetan_Bell", 3, None])
def test_bell_field_rejects_anything_else(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str, bad: object
) -> None:
    """The legacy map widens nothing: an unknown name or a non-string still fails."""
    del default
    with pytest.raises(ValidationError):
        ModeConfigAdapter.validate_python(_with_bell(builder, path, bad))


@pytest.mark.parametrize(("builder", "path", "default"), _BELL_FIELDS, ids=_FIELD_IDS)
def test_a_legacy_config_never_dumps_a_retired_tone(
    builder: Callable[[], dict[str, Any]], path: tuple[str, ...], default: str
) -> None:
    """What the API writes back out names only current bells, in both dump modes."""
    del default
    for retired in _RETIRED_TONES:
        cfg = ModeConfigAdapter.validate_python(_with_bell(builder, path, retired))
        assert f'"{retired}"' not in cfg.model_dump_json()
        assert f"'{retired}'" not in repr(cfg.model_dump(mode="python"))


def test_one_payload_with_retired_tones_in_every_field_upgrades_them_all() -> None:
    """Several retired tones in one stored row are each rewritten independently."""
    cfg = IntervalBellConfig.model_validate(
        {
            **_interval_payload(),
            "bell_tone": "chime",
            "start_bell_sound": "bowl",
            "end_bell_sound": "gong",
        }
    )
    assert cfg.bell_tone == "tingsha"
    assert cfg.start_bell_sound == "tibetan_bell"
    assert cfg.end_bell_sound == "gong"


def test_the_bell_fields_are_declared_on_each_model() -> None:
    """``extra="forbid"`` would refuse an undeclared bell field, so each is a field."""
    timer_fields = {"start_bell_sound", "halfway_bell_sound", "end_bell_sound"}
    assert timer_fields <= set(MeditationTimerConfig.model_fields)
    assert "timer" in MetronomeConfig.model_fields
    for interval_model in (IntervalBellConfig, RandomIntervalBellConfig):
        fields = set(interval_model.model_fields)
        assert {"bell_tone", "start_bell_sound", "end_bell_sound"} <= fields
    for card_model in (TarotConfig, CardMeditationConfig):
        assert "end_bell_sound" in card_model.model_fields


def test_the_openapi_schema_advertises_only_current_bells() -> None:
    """Clients are told the five bells; the retired tones are read, never offered."""
    schema = ModeConfigAdapter.json_schema()
    bell_schema = schema["$defs"]["IntervalBellConfig"]["properties"]["bell_tone"]
    assert bell_schema["enum"] == list(_CURRENT_BELLS)


# -- Stored rows through the resolver -----------------------------------------


def _practice(mode_config: dict[str, object]) -> Practice:
    return Practice(
        id=1,
        stage_number=1,
        name="Catalog interval sit",
        description="x",
        instructions="x",
        default_duration_minutes=20,
        submitted_by_user_id=None,
        approved=True,
        mode="interval_bell",
        mode_config=mode_config,
    )


def _user_practice(mode_config_override: dict[str, object] | None) -> UserPractice:
    return UserPractice(
        id=42,
        user_id=7,
        practice_id=1,
        stage_number=1,
        start_date=date(2026, 1, 1),
        end_date=None,
        mode_config_override=mode_config_override,
    )


def test_a_stored_override_with_a_retired_tone_resolves_to_its_successor() -> None:
    """A saved per-user override naming ``bowl`` still opens, as the Tibetan bell."""
    catalog = {**_interval_payload(), "bell_tone": "gong"}
    override = {**_interval_payload(), "bell_tone": "bowl"}
    cfg = effective_config(_practice(catalog), _user_practice(override))
    assert isinstance(cfg, IntervalBellConfig)
    assert cfg.bell_tone == "tibetan_bell"
    assert '"bowl"' not in cfg.model_dump_json()


def test_a_stored_catalog_row_with_a_retired_tone_resolves_to_its_successor() -> None:
    """A catalog row seeded before the library, with no override, also upgrades."""
    catalog = {**_interval_payload(), "bell_tone": "chime"}
    cfg = effective_config(_practice(catalog), _user_practice(None))
    assert isinstance(cfg, IntervalBellConfig)
    assert cfg.bell_tone == "tingsha"
