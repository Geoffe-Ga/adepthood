"""Tests for the practice preset seeder."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from models.practice import Practice
from schemas.practice_mode_config import (
    MeditationTimerConfig,
    MetronomeConfig,
    MindfulAnchorConfig,
    ModeConfigAdapter,
    SenseGroundingConfig,
    TalliedGroundingConfig,
)
from seed_practices import (
    CANONICAL_PRESET_PRACTICES,
    PRESET_PRACTICES,
    STAGE_TO_PRESET_NAME,
    seed_practices,
)
from seed_stages import stage_definitions

#: Total catalog presets the seeder inserts. Derived from the source list
#: so adding a preset never silently drifts these expectations — mirrors
#: the dynamic count in ``test_lifespan_seeding.py``.
_EXPECTED_PRESET_COUNT = len(PRESET_PRACTICES)
#: Stage number outside the canonical 1..10 range. Used by the
#: name-collision test to plant a user submission that the seeder must
#: ignore — the bare ``Practice`` model has no FK or range check on
#: ``stage_number``, so any out-of-range integer works.
_OUT_OF_RANGE_STAGE = 999
_SENSE_ORDER: tuple[tuple[str, int], ...] = (
    ("sight", 5),
    ("touch", 4),
    ("hearing", 3),
    ("smell", 2),
    ("taste", 1),
)


# -- Seeder behaviour -------------------------------------------------------


@pytest.mark.asyncio
async def test_seed_practices_inserts_all(db_session: AsyncSession) -> None:
    """Empty DB → every preset is inserted; the function returns the count."""
    inserted = await seed_practices(db_session)
    assert inserted == _EXPECTED_PRESET_COUNT

    rows = (await db_session.execute(select(Practice))).scalars().all()
    assert len(rows) == _EXPECTED_PRESET_COUNT


@pytest.mark.asyncio
async def test_seed_practices_idempotent(db_session: AsyncSession) -> None:
    """Re-running on a populated DB inserts nothing and returns 0."""
    first = await seed_practices(db_session)
    second = await seed_practices(db_session)
    assert first == _EXPECTED_PRESET_COUNT
    assert second == 0

    rows = (await db_session.execute(select(Practice))).scalars().all()
    assert len(rows) == _EXPECTED_PRESET_COUNT


@pytest.mark.asyncio
async def test_preset_unique_index_rejects_duplicate_seed_insert(
    db_session: AsyncSession,
) -> None:
    """The partial unique index closes the seeder race.

    Without the index, two concurrent ``lifespan`` runs can each pass the
    existence SELECT before either commits, double-inserting every preset.
    This test simulates the race by attempting two raw INSERTs of the same
    preset row and verifies the DB rejects the second with ``IntegrityError``.
    """
    first = Practice(**PRESET_PRACTICES[0])
    db_session.add(first)
    await db_session.commit()

    # Same (stage_number, name) with submitted_by_user_id IS NULL — must fail.
    dupe = Practice(**PRESET_PRACTICES[0])
    db_session.add(dupe)
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


@pytest.mark.asyncio
async def test_preset_unique_index_is_case_and_whitespace_insensitive(
    db_session: AsyncSession,
) -> None:
    """``lower(trim(name))`` collapses "5-4-3-2-1 grounding" / "  5-4-3-2-1 Grounding"."""
    first = Practice(**PRESET_PRACTICES[0])
    db_session.add(first)
    await db_session.commit()

    raw_name = PRESET_PRACTICES[0]["name"]
    skewed = Practice(
        **{
            **PRESET_PRACTICES[0],
            "name": f"  {raw_name.upper()}  ",
        }
    )
    db_session.add(skewed)
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


@pytest.mark.asyncio
async def test_preset_unique_index_allows_user_submission_with_same_name(
    db_session: AsyncSession,
) -> None:
    """The partial ``WHERE submitted_by_user_id IS NULL`` clause exempts user submissions.

    A user submitting their own practice with the same display name as a
    preset is a legitimate scenario the index must NOT reject.
    """
    preset = Practice(**PRESET_PRACTICES[0])
    db_session.add(preset)
    await db_session.commit()

    # Carry a synthetic user id. The model declares a FK to ``user.id`` but
    # SQLite's FK enforcement is off by default in tests; the relevant
    # contract here is that any non-null value falls outside the partial
    # index's ``WHERE submitted_by_user_id IS NULL`` predicate.
    user_submission = Practice(
        **{**PRESET_PRACTICES[0], "submitted_by_user_id": 12_345, "approved": False}
    )
    db_session.add(user_submission)
    await db_session.commit()  # MUST NOT raise


@pytest.mark.asyncio
async def test_seed_practices_skips_already_seeded_preset(
    db_session: AsyncSession,
) -> None:
    """A pre-seeded preset is skipped by the existence-check pre-pass.

    This is the idempotency path the seeder is designed around: if any
    preset is already in the DB, the SELECT in ``_existing_preset_keys``
    finds it, ``seed_practices`` doesn't try to insert it, and only the
    missing rows land.
    """
    db_session.add(Practice(**PRESET_PRACTICES[0]))
    await db_session.commit()

    inserted = await seed_practices(db_session)
    assert inserted == _EXPECTED_PRESET_COUNT - 1


@pytest.mark.asyncio
async def test_seed_practices_race_loser_returns_zero(
    db_session: AsyncSession,
) -> None:
    """The actual race-loser path: SELECT misses, COMMIT loses the race.

    Reproduces the production scenario by patching ``_existing_preset_keys``
    to return an empty set — the seeder then stages every preset for insert,
    but the row(s) the "race-winner" peer already committed make the unique
    index fire on commit. ``_commit_or_yield_to_race_winner`` catches the
    ``IntegrityError``, rolls back, and returns 0.

    This is the only test that actually exercises the ``except IntegrityError``
    branch — the previous ``test_seed_practices_skips_already_seeded_preset``
    short-circuits before reaching it via the pre-pass.
    """
    # Simulate the race-winner peer's commit landing first.
    for definition in PRESET_PRACTICES:
        db_session.add(Practice(**definition))
    await db_session.commit()

    # Patch the existence check to claim the table is empty so the seeder
    # actually attempts every insert — the DB unique index is the only
    # arbiter, just like the production race.
    with patch("seed_practices._existing_preset_keys", new=AsyncMock(return_value=set())):
        result = await seed_practices(db_session)

    assert result == 0
    # The original 10 rows are still the only ones in the DB — no duplicate
    # leaked past the rollback.
    rows = (await db_session.execute(select(Practice))).scalars().all()
    assert len(rows) == _EXPECTED_PRESET_COUNT


@pytest.mark.asyncio
async def test_seed_practices_does_not_collide_with_user_named_practice(
    db_session: AsyncSession,
) -> None:
    """User row with a colliding name on a different stage doesn't block seeder.

    The seeder's match key is ``(stage_number, name)``, not ``name`` alone,
    so a user-submitted practice on stage 999 with the same display name
    as the stage 1 preset must not suppress the stage 1 insert.
    """
    fake = Practice(
        stage_number=_OUT_OF_RANGE_STAGE,
        name=PRESET_PRACTICES[0]["name"],
        description="user submission",
        instructions="user instructions",
        default_duration_minutes=5,
        approved=True,
        mode="meditation_timer",
        mode_config={
            "mode": "meditation_timer",
            "duration_minutes": 5,
            "start_bell": True,
            "halfway_bell": False,
            "end_bell": True,
        },
    )
    db_session.add(fake)
    await db_session.commit()

    inserted = await seed_practices(db_session)
    assert inserted == _EXPECTED_PRESET_COUNT


async def _seed_and_fetch(db_session: AsyncSession, name: str) -> Practice:
    """Run the seeder, then return the single ``Practice`` row named ``name``."""
    await seed_practices(db_session)
    result = await db_session.execute(select(Practice).where(Practice.name == name))
    return result.scalars().one()


@pytest.mark.asyncio
async def test_touch_grass_preset_seeds(db_session: AsyncSession) -> None:
    """Touch Grass seeds as a stage-1 mindful_anchor preset with 4 anchor options."""
    row = await _seed_and_fetch(db_session, "Touch Grass")

    assert row.stage_number == 1
    assert row.mode == "mindful_anchor"
    assert row.description
    assert row.instructions

    cfg = MindfulAnchorConfig.model_validate(row.mode_config)
    assert [opt.key for opt in cfg.options] == ["grass", "soil", "sand", "stone"]
    assert cfg.require_option_choice is True
    assert cfg.min_duration_seconds == 120
    assert all(opt.description for opt in cfg.options)


@pytest.mark.asyncio
async def test_mindful_eating_preset_seeds(db_session: AsyncSession) -> None:
    """Mindful Eating seeds as a mindful_anchor preset with 5 options and a 180s floor."""
    row = await _seed_and_fetch(db_session, "Mindful Eating")

    assert row.stage_number == 1
    assert row.mode == "mindful_anchor"

    cfg = MindfulAnchorConfig.model_validate(row.mode_config)
    assert [opt.key for opt in cfg.options] == [
        "nuts_seeds",
        "root_vegetable",
        "whole_grain",
        "dark_chocolate",
        "fresh_fruit",
    ]
    assert cfg.instruction.strip() != ""
    assert cfg.min_duration_seconds == 180
    assert cfg.require_option_choice is True


@pytest.mark.asyncio
async def test_find_shapes_preset_seeds(db_session: AsyncSession) -> None:
    """Find Shapes seeds at stage 1 as a three-round, three-shape tally."""
    row = await _seed_and_fetch(db_session, "Find Shapes")

    assert row.stage_number == 1
    assert row.mode == "tallied_grounding"
    assert row.description
    assert row.instructions

    cfg = TalliedGroundingConfig.model_validate(row.mode_config)
    assert cfg.rounds == 3
    assert [c.key for c in cfg.categories] == ["squares", "triangles", "circles"]
    assert len(cfg.categories) == 3
    assert all(c.target_count == 3 for c in cfg.categories)


@pytest.mark.asyncio
async def test_find_colors_preset_seeds(db_session: AsyncSession) -> None:
    """Find Colors seeds at stage 1 with one tally per rainbow colour."""
    row = await _seed_and_fetch(db_session, "Find Colors")

    assert row.stage_number == 1
    assert row.mode == "tallied_grounding"
    assert row.description
    assert row.instructions

    cfg = TalliedGroundingConfig.model_validate(row.mode_config)
    assert cfg.rounds == 3
    assert [c.key for c in cfg.categories] == [
        "red",
        "orange",
        "yellow",
        "green",
        "blue",
        "indigo",
        "violet",
    ]
    assert len(cfg.categories) == 7
    assert all(c.target_count == 1 for c in cfg.categories)


#: ``(name, duration_minutes, halfway_bell)`` rows for each stage-1 BEIGE
#: alternative — drives :func:`test_beige_alternative_preset_seeds`.
_BEIGE_ALTERNATIVE_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Crystal Charging", 5, False),
    ("Tense and Release", 5, True),
    ("Contact Points", 5, False),
    ("Box Breathing", 5, True),
    ("Toe Wiggling", 3, False),
    ("Body Scan", 5, True),
    ("Progressive Muscle Relaxation", 10, True),
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _BEIGE_ALTERNATIVE_SPECS)
@pytest.mark.asyncio
async def test_beige_alternative_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each BEIGE stage-1 alternative seeds as a meditation_timer with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 1
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


#: ``(name, duration_minutes, halfway_bell)`` rows for each stage-2 PURPLE
#: alternative — drives :func:`test_purple_alternative_preset_seeds`.
_PURPLE_ALTERNATIVE_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Traffic Lights", 5, False),
    ("I Ching Toss", 10, True),
    ("Bibliomancy", 5, False),
    ("Synchronicity Sweep", 5, False),
    ("Trataka Candle Gazing", 10, True),
    ("Dream Recollection", 10, True),
    ("Archetypal Mantra", 10, True),
    ("Totem Meditation", 5, False),
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _PURPLE_ALTERNATIVE_SPECS)
@pytest.mark.asyncio
async def test_purple_alternative_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each PURPLE stage-2 alternative seeds as a meditation_timer with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 2
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


#: ``(name, duration_minutes, halfway_bell)`` rows for each stage-3 RED
#: alternative — drives :func:`test_red_alternative_preset_seeds`.
_RED_ALTERNATIVE_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Hand Energy Sensing", 5, False),
    ("Windhorse Breathwork", 10, True),
    ("Water Charging", 5, False),
    ("Mini TED Talk", 10, False),
    ("Power Posture", 10, False),
    ("Mountain Pose Sit", 10, False),
    ("Fire Gazing", 10, True),
    ("Warrior Stillness", 10, False),
    ("Red Sphere Visualization", 10, True),
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _RED_ALTERNATIVE_SPECS)
@pytest.mark.asyncio
async def test_red_alternative_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each RED stage-3 alternative seeds as a meditation_timer with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 3
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


#: ``(name, duration_minutes, halfway_bell)`` rows for each stage-4 BLUE
#: alternative — drives :func:`test_blue_alternative_preset_seeds`.
_BLUE_ALTERNATIVE_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Tonglen", 15, True),
    ("I Am Love Through", 15, True),
    ("Heart Centered Breath", 15, True),
    ("Animist Gratitude", 10, False),
    ("Hug Visualization", 10, False),
    ("Relational Gratitude", 15, True),
    ("Blessing Strangers", 10, False),
    ("Heart Imagery", 15, True),
    ("Just Like Me", 15, True),
    ("Ancestral Connection", 15, True),
    # Re-homed from stage 3 RED at PR review request — see seed_practices.py.
    ("Love to Past Selves", 15, True),
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _BLUE_ALTERNATIVE_SPECS)
@pytest.mark.asyncio
async def test_blue_alternative_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each BLUE stage-4 alternative seeds as a meditation_timer with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 4
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


#: ``(name, duration_minutes, halfway_bell)`` rows for each stage-5 ORANGE
#: alternative — drives :func:`test_orange_alternative_preset_seeds`.
_ORANGE_ALTERNATIVE_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Kapalabhati Skull Shining", 15, True),
    ("Middle Pillar", 20, True),
    ("Sigil Dhyana", 20, True),
    ("Reality Selection Visualization", 20, True),
    ("Single Instrument Listening", 20, False),
    ("Chanting or Kirtan", 20, False),
    ("Breath of Fire + Silence", 20, True),
    ("Lion's Breath", 10, False),
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _ORANGE_ALTERNATIVE_SPECS)
@pytest.mark.asyncio
async def test_orange_alternative_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each ORANGE stage-5 alternative seeds as a meditation_timer with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 5
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


#: ``(name, duration_minutes, halfway_bell)`` rows for each meditation_timer
#: stage-6 GREEN alternative — drives :func:`test_green_timer_preset_seeds`.
_GREEN_TIMER_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Chair Work", 30, True),
    ("Wording Through It", 30, True),
    ("Wilber 3-2-1", 30, True),
    ("Emotion Transmutation", 30, True),
    ("Pain Body Meditation", 30, True),
    ("REACH Inward", 30, True),
)

#: Open-ended count_up stage-6 GREEN alternatives —
#: drives :func:`test_green_count_up_preset_seeds`.
_GREEN_COUNT_UP_NAMES: tuple[str, ...] = (
    "Letter to the Repressed Self",
    "Shadow Drawing",
    "Journaling",
)

#: What the journal's writing timer opens at
#: (``frontend/src/features/Journal/writingSession.ts::DEFAULT_WRITING_MINUTES``).
#: The Journaling preset carries the same number so a writer who keeps a
#: default session as a practice does not find it described as some other
#: length.
_WRITING_TIMER_DEFAULT_MINUTES = 20

#: All GREEN alternative names — used by the idempotency sweep below.
_GREEN_ALTERNATIVE_NAMES: tuple[str, ...] = (
    *(name for name, _, _ in _GREEN_TIMER_SPECS),
    *_GREEN_COUNT_UP_NAMES,
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _GREEN_TIMER_SPECS)
@pytest.mark.asyncio
async def test_green_timer_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each timer-mode GREEN stage-6 alternative seeds with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 6
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


@pytest.mark.parametrize("name", _GREEN_COUNT_UP_NAMES)
@pytest.mark.asyncio
async def test_green_count_up_preset_seeds(db_session: AsyncSession, name: str) -> None:
    """Each open-ended GREEN stage-6 alternative seeds as a count_up preset."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 6
    assert row.mode == "count_up"
    assert row.description
    assert row.instructions
    assert row.mode_config["soft_cap_minutes"] is None


@pytest.mark.asyncio
async def test_journaling_preset_is_the_writing_timer_at_green(db_session: AsyncSession) -> None:
    """``Journaling`` is a shared catalog row at Green, timed like the writer's page.

    Pinned separately from the sweep above because three of its fields are
    load-bearing for the journal's "keep this as a practice" offer rather than
    for the catalog: it must sit at stage 6 so the offer's Green default has
    something to select, it must be a **catalog** row (no submitter) so every
    writer selects the same one, and its nominal length must be the length the
    writing timer opens at. Nothing here adds a mode — ``count_up`` already
    describes a session whose elapsed time is the quantity that matters.
    """
    row = await _seed_and_fetch(db_session, "Journaling")

    assert row.stage_number == 6
    assert row.mode == "count_up"
    assert row.submitted_by_user_id is None
    assert row.approved is True
    assert row.default_duration_minutes == _WRITING_TIMER_DEFAULT_MINUTES


#: ``(name, duration_minutes, halfway_bell)`` rows for each meditation_timer
#: stage-8 TEAL alternative — drives :func:`test_teal_timer_preset_seeds`.
_TEAL_TIMER_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Clairaudient Listening", 20, True),
    ("Active Imagination Dialogue", 30, True),
    ("Aura Scanning", 15, False),
    ("Sangha Field Tuning", 15, False),
    ("Reflective Tarot Draw", 5, False),
    ("Sacred Pause", 5, False),
)

#: Open-ended count_up stage-8 TEAL alternatives —
#: drives :func:`test_teal_count_up_preset_seeds`.
_TEAL_COUNT_UP_NAMES: tuple[str, ...] = (
    "Channeling Writing",
    "Freedom Log",
    "Hierarchical Re-Feeling",
)

#: The vendored course markdown the alternatives are drawn from.
_CONTENT_DIR = Path(__file__).resolve().parents[1] / "content" / "markdown"

#: All TEAL alternative names — used by the idempotency sweep below.
_TEAL_ALTERNATIVE_NAMES: tuple[str, ...] = (
    *(name for name, _, _ in _TEAL_TIMER_SPECS),
    *_TEAL_COUNT_UP_NAMES,
)


@pytest.mark.parametrize(("name", "duration_minutes", "halfway_bell"), _TEAL_TIMER_SPECS)
@pytest.mark.asyncio
async def test_teal_timer_preset_seeds(
    db_session: AsyncSession,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each timer-mode TEAL stage-8 alternative seeds with the spec's duration."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 8
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


@pytest.mark.parametrize("name", _TEAL_COUNT_UP_NAMES)
@pytest.mark.asyncio
async def test_teal_count_up_preset_seeds(db_session: AsyncSession, name: str) -> None:
    """Each open-ended TEAL stage-8 alternative seeds as a count_up preset."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == 8
    assert row.mode == "count_up"
    assert row.description
    assert row.instructions
    assert row.mode_config["soft_cap_minutes"] is None


#: The course's own alternatives chapter for each stage that has one, keyed by
#: stage number. Every seeded alternative on these stages must be named in its
#: chapter — the catalog may only offer what the course itself prescribes.
_ALTERNATIVES_CHAPTERS: dict[int, Path] = {
    7: _CONTENT_DIR / "07-yellow" / "10-alternatives-for-yellow-practice.md",
    9: _CONTENT_DIR / "09-ultraviolet" / "07-alternatives-for-ultraviolet-practice.md",
}

#: Stage-7 YELLOW alternatives (yellow-10), all 45-minute timers with no
#: halfway bell — drives :func:`test_course_alternative_timer_preset_seeds`.
_YELLOW_TIMER_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Walking Meditation", 45, False),
    ("Yoga Practice", 45, False),
    ("Free-Writing", 45, False),
    ("Subtle Energy Scanning", 45, False),
    ("Chanting / Kirtan", 45, False),
    ("Noting Practice", 45, False),
)

#: Stage-9 ULTRAVIOLET alternatives (ultraviolet-7), all 45-minute timers.
_ULTRAVIOLET_TIMER_SPECS: tuple[tuple[str, float, bool], ...] = (
    ("Vipassana Noting", 45, False),
    ("Metta Jhanas", 45, False),
    ("Kasina Practice", 45, False),
    ("Body Scanning for Jhana", 45, False),
    ("Mantra Repetition", 45, False),
    ("Channeling Writing (45 min)", 45, False),
)

_COURSE_ALTERNATIVE_TIMER_CASES: tuple[tuple[int, str, float, bool], ...] = (
    *((7, *spec) for spec in _YELLOW_TIMER_SPECS),
    *((9, *spec) for spec in _ULTRAVIOLET_TIMER_SPECS),
)


@pytest.mark.parametrize(
    ("stage_number", "name", "duration_minutes", "halfway_bell"), _COURSE_ALTERNATIVE_TIMER_CASES
)
@pytest.mark.asyncio
async def test_course_alternative_timer_preset_seeds(
    db_session: AsyncSession,
    stage_number: int,
    name: str,
    duration_minutes: float,
    halfway_bell: bool,
) -> None:
    """Each stage-7 / stage-9 course alternative seeds as its chapter's 45-minute timer."""
    row = await _seed_and_fetch(db_session, name)

    assert row.stage_number == stage_number
    assert row.mode == "meditation_timer"
    assert row.description
    assert row.instructions
    assert row.default_duration_minutes == duration_minutes

    cfg = MeditationTimerConfig.model_validate(row.mode_config)
    assert cfg.duration_minutes == duration_minutes
    assert cfg.halfway_bell is halfway_bell
    assert cfg.start_bell is True
    assert cfg.end_bell is True


@pytest.mark.parametrize(("stage_number", "chapter"), sorted(_ALTERNATIVES_CHAPTERS.items()))
def test_seeded_alternatives_are_named_in_their_course_chapter(
    stage_number: int, chapter: Path
) -> None:
    """Every alternative on a stage with an alternatives chapter is one the chapter lists.

    Guards against inventing practice content: a preset name absent from the
    chapter's text fails here, as does a chapter that has gone missing.
    """
    text = chapter.read_text(encoding="utf-8")
    canonical = set(STAGE_TO_PRESET_NAME.values())
    alternatives = [
        p["name"]
        for p in PRESET_PRACTICES
        if p["stage_number"] == stage_number and p["name"] not in canonical
    ]
    assert alternatives, f"stage {stage_number} seeds no alternatives from {chapter.name}"
    for name in alternatives:
        assert f"**{name}" in text or f". {name}" in text, (
            f"stage {stage_number} alternative {name!r} is not listed in {chapter.name}"
        )


def test_clear_light_offers_no_invented_alternatives() -> None:
    """Stage 10 has no alternatives chapter, so it seeds only its canonical preset.

    When the course gains a Clear Light alternatives chapter, add it to
    :data:`_ALTERNATIVES_CHAPTERS` and seed what it lists.
    """
    chapters = sorted((_CONTENT_DIR / "10-clearlight").glob("*alternative*"))
    assert chapters == []
    assert [p["name"] for p in PRESET_PRACTICES if p["stage_number"] == 10] == [
        STAGE_TO_PRESET_NAME[10]
    ]


@pytest.mark.asyncio
async def test_seed_is_idempotent_with_new_presets(db_session: AsyncSession) -> None:
    """Re-running the seeder leaves exactly one row for each alternative preset."""
    first = await seed_practices(db_session)
    second = await seed_practices(db_session)
    assert first == _EXPECTED_PRESET_COUNT
    assert second == 0

    alternative_names = (
        "Touch Grass",
        "Mindful Eating",
        "Find Shapes",
        "Find Colors",
        *(name for name, _, _ in _BEIGE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _PURPLE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _RED_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _BLUE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _ORANGE_ALTERNATIVE_SPECS),
        *_GREEN_ALTERNATIVE_NAMES,
        *_TEAL_ALTERNATIVE_NAMES,
        *(name for _, name, _, _ in _COURSE_ALTERNATIVE_TIMER_CASES),
    )
    for name in alternative_names:
        result = await db_session.execute(select(Practice).where(Practice.name == name))
        assert len(result.scalars().all()) == 1


# -- Preset data validation -------------------------------------------------


def test_canonical_presets_match_stage_total() -> None:
    """Exactly one canonical preset per CourseStage row.

    The full :data:`PRESET_PRACTICES` list is larger than the stage count
    because a stage may carry alternative presets alongside its canonical
    one; the canonical subset stays 1:1 with the stages.
    """
    assert len(CANONICAL_PRESET_PRACTICES) == len(stage_definitions())
    assert len(PRESET_PRACTICES) > len(CANONICAL_PRESET_PRACTICES)


def test_canonical_presets_cover_each_stage_once() -> None:
    """Stage numbers 1..10 appear exactly once across the canonical presets."""
    seen = sorted(p["stage_number"] for p in CANONICAL_PRESET_PRACTICES)
    assert seen == list(range(1, len(stage_definitions()) + 1))


def test_every_preset_sits_on_a_known_stage() -> None:
    """Every preset — canonical or alternative — lands on a defined stage."""
    valid_stages = set(range(1, len(stage_definitions()) + 1))
    for preset in PRESET_PRACTICES:
        assert preset["stage_number"] in valid_stages


def test_every_preset_mode_config_is_valid() -> None:
    """Each preset round-trips through the ModeConfig discriminated union."""
    for preset in PRESET_PRACTICES:
        cfg_payload = {**preset["mode_config"]}
        cfg = ModeConfigAdapter.validate_python(cfg_payload)
        assert cfg.mode == preset["mode"], (
            f"stage {preset['stage_number']}: parent mode {preset['mode']} "
            f"!= mode_config.mode {cfg.mode}"
        )


def test_every_preset_is_approved_and_unsubmitted() -> None:
    """Presets are catalog rows, not user submissions."""
    for preset in PRESET_PRACTICES:
        assert preset["approved"] is True
        assert preset["submitted_by_user_id"] is None


# -- Per-mode spec checks ---------------------------------------------------


def test_sense_grounding_preset_has_5_4_3_2_1_prompts() -> None:
    """Stage 1's preset implements the 5-4-3-2-1 grounding technique.

    Asserts the sense order from ``_SENSE_ORDER`` and that each label
    contains the expected count token. Pure substring check (no
    ``int()`` parse) so a wording drift fails on a clear assertion
    rather than a silent ``ValueError``.
    """
    preset = next(p for p in PRESET_PRACTICES if p["stage_number"] == 1)
    cfg = SenseGroundingConfig.model_validate(preset["mode_config"])

    assert [p.sense for p in cfg.prompts] == [sense for sense, _ in _SENSE_ORDER]
    for prompt, (_, expected_count) in zip(cfg.prompts, _SENSE_ORDER, strict=True):
        # Match " <count> " (surrounded by whitespace) so "10" wouldn't
        # accidentally satisfy a check for "1".
        assert f" {expected_count} " in f" {prompt.label} ", (
            f"prompt {prompt.label!r} is missing the expected count {expected_count}"
        )


def test_shadow_work_preset_uses_exact_metronome_config() -> None:
    """Stage 6's preset pins the metronome BPM, duration, and halfway bell.

    Exact-value assertions (not range checks) so a mutation that bumps
    BPM 60→200 or duration 30→1 fails loudly — the schema-range checks
    in ``test_every_preset_mode_config_is_valid`` already cover the
    "within bounds" property.
    """
    preset = next(p for p in PRESET_PRACTICES if p["stage_number"] == 6)
    cfg = MetronomeConfig.model_validate(preset["mode_config"])
    assert cfg.bpm == 60
    assert cfg.timer.duration_minutes == 30
    assert cfg.timer.halfway_bell is True


def test_stage_to_preset_name_map_matches_canonical_presets() -> None:
    """``STAGE_TO_PRESET_NAME`` is the canonical-preset table ritual-05 imports."""
    expected = {p["stage_number"]: p["name"] for p in CANONICAL_PRESET_PRACTICES}
    assert expected == STAGE_TO_PRESET_NAME


def test_alternative_presets_never_shadow_the_canonical_pointer() -> None:
    """Stage-1 alternatives sit on the catalog but never become its canonical preset.

    They are seeded into the catalog (so the chooser can offer them) yet
    excluded from ``STAGE_TO_PRESET_NAME`` so the frequency-banner endpoint
    keeps resolving stage 1 to the canonical 5-4-3-2-1 grounding preset.
    """
    alternative_names = {"Touch Grass", "Mindful Eating", "Find Shapes", "Find Colors"}
    all_names = {p["name"] for p in PRESET_PRACTICES}
    canonical_names = {p["name"] for p in CANONICAL_PRESET_PRACTICES}
    assert alternative_names <= all_names
    assert alternative_names.isdisjoint(canonical_names)
    assert alternative_names.isdisjoint(STAGE_TO_PRESET_NAME.values())
    assert STAGE_TO_PRESET_NAME[1] == "5-4-3-2-1 grounding"


#: Full catalog size, hardcoded independent of source so an ADDED preset
#: (not just a dropped or mutated one) trips this test.
_TOTAL_PRESET_COUNT = 87
#: One canonical preset per course stage.
_CANONICAL_PRESET_COUNT = 10

#: The 10 canonical preset names, hardcoded by stage 1..10.
_CANONICAL_PRESET_NAMES: tuple[str, ...] = (
    "5-4-3-2-1 grounding",
    "Tarot meditation",
    "Belly breathing",
    "Metta",
    "Wim Hof method",
    "Shadow work",
    "Blissy meditation",
    "Dog Walkin' Shamanism",
    "Concentration practice",
    "Insight practice",
)

#: The 4 stage-1 non-timer alternative preset names.
_STAGE_1_NON_TIMER_ALTERNATIVE_NAMES: tuple[str, ...] = (
    "Touch Grass",
    "Mindful Eating",
    "Find Shapes",
    "Find Colors",
)

#: Every preset name the seeder is expected to insert, assembled from
#: hardcoded names plus the ``*_SPECS`` tables already declared above — a
#: closed-world set independent of ``PRESET_PRACTICES`` itself.
_ALL_EXPECTED_PRESET_NAMES: frozenset[str] = frozenset(
    {
        *_CANONICAL_PRESET_NAMES,
        *_STAGE_1_NON_TIMER_ALTERNATIVE_NAMES,
        *(name for name, _, _ in _BEIGE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _PURPLE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _RED_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _BLUE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _ORANGE_ALTERNATIVE_SPECS),
        *(name for name, _, _ in _GREEN_TIMER_SPECS),
        *_GREEN_COUNT_UP_NAMES,
        *(name for name, _, _ in _TEAL_TIMER_SPECS),
        *_TEAL_COUNT_UP_NAMES,
        *(name for name, _, _ in _YELLOW_TIMER_SPECS),
        *(name for name, _, _ in _ULTRAVIOLET_TIMER_SPECS),
    }
)


def test_preset_catalog_has_no_spuriously_added_names() -> None:
    """Order-independent completeness pin: catalog names equal a hardcoded closed set.

    ``_EXPECTED_PRESET_COUNT`` above is derived from ``PRESET_PRACTICES``
    itself, so it can't catch a spuriously *added* preset — only a dropped
    or mutated one. This set is hardcoded independent of the source module,
    so a new row not covered by any existing spec table trips this
    assertion even though every other test in this file still passes.
    """
    assert len(_ALL_EXPECTED_PRESET_NAMES) == _TOTAL_PRESET_COUNT
    assert {p["name"] for p in PRESET_PRACTICES} == _ALL_EXPECTED_PRESET_NAMES
    assert len(PRESET_PRACTICES) == _TOTAL_PRESET_COUNT
    assert len(CANONICAL_PRESET_PRACTICES) == _CANONICAL_PRESET_COUNT


#: What the Course's own chapter (orange-8) says before the breathing starts.
_WIM_HOF_CHAPTER = "05-orange/08-step-one-create-your-sacred-laboratory-2-minutes.md"
_WIM_HOF_CAUSE = "can cause lightheadedness, tingling in the extremities, or—rarely—temporary loss"
_WIM_HOF_WARNING = (
    "For this reason, you must NOT practice in water, while standing, or anywhere "
    "you could injure yourself if you lose consciousness."
)
_LIGHTHEADED_LINE = (
    "Ease off and breathe normally if you feel lightheaded; resume only when it passes."
)


def test_wim_hof_preset_carries_the_course_safety_warning() -> None:
    """The one preset with breath-holds warns first, in the Course's own words (#3072).

    Pinned against the served chapter as well as the preset, so an upstream
    rewording of the warning shows up here instead of leaving two versions.
    """
    chapter = Path(__file__).parent.parent / "content" / "markdown" / _WIM_HOF_CHAPTER
    course = chapter.read_text(encoding="utf-8")
    instructions = next(
        preset["instructions"] for preset in PRESET_PRACTICES if preset["name"] == "Wim Hof method"
    )
    for sentence in (_WIM_HOF_CAUSE, _WIM_HOF_WARNING):
        assert sentence in course
        assert sentence in instructions
    # A warning read after the breaths have started is a warning read too late.
    assert instructions.index(_WIM_HOF_WARNING) < instructions.index("Take 30-40 deep")
    assert _LIGHTHEADED_LINE in instructions


def test_fast_breathing_presets_all_say_when_to_ease_off() -> None:
    """Every fast-breathing preset tells the person to stop when lightheaded."""
    fast_breathing = {
        "Wim Hof method",
        "Windhorse Breathwork",
        "Breath of Fire + Silence",
        "Kapalabhati Skull Shining",
        "Lion's Breath",
    }
    copy = {preset["name"]: preset["instructions"] for preset in PRESET_PRACTICES}
    silent = {
        name
        for name in fast_breathing
        if "breathe normally if you feel lightheaded" not in copy[name]
    }
    assert silent == set()
