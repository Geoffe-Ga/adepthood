"""Tests for the per-mode practice config discriminated union."""

from __future__ import annotations

import pytest
from pydantic import TypeAdapter, ValidationError

from schemas.practice_mode_config import (
    CARD_MEDITATION_CARDS_MAX,
    CARD_MEDITATION_CUSTOM_DECK_ID,
    CardMeditationCard,
    CardMeditationConfig,
    CountUpConfig,
    IntervalBellConfig,
    MeditationTimerConfig,
    MetronomeConfig,
    MindfulAnchorConfig,
    MindfulAnchorOption,
    ModeConfig,
    ModeConfigAdapter,
    RandomIntervalBellConfig,
    RepCounterConfig,
    SenseGroundingConfig,
    TalliedCategory,
    TalliedGroundingConfig,
    TarotConfig,
)

_ADAPTER: TypeAdapter[ModeConfig] = ModeConfigAdapter


# -- Discriminated round-trip ------------------------------------------------


def test_meditation_timer_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "meditation_timer",
            "duration_minutes": 10,
            "start_bell": True,
            "halfway_bell": True,
            "end_bell": True,
        }
    )
    assert isinstance(cfg, MeditationTimerConfig)
    assert cfg.duration_minutes == 10
    assert cfg.halfway_bell is True


def test_count_up_round_trip() -> None:
    cfg = _ADAPTER.validate_python({"mode": "count_up", "soft_cap_minutes": None})
    assert isinstance(cfg, CountUpConfig)
    assert cfg.soft_cap_minutes is None


def test_metronome_round_trip_with_embedded_timer() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "metronome",
            "bpm": 72,
            "timer": {
                "mode": "meditation_timer",
                "duration_minutes": 30,
                "halfway_bell": True,
            },
        }
    )
    assert isinstance(cfg, MetronomeConfig)
    assert cfg.bpm == 72
    assert cfg.timer.duration_minutes == 30


def test_interval_bell_round_trip_with_even_intervals() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "interval_bell",
            "duration_minutes": 20,
            "interval_minutes": 5,
            "bell_tone": "tibetan_bell",
        }
    )
    assert isinstance(cfg, IntervalBellConfig)
    assert cfg.interval_minutes == 5
    assert cfg.cue_offsets_minutes is None


def test_interval_bell_round_trip_with_custom_offsets() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "interval_bell",
            "duration_minutes": 30,
            "cue_offsets_minutes": [5, 12, 20],
            "bell_tone": "tingsha",
        }
    )
    assert isinstance(cfg, IntervalBellConfig)
    assert cfg.cue_offsets_minutes == [5, 12, 20]


def test_rep_counter_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "rep_counter",
            "target_reps": 108,
            "unit_label": "breath cycles",
            "time_cap_minutes": 15,
        }
    )
    assert isinstance(cfg, RepCounterConfig)
    assert cfg.target_reps == 108


def test_sense_grounding_default_prompts_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "sense_grounding",
            "prompts": [
                {"sense": "sight", "label": "Name 5 things you can see"},
                {"sense": "touch", "label": "Name 4 things you can touch"},
                {"sense": "hearing", "label": "Name 3 things you can hear"},
                {"sense": "smell", "label": "Name 2 things you can smell"},
                {"sense": "taste", "label": "Name 1 thing you can taste"},
            ],
        }
    )
    assert isinstance(cfg, SenseGroundingConfig)
    assert [p.sense for p in cfg.prompts] == ["sight", "touch", "hearing", "smell", "taste"]


def test_tallied_grounding_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "tallied_grounding",
            "rounds": 3,
            "categories": [
                {"key": "shapes", "label": "Find shapes", "target_count": 5},
                {"key": "colors", "label": "Find colors", "target_count": 4},
            ],
        }
    )
    assert isinstance(cfg, TalliedGroundingConfig)
    assert cfg.rounds == 3
    assert [c.key for c in cfg.categories] == ["shapes", "colors"]
    assert cfg.categories[0].target_count == 5


def test_tarot_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "tarot",
            "deck": "major_arcana",
            "per_card_minutes": 5,
            "hide_timer_during_meditation": True,
        }
    )
    assert isinstance(cfg, TarotConfig)
    assert cfg.deck == "major_arcana"


def test_mindful_anchor_config_round_trip() -> None:
    cfg = _ADAPTER.validate_python(
        {
            "mode": "mindful_anchor",
            "instruction": "Stand barefoot on a natural surface and breathe slowly.",
            "min_duration_seconds": 60,
            "options": [
                {"key": "grass", "label": "Grass", "description": "Cool, springy blades."},
                {"key": "soil", "label": "Soil", "description": None},
                {"key": "stone", "label": "Stone"},
            ],
            "require_option_choice": True,
        }
    )
    assert isinstance(cfg, MindfulAnchorConfig)
    assert cfg.instruction.startswith("Stand barefoot")
    assert cfg.min_duration_seconds == 60
    assert [o.key for o in cfg.options] == ["grass", "soil", "stone"]
    assert cfg.options[2].description is None
    assert cfg.require_option_choice is True


# -- Validators --------------------------------------------------------------


def test_unknown_mode_is_rejected() -> None:
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python({"mode": "telepathy"})


def test_meditation_timer_rejects_subminimum_duration() -> None:
    with pytest.raises(ValidationError):
        MeditationTimerConfig(mode="meditation_timer", duration_minutes=0.1)


def test_metronome_bpm_lower_bound() -> None:
    with pytest.raises(ValidationError):
        MetronomeConfig(
            mode="metronome",
            bpm=19,
            timer=MeditationTimerConfig(mode="meditation_timer", duration_minutes=5),
        )


def test_metronome_bpm_upper_bound() -> None:
    with pytest.raises(ValidationError):
        MetronomeConfig(
            mode="metronome",
            bpm=241,
            timer=MeditationTimerConfig(mode="meditation_timer", duration_minutes=5),
        )


def test_metronome_bpm_zero_rejected() -> None:
    with pytest.raises(ValidationError):
        MetronomeConfig(
            mode="metronome",
            bpm=0,
            timer=MeditationTimerConfig(mode="meditation_timer", duration_minutes=5),
        )


def test_interval_bell_rejects_both_fields() -> None:
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=20,
            interval_minutes=5,
            cue_offsets_minutes=[5, 10],
            bell_tone="tibetan_bell",
        )


def test_interval_bell_rejects_neither_field() -> None:
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=20,
            interval_minutes=None,
            cue_offsets_minutes=None,
            bell_tone="tibetan_bell",
        )


def test_interval_bell_rejects_interval_at_or_past_duration() -> None:
    """An interval ≥ duration would never fire inside the session window."""
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=10,
            interval_minutes=10,
            bell_tone="tibetan_bell",
        )
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=10,
            interval_minutes=15,
            bell_tone="tibetan_bell",
        )


def test_interval_bell_rejects_empty_offsets_list() -> None:
    """An empty offsets list is set-but-meaningless; reject it explicitly."""
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=20,
            cue_offsets_minutes=[],
            bell_tone="tibetan_bell",
        )


def test_interval_bell_rejects_offsets_beyond_duration() -> None:
    """A cue offset past the session end is meaningless and must be rejected."""
    with pytest.raises(ValidationError):
        IntervalBellConfig(
            mode="interval_bell",
            duration_minutes=10,
            cue_offsets_minutes=[5, 15],
            bell_tone="tibetan_bell",
        )


def test_sense_grounding_rejects_empty_prompts() -> None:
    with pytest.raises(ValidationError):
        SenseGroundingConfig(mode="sense_grounding", prompts=[])


def test_sense_grounding_rejects_unknown_sense_literal() -> None:
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(
            {
                "mode": "sense_grounding",
                "prompts": [{"sense": "aura", "label": "x"}],
            }
        )


def test_rep_counter_rejects_zero_target() -> None:
    with pytest.raises(ValidationError):
        RepCounterConfig(mode="rep_counter", target_reps=0, unit_label="reps")


def test_tarot_rejects_zero_per_card_minutes() -> None:
    with pytest.raises(ValidationError):
        TarotConfig(mode="tarot", deck="major_arcana", per_card_minutes=0)


def test_tallied_grounding_rejects_duplicate_keys() -> None:
    """The cross-field validator rejects two categories sharing the same ``key``."""
    with pytest.raises(ValidationError):
        TalliedGroundingConfig(
            mode="tallied_grounding",
            rounds=2,
            categories=[
                TalliedCategory(key="shapes", label="Find shapes", target_count=5),
                TalliedCategory(key="shapes", label="Also shapes", target_count=3),
            ],
        )


def test_tallied_grounding_rejects_rounds_below_one() -> None:
    with pytest.raises(ValidationError):
        TalliedGroundingConfig(
            mode="tallied_grounding",
            rounds=0,
            categories=[TalliedCategory(key="shapes", label="Find shapes", target_count=5)],
        )


def test_tallied_grounding_rejects_empty_categories() -> None:
    with pytest.raises(ValidationError):
        TalliedGroundingConfig(mode="tallied_grounding", rounds=1, categories=[])


def test_tallied_grounding_rejects_target_count_above_max() -> None:
    """``target_count`` must stay within (0, 20]."""
    with pytest.raises(ValidationError):
        TalliedCategory(key="shapes", label="Find shapes", target_count=21)


def test_tallied_grounding_rejects_zero_target_count() -> None:
    with pytest.raises(ValidationError):
        TalliedCategory(key="shapes", label="Find shapes", target_count=0)


def test_tallied_grounding_rejects_invalid_key_slug() -> None:
    """The ``key`` slug must match the documented identifier regex."""
    with pytest.raises(ValidationError):
        TalliedCategory(key="9bad", label="Bad", target_count=5)
    with pytest.raises(ValidationError):
        TalliedCategory(key="Spaces Bad", label="Bad", target_count=5)


def test_tallied_grounding_rejects_rounds_above_max() -> None:
    with pytest.raises(ValidationError):
        TalliedGroundingConfig(
            mode="tallied_grounding",
            rounds=11,
            categories=[TalliedCategory(key="shapes", label="Find shapes", target_count=5)],
        )


def test_tallied_grounding_rejects_too_many_categories() -> None:
    with pytest.raises(ValidationError):
        TalliedGroundingConfig(
            mode="tallied_grounding",
            rounds=1,
            categories=[
                TalliedCategory(key=f"k{i}", label=f"L{i}", target_count=1) for i in range(13)
            ],
        )


def test_discriminator_keyed_payload_dispatches_to_right_model() -> None:
    """The union adapter picks the right subclass purely from ``mode``."""
    cfg = _ADAPTER.validate_python({"mode": "count_up"})
    assert type(cfg) is CountUpConfig


# -- Mindful-anchor validators ----------------------------------------------


def _mindful_anchor_payload(**overrides: object) -> dict[str, object]:
    """Minimal valid ``mindful_anchor`` config payload for negative-path tests."""
    payload: dict[str, object] = {
        "mode": "mindful_anchor",
        "instruction": "Mark when you have settled.",
        "min_duration_seconds": 0,
        "options": [],
        "require_option_choice": False,
    }
    payload.update(overrides)
    return payload


def test_mindful_anchor_rejects_duplicate_option_keys() -> None:
    """Duplicate ``key`` slugs are nonsense — the chooser can't disambiguate."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(
            _mindful_anchor_payload(
                options=[
                    {"key": "grass", "label": "Grass"},
                    {"key": "grass", "label": "Cool grass"},
                ],
            )
        )


def test_mindful_anchor_requires_options_when_choice_required() -> None:
    """``require_option_choice=True`` with an empty option list is contradictory."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(
            _mindful_anchor_payload(options=[], require_option_choice=True),
        )


def test_mindful_anchor_allows_no_options_when_choice_not_required() -> None:
    """An empty option list is fine when the chooser is optional."""
    cfg = _ADAPTER.validate_python(
        _mindful_anchor_payload(options=[], require_option_choice=False),
    )
    assert isinstance(cfg, MindfulAnchorConfig)
    assert cfg.options == []


def test_mindful_anchor_option_rejects_invalid_key_slug() -> None:
    """Option keys must match the documented slug regex (lowercase, snake-style)."""
    with pytest.raises(ValidationError):
        MindfulAnchorOption(key="Grass", label="Grass")


def test_mindful_anchor_rejects_empty_instruction() -> None:
    """An empty instruction string would leave the user with no prompt."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_mindful_anchor_payload(instruction=""))


def test_mindful_anchor_rejects_negative_duration_floor() -> None:
    """``min_duration_seconds`` is a soft floor but must still be non-negative."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_mindful_anchor_payload(min_duration_seconds=-1))


def test_mindful_anchor_rejects_extra_fields() -> None:
    """``extra="forbid"`` catches typos like ``minDurationSeconds``."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_mindful_anchor_payload(extra_junk="nope"))


# -- card_meditation config -------------------------------------------------


def _bundled_deck_payload(**overrides: object) -> dict[str, object]:
    """Minimal valid ``card_meditation`` config pointing at a bundled deck."""
    payload: dict[str, object] = {
        "mode": "card_meditation",
        "deck_id": "rws",
        "per_card_minutes": 7,
        "shuffle": True,
        "reveal_after_meditation": False,
        "hide_timer_during_meditation": True,
        "cards": None,
    }
    payload.update(overrides)
    return payload


def _custom_deck_payload(**overrides: object) -> dict[str, object]:
    """Minimal valid custom-deck ``card_meditation`` config (two phone photos)."""
    payload: dict[str, object] = {
        "mode": "card_meditation",
        "deck_id": CARD_MEDITATION_CUSTOM_DECK_ID,
        "per_card_minutes": 5,
        "shuffle": True,
        "reveal_after_meditation": True,
        "hide_timer_during_meditation": True,
        "cards": [
            {
                "name": "Mountain",
                "image_uri": "file:///var/.../IMG_0123.jpg",
                "symbolism": "Stillness.",
            },
            {"name": "River", "image_uri": "file:///var/.../IMG_0124.jpg", "symbolism": "Flow."},
        ],
    }
    payload.update(overrides)
    return payload


def test_card_meditation_bundled_deck_round_trip() -> None:
    """Bundled deck: ``cards`` is ``None`` because the frontend owns the canonical list."""
    cfg = _ADAPTER.validate_python(_bundled_deck_payload())
    assert isinstance(cfg, CardMeditationConfig)
    assert cfg.deck_id == "rws"
    assert cfg.per_card_minutes == 7
    assert cfg.cards is None


def test_card_meditation_custom_deck_round_trip() -> None:
    """Custom deck: ``cards`` carries the user-curated list inline."""
    cfg = _ADAPTER.validate_python(_custom_deck_payload())
    assert isinstance(cfg, CardMeditationConfig)
    assert cfg.deck_id == "custom"
    assert cfg.cards is not None
    assert [c.name for c in cfg.cards] == ["Mountain", "River"]


def test_card_meditation_custom_deck_requires_cards() -> None:
    """``deck_id="custom"`` with ``cards=None`` is contradictory and rejected."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_custom_deck_payload(cards=None))


def test_card_meditation_custom_deck_rejects_empty_cards_list() -> None:
    """``deck_id="custom"`` with an empty list is the same contradiction in disguise."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_custom_deck_payload(cards=[]))


def test_card_meditation_card_rejects_both_image_fields() -> None:
    """A card can carry a curated asset key *or* a client-local URI, never both."""
    with pytest.raises(ValidationError):
        CardMeditationCard(
            name="Confusing",
            image_asset_key="rws/major/00_fool",
            image_uri="file:///photos/IMG.jpg",
        )


def test_card_meditation_card_accepts_neither_image_field() -> None:
    """A text-only card (no images at all) is valid — its meaning rides on name + symbolism."""
    card = CardMeditationCard(name="Stillness", symbolism="Sit with it.")
    assert card.image_asset_key is None
    assert card.image_uri is None


def test_card_meditation_card_accepts_only_asset_key() -> None:
    """A bundled-deck card carries an opaque asset key the frontend resolves."""
    card = CardMeditationCard(name="The Fool", image_asset_key="rws/major/00_fool")
    assert card.image_asset_key == "rws/major/00_fool"
    assert card.image_uri is None


def test_card_meditation_rejects_invalid_deck_id_slug() -> None:
    """``deck_id`` must satisfy the snake-case slug regex (no uppercase, no leading digits)."""
    for bad in ("RWS", "1deck", "deck-id", "deck id"):
        with pytest.raises(ValidationError):
            _ADAPTER.validate_python(_bundled_deck_payload(deck_id=bad))


def test_card_meditation_rejects_empty_deck_id() -> None:
    """An empty ``deck_id`` cannot resolve to any bundled deck or the custom sentinel."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_bundled_deck_payload(deck_id=""))


def test_card_meditation_rejects_zero_per_card_minutes() -> None:
    """``per_card_minutes`` is a hard floor — a zero-minute card is meaningless."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_bundled_deck_payload(per_card_minutes=0))


def test_card_meditation_rejects_too_many_cards() -> None:
    """The cards-list cap guards against bloated payloads in a single config."""
    cards = [{"name": f"Card {i}"} for i in range(CARD_MEDITATION_CARDS_MAX + 1)]
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_custom_deck_payload(cards=cards))


def test_card_meditation_accepts_cards_at_ceiling() -> None:
    """The exact ceiling is a valid (inclusive) boundary — pins the off-by-one.

    Mirrors :func:`test_tallied_grounding_accepts_items_completed_at_ceiling`
    so the cards-list bound is locked at the inclusive edge rather than
    just rejecting overflow.
    """
    cards = [{"name": f"Card {i}"} for i in range(CARD_MEDITATION_CARDS_MAX)]
    cfg = _ADAPTER.validate_python(_custom_deck_payload(cards=cards))
    assert isinstance(cfg, CardMeditationConfig)
    assert cfg.cards is not None
    assert len(cfg.cards) == CARD_MEDITATION_CARDS_MAX


def test_card_meditation_rejects_extra_fields() -> None:
    """``extra="forbid"`` catches typos like ``perCardMinutes`` or ``deckId``."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_bundled_deck_payload(perCardMinutes=5))


def test_card_meditation_shuffle_false_round_trip() -> None:
    """``shuffle=False`` round-trips so curated decks can present cards in order."""
    cfg = _ADAPTER.validate_python(_bundled_deck_payload(shuffle=False))
    assert isinstance(cfg, CardMeditationConfig)
    assert cfg.shuffle is False


def test_card_meditation_does_not_disturb_tarot() -> None:
    """Adding ``card_meditation`` to the union must not change ``tarot`` dispatch."""
    cfg = _ADAPTER.validate_python(
        {
            "mode": "tarot",
            "deck": "major_arcana",
            "per_card_minutes": 5,
            "hide_timer_during_meditation": True,
        }
    )
    assert type(cfg) is TarotConfig


# -- card_meditation image_uri scheme allowlist ----------------------------


@pytest.mark.parametrize(
    "safe_uri",
    [
        "file:///var/mobile/IMG_0123.jpg",
        "content://media/external/images/media/1234",
        "ph://4D2D4E51-1FE2-4B7B-9F61-3C2D5E6F1A2B/L0/001",
        "asset://photos/IMG_0125.jpg",
    ],
)
def test_card_meditation_card_accepts_safe_image_uri_schemes(safe_uri: str) -> None:
    """The four mobile-local schemes round-trip cleanly through validation."""
    card = CardMeditationCard(name="Photo", image_uri=safe_uri)
    assert card.image_uri == safe_uri


@pytest.mark.parametrize(
    "unsafe_uri",
    [
        "http://attacker.com/beacon",
        "https://attacker.com/beacon",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "ftp://example.com/x",
        "vbscript:msgbox(1)",
        "/var/photos/IMG.jpg",  # missing scheme
        "file:/var/photos/IMG.jpg",  # missing double-slash
    ],
)
def test_card_meditation_card_rejects_unsafe_image_uri_schemes(unsafe_uri: str) -> None:
    """Network / script / data URIs are stored-XSS or SSRF staging vectors.

    The server never fetches ``image_uri``, but the value travels back to
    every client that reads the practice; allowing arbitrary schemes
    would let a malicious draft poison the catalog payload. The schema
    allowlist closes that vector at the boundary.
    """
    with pytest.raises(ValidationError):
        CardMeditationCard(name="Photo", image_uri=unsafe_uri)


# -- random_interval_bell config --------------------------------------------


def _random_interval_bell_payload(**overrides: object) -> dict[str, object]:
    """Minimal valid ``random_interval_bell`` config payload."""
    payload: dict[str, object] = {
        "mode": "random_interval_bell",
        "duration_minutes": 20,
        "min_interval_seconds": 30,
        "max_interval_seconds": 120,
    }
    payload.update(overrides)
    return payload


def test_random_interval_bell_round_trip() -> None:
    """The full payload round-trips and dispatches to the right subclass."""
    cfg = _ADAPTER.validate_python(
        _random_interval_bell_payload(
            bell_tone="tingsha",
            max_bells=12,
            start_bell=False,
            end_bell=False,
        )
    )
    assert isinstance(cfg, RandomIntervalBellConfig)
    assert cfg.min_interval_seconds == 30
    assert cfg.max_interval_seconds == 120
    assert cfg.bell_tone == "tingsha"
    assert cfg.max_bells == 12
    assert cfg.start_bell is False
    assert cfg.end_bell is False


def test_random_interval_bell_defaults() -> None:
    """The minimal payload defaults to the Tibetan bell, both bells on, no cap."""
    cfg = _ADAPTER.validate_python(_random_interval_bell_payload())
    assert isinstance(cfg, RandomIntervalBellConfig)
    assert cfg.bell_tone == "tibetan_bell"
    assert cfg.max_bells is None
    assert cfg.start_bell is True
    assert cfg.end_bell is True


def test_random_interval_bell_rejects_max_below_min() -> None:
    """``max_interval_seconds < min_interval_seconds`` is an empty range."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(
            _random_interval_bell_payload(min_interval_seconds=120, max_interval_seconds=60)
        )


def test_random_interval_bell_accepts_equal_min_and_max() -> None:
    """A degenerate but valid range — every gap is the same length (boundary)."""
    cfg = _ADAPTER.validate_python(
        _random_interval_bell_payload(min_interval_seconds=60, max_interval_seconds=60)
    )
    assert isinstance(cfg, RandomIntervalBellConfig)
    assert cfg.min_interval_seconds == cfg.max_interval_seconds == 60


def test_random_interval_bell_rejects_min_beyond_duration() -> None:
    """A ``min`` longer than the whole session means no bell could ever fire."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(
            _random_interval_bell_payload(
                duration_minutes=1,
                min_interval_seconds=120,
                max_interval_seconds=180,
            )
        )


def test_random_interval_bell_accepts_min_equal_to_duration() -> None:
    """``min`` exactly equal to the window fits one bell (inclusive boundary)."""
    cfg = _ADAPTER.validate_python(
        _random_interval_bell_payload(
            duration_minutes=1,
            min_interval_seconds=60,
            max_interval_seconds=60,
        )
    )
    assert isinstance(cfg, RandomIntervalBellConfig)
    assert cfg.min_interval_seconds == 60


def test_random_interval_bell_rejects_subfloor_min_interval() -> None:
    """``min_interval_seconds`` has a 5-second floor — tighter is not a cue."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_random_interval_bell_payload(min_interval_seconds=4))


def test_random_interval_bell_rejects_zero_max_bells() -> None:
    """``max_bells`` is an optional cap but, when set, must allow at least one."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_random_interval_bell_payload(max_bells=0))


def test_random_interval_bell_rejects_extra_fields() -> None:
    """``extra="forbid"`` catches typos like ``minIntervalSeconds``."""
    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(_random_interval_bell_payload(minIntervalSeconds=30))


def test_random_interval_bell_does_not_disturb_interval_bell() -> None:
    """Adding ``random_interval_bell`` to the union must not change dispatch."""
    cfg = _ADAPTER.validate_python(
        {
            "mode": "interval_bell",
            "duration_minutes": 20,
            "interval_minutes": 5,
            "bell_tone": "tibetan_bell",
        }
    )
    assert type(cfg) is IntervalBellConfig
