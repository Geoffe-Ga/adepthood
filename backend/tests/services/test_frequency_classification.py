"""Tests for :mod:`services.frequency_classification`.

The load-bearing test is the INTIMATE refusal, written so it fails if a
provider call is even *attempted*: the fake raises rather than returns, so a
refactor that moved the guard below request construction cannot pass by
returning something plausible. A test asserting only the exception type would
still pass after the content had been assembled into a payload.

Everything else is about degrading rather than raising -- classification
enriches a corpus and must never be why a user's write fails -- and about
refusing to absorb a vocabulary the ontology does not contain.
"""

from __future__ import annotations

import asyncio
import json
import logging
import pathlib
import time
from types import SimpleNamespace

import pytest

from curriculum import stage_curriculum
from curriculum.stage_correspondence import stage_correspondence
from domain.frequencies import (
    FREQUENCY_COLORS,
    FREQUENCY_NAMES,
    Frequency,
    frequency_for_color,
    frequency_table,
)
from models.journal_entry import JournalClassification
from services import frequency_classification as fc
from services.botmason import LLMCreditExhaustedError, LLMProviderError
from services.reflection_boundary import AppProviderRefusedError, ReflectionBoundary

_EXPECTED_FREQUENCY_COUNT = 10

# A syntactically-valid but entirely synthetic BYOK key. Named once so the
# allowlist pragma lives in one place rather than on every line that mentions it.
_FAKE_BYOK_KEY = "sk-ant-fake"  # pragma: allowlist secret

# A reply the parser accepts, naming one position on the ontology.
_WELL_FORMED_REPLY = '{"weights": {"F1": 0.7}, "overall_confidence": 0.8}'

# The tier that does reach a provider, so a test about the call itself does not
# also have to be about the INTIMATE refusal.
_ORDINARY_TIER = JournalClassification.PERSONAL

# A provider that answers only after longer than anybody waits, standing in for
# ``services.botmason``'s full retry ladder -- a per-attempt timeout of 30s,
# tried three times, with 1s and 2s of backoff between -- shortened only so a
# failing run reports in seconds instead of minutes.
_A_HANG_NOBODY_WAITS_OUT = 6.0

# The bound such a caller sets, and what the call may then actually take.
# Generous against the ~0s it should cost, so a loaded machine cannot fail it,
# and far below the hang, so waiting the provider out cannot pass it.
_A_MOMENT = 0.05
_PATIENCE = 3.0


def _patch_provider(monkeypatch: pytest.MonkeyPatch, text: str) -> list[dict[str, object]]:
    """Route ``generate_response`` to a fake, returning the recorded calls."""
    calls: list[dict[str, object]] = []

    async def fake(**kwargs: object) -> SimpleNamespace:
        calls.append(kwargs)
        return SimpleNamespace(text=text)

    monkeypatch.setattr(fc, "generate_response", fake)
    return calls


def _forbid_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make any provider call an outright test failure."""

    async def explode(**kwargs: object) -> SimpleNamespace:
        msg = f"a provider call was made when none was permitted: {sorted(kwargs)}"
        raise AssertionError(msg)

    monkeypatch.setattr(fc, "generate_response", explode)


# --- the vocabulary ----------------------------------------------------------


def test_the_ontology_has_exactly_ten_frequencies() -> None:
    """An eleventh frequency is a contract change, not an implementation detail.

    Creek declares this set with ``extra="forbid"``. Pinning the count means
    adding one cannot happen quietly as a side effect of another change.
    """
    assert len(Frequency) == _EXPECTED_FREQUENCY_COUNT
    assert len(FREQUENCY_NAMES) == _EXPECTED_FREQUENCY_COUNT


def test_every_frequency_has_a_name() -> None:
    """A code with no name would render as a bare F-number somewhere."""
    assert set(FREQUENCY_NAMES) == set(Frequency)
    assert all(FREQUENCY_NAMES[code].strip() for code in Frequency)


def test_the_prompt_is_generated_from_the_vocabulary() -> None:
    """The prompt and the parser must describe the same ontology.

    Restating the table in prose would be a second copy free to drift; this
    asserts the prompt the model actually receives carries every code and name
    from the single definition.
    """
    table = frequency_table()
    for code in Frequency:
        assert code.value in table
        assert FREQUENCY_NAMES[code] in table
    assert table in fc.SYSTEM_PROMPT


# --- INTIMATE never reaches a provider ---------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "classification",
    [JournalClassification.INTIMATE, "intimate", "INTIMATE", "bogus", ""],
)
async def test_intimate_content_never_reaches_a_provider(
    monkeypatch: pytest.MonkeyPatch,
    classification: str,
) -> None:
    """The refusal precedes the call, not merely the network.

    The fake raises on any invocation, so this fails if the guard is ever moved
    below request construction -- the failure mode where the content has
    already been assembled into a payload and only the send is skipped.

    The plain-``str`` and unknown spellings pin the fail-closed allowlist
    (#3059): an identity check against the enum member let a ``str``
    ``"intimate"`` through, and a deny-list let an unknown tier through.
    """
    _forbid_provider(monkeypatch)

    with pytest.raises(fc.IntimateContentRefusedError):
        await fc.classify_frequencies(
            "Something I would only write to myself.",
            classification=classification,
            boundary=ReflectionBoundary.APP_PROVIDER,
        )


@pytest.mark.asyncio
async def test_public_and_personal_do_reach_a_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The counterpart: the refusal is specific, not blanket.

    Without this, a service that refused *everything* would satisfy the test
    above while classifying nothing at all.
    """
    for tier in (JournalClassification.PUBLIC, JournalClassification.PERSONAL):
        calls = _patch_provider(monkeypatch, '{"weights": {"F1": 0.5}, "overall_confidence": 0.5}')
        result = await fc.classify_frequencies(
            "I finally said no.", classification=tier, boundary=ReflectionBoundary.APP_PROVIDER
        )
        assert len(calls) == 1
        assert result.is_classified()


# --- parsing ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_well_formed_reply_is_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Weights survive as given -- not renormalised into a distribution."""
    _patch_provider(
        monkeypatch,
        '{"weights": {"F1": 0.7, "F3": 0.5}, "overall_confidence": 0.8}',
    )

    result = await fc.classify_frequencies(
        "I finally said no, and meant it.",
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result.weights == {Frequency.F1: 0.7, Frequency.F3: 0.5}
    assert result.overall_confidence == 0.8
    # Sums to 1.2, preserved: conviction is the quantity of interest, and
    # normalising would erase the difference between strong and weak carriage.
    assert sum(result.weights.values()) > 1.0


@pytest.mark.asyncio
async def test_json_wrapped_in_prose_is_still_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Models add fences and preamble even when told not to."""
    _patch_provider(
        monkeypatch,
        'Here is the classification:\n```json\n{"weights": {"F9": 0.4}, '
        '"overall_confidence": 0.4}\n```\nHope that helps!',
    )

    result = await fc.classify_frequencies(
        "We are one.",
        classification=JournalClassification.PUBLIC,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result.weights == {Frequency.F9: 0.4}


@pytest.mark.asyncio
async def test_an_empty_classification_is_not_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """Carrying no frequency is a real answer, distinct from a failure."""
    _patch_provider(monkeypatch, '{"weights": {}, "overall_confidence": 0.0}')

    result = await fc.classify_frequencies(
        "Bought milk.",
        classification=JournalClassification.PUBLIC,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result.weights == {}
    assert not result.is_classified()


# --- refusing to absorb a vocabulary that is not ours -------------------------


@pytest.mark.asyncio
async def test_an_eleventh_frequency_rejects_the_whole_reply(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``F11`` means the two sides disagree about the ontology.

    Dropping the unknown key and keeping the rest would hide that disagreement
    and quietly accept a partial answer from a different vocabulary -- the
    exact drift ``extra="forbid"`` exists to prevent upstream.
    """
    _patch_provider(
        monkeypatch,
        '{"weights": {"F1": 0.6, "F11": 0.9}, "overall_confidence": 0.7}',
    )

    result = await fc.classify_frequencies(
        "...",
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result is fc.UNCLASSIFIED


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reply",
    [
        pytest.param("not json at all", id="no-json"),
        pytest.param("{", id="truncated"),
        pytest.param('{"weights": [1, 2], "overall_confidence": 0.5}', id="weights-not-an-object"),
        pytest.param('{"weights": {"F1": 1.5}, "overall_confidence": 0.5}', id="weight-above-one"),
        pytest.param('{"weights": {"F1": -0.1}, "overall_confidence": 0.5}', id="weight-negative"),
        pytest.param('{"weights": {"F1": "high"}, "overall_confidence": 0.5}', id="weight-string"),
        pytest.param('{"weights": {"F1": true}, "overall_confidence": 0.5}', id="weight-bool"),
        pytest.param('{"weights": {"F1": 0.5}}', id="confidence-missing"),
        pytest.param('["F1"]', id="top-level-not-an-object"),
    ],
)
async def test_a_malformed_reply_degrades(monkeypatch: pytest.MonkeyPatch, reply: str) -> None:
    """Every unusable shape returns UNCLASSIFIED rather than raising.

    ``weight-bool`` is here because ``bool`` subclasses ``int`` in Python, so
    ``true`` would otherwise be accepted as the weight ``1.0``.
    """
    _patch_provider(monkeypatch, reply)

    result = await fc.classify_frequencies(
        "...",
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result is fc.UNCLASSIFIED


# --- degrading, not failing ---------------------------------------------------


@pytest.mark.asyncio
async def test_a_provider_failure_degrades(monkeypatch: pytest.MonkeyPatch) -> None:
    """A dead provider must never be why someone's entry fails to save."""

    async def failing(**_kwargs: object) -> SimpleNamespace:
        raise LLMProviderError("no key configured")

    monkeypatch.setattr(fc, "generate_response", failing)

    result = await fc.classify_frequencies(
        "...",
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result is fc.UNCLASSIFIED


@pytest.mark.asyncio
async def test_a_spent_balance_is_raised_rather_than_degraded(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A refusal to bill is a fact about the deployment, not about this writing.

    Every other degrade here is true of one attempt and says nothing about the
    next. A spent balance is true of every call that follows, so a caller
    working through a batch has to be able to tell it apart and stop. The log
    carries the provider because the only person who can act on it is an
    operator, and that is the first thing they need.
    """

    async def refusing(**_kwargs: object) -> SimpleNamespace:
        raise LLMCreditExhaustedError("credit balance is too low", provider="anthropic")

    monkeypatch.setattr(fc, "generate_response", refusing)

    with caplog.at_level(logging.WARNING), pytest.raises(LLMCreditExhaustedError):
        await fc.classify_frequencies(
            "...",
            classification=JournalClassification.PERSONAL,
            boundary=ReflectionBoundary.APP_PROVIDER,
        )

    refusals = [r for r in caplog.records if r.message == fc.CREDIT_EXHAUSTED_EVENT]
    assert [(r.levelno, getattr(r, "provider", None)) for r in refusals] == [
        (logging.WARNING, "anthropic")
    ]


# --- cost ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_oversized_fragment_is_truncated_to_the_ceiling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The per-fragment ceiling is applied, not merely named.

    A corpus is classified fragment by fragment, so an unbounded input is
    multiplied by the size of somebody's journal. A named constant that never
    reached the call would be decoration.
    """
    calls = _patch_provider(monkeypatch, '{"weights": {}, "overall_confidence": 0.0}')
    oversized = "x" * (fc.MAX_FRAGMENT_CHARS * 3)

    await fc.classify_frequencies(
        oversized,
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    sent = calls[0]["user_message"]
    assert isinstance(sent, str)
    assert len(sent) == fc.MAX_FRAGMENT_CHARS


@pytest.mark.asyncio
async def test_a_normal_fragment_is_sent_whole(monkeypatch: pytest.MonkeyPatch) -> None:
    """The ceiling must not clip ordinary writing.

    Paired with the test above so truncation is shown to be conditional -- a
    service that clipped everything to a fixed prefix would satisfy that one
    alone.
    """
    calls = _patch_provider(monkeypatch, '{"weights": {}, "overall_confidence": 0.0}')
    entry = "A long-ish journal entry. " * 40

    await fc.classify_frequencies(
        entry,
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert calls[0]["user_message"] == entry


# --- BYOK ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_callers_key_is_threaded_through(monkeypatch: pytest.MonkeyPatch) -> None:
    """BYOK reuses the chat path's key parameter rather than a second one."""
    calls = _patch_provider(monkeypatch, '{"weights": {}, "overall_confidence": 0.0}')

    await fc.classify_frequencies(
        "...",
        classification=JournalClassification.PERSONAL,
        api_key=_FAKE_BYOK_KEY,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert calls[0]["api_key"] == _FAKE_BYOK_KEY


@pytest.mark.asyncio
async def test_no_key_falls_back_to_the_server_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """``None`` is passed through so botmason applies its own resolution."""
    calls = _patch_provider(monkeypatch, '{"weights": {}, "overall_confidence": 0.0}')

    await fc.classify_frequencies(
        "...",
        classification=JournalClassification.PERSONAL,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert calls[0]["api_key"] is None


@pytest.mark.asyncio
async def test_classification_is_stateless(monkeypatch: pytest.MonkeyPatch) -> None:
    """No prior turns leak between fragments.

    A shared history would silently make one person's fragment part of
    another's prompt, which is a privacy failure rather than a quality one.

    Asserted on what each call actually carried rather than on the shape of the
    source: history could leak in from a default argument, a module-level list
    or a helper, none of which a grep for one spelling would notice.
    """
    calls = _patch_provider(monkeypatch, _WELL_FORMED_REPLY)

    await fc.classify_frequencies(
        "the first fragment",
        classification=_ORDINARY_TIER,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )
    await fc.classify_frequencies(
        "the second fragment",
        classification=_ORDINARY_TIER,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert [call["conversation_history"] for call in calls] == [[], []]


# --- a caller with a deadline can impose one ---------------------------------


@pytest.mark.asyncio
async def test_a_bounded_call_gives_up_rather_than_outlasting_its_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``timeout_seconds`` bounds the provider interaction, retries included.

    ``services.botmason`` retries a transient failure twice with backoff on top
    of a per-attempt timeout of 30s, so a caller who has promised somebody an
    answer within a fixed number of seconds cannot obtain one by asking the
    provider layer politely -- the bound has to cancel whatever that layer is
    in the middle of. The fake stands in for that whole ladder, and the
    assertion is on the clock rather than on the return value, because a
    correct answer arriving a minute and a half late is the failure.
    """

    async def never_answers(**_kwargs: object) -> SimpleNamespace:
        await asyncio.sleep(_A_HANG_NOBODY_WAITS_OUT)
        return SimpleNamespace(text=_WELL_FORMED_REPLY)

    monkeypatch.setattr(fc, "generate_response", never_answers)

    started = time.monotonic()
    result = await fc.classify_frequencies(
        "a fragment nobody will get an answer about",
        classification=_ORDINARY_TIER,
        timeout_seconds=_A_MOMENT,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )
    elapsed = time.monotonic() - started

    assert elapsed < _PATIENCE
    assert not result.is_classified()


@pytest.mark.asyncio
async def test_running_out_of_time_degrades_like_every_other_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A bound that raised would make classification a reason a write fails.

    Which is the one thing this module promises it will never be. Timing out is
    one more way to recognise nothing in a fragment, so it answers
    ``UNCLASSIFIED`` exactly as an outage and a malformed reply do.
    """

    async def never_answers(**_kwargs: object) -> SimpleNamespace:
        await asyncio.sleep(_A_HANG_NOBODY_WAITS_OUT)
        return SimpleNamespace(text=_WELL_FORMED_REPLY)

    monkeypatch.setattr(fc, "generate_response", never_answers)

    result = await fc.classify_frequencies(
        "a fragment nobody will get an answer about",
        classification=_ORDINARY_TIER,
        timeout_seconds=_A_MOMENT,
        boundary=ReflectionBoundary.APP_PROVIDER,
    )

    assert result == fc.UNCLASSIFIED


@pytest.mark.asyncio
async def test_without_a_bound_the_interactive_budget_still_applies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A caller who names no bound still gets one: the save the phone is waiting on (#3920).

    The journal save classifies inline, and the phone gives up on that save at
    its own fetch timeout. Left unbounded, the provider layer's retry ladder
    (three 30 s attempts plus backoff) could keep the server working long after
    the phone had stopped waiting, so the default is
    :data:`~services.frequency_classification.PROVIDER_CLASSIFICATION_DEADLINE_SECONDS`
    and ``tests/test_provider_client_timeouts.py`` holds the phone's wait above it.
    """

    async def never_answers(**_kwargs: object) -> SimpleNamespace:
        await asyncio.sleep(_A_HANG_NOBODY_WAITS_OUT)
        return SimpleNamespace(text=_WELL_FORMED_REPLY)

    monkeypatch.setattr(fc, "generate_response", never_answers)
    monkeypatch.setattr(fc, "PROVIDER_CLASSIFICATION_DEADLINE_SECONDS", _A_MOMENT)

    started = time.monotonic()
    result = await fc.classify_frequencies(
        "a fragment", classification=_ORDINARY_TIER, boundary=ReflectionBoundary.APP_PROVIDER
    )
    elapsed = time.monotonic() - started

    assert elapsed < _PATIENCE
    assert result == fc.UNCLASSIFIED


@pytest.mark.asyncio
async def test_an_answer_inside_the_default_budget_is_kept(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The default bound cuts a hang short and leaves a prompt answer alone."""
    _patch_provider(monkeypatch, _WELL_FORMED_REPLY)

    result = await fc.classify_frequencies(
        "a fragment", classification=_ORDINARY_TIER, boundary=ReflectionBoundary.APP_PROVIDER
    )

    assert result.is_classified()


# --- the vocabulary is one thing, not three ----------------------------------
# Aspects of Wholeness == Frequencies == Stages, keyed by colour. NORTH-STAR.md
# states the identity and graph/ontology-spine.md writes it as an equation per
# row. These tests hold the vendored table to the curriculum so the two
# spellings of one ontology cannot drift apart -- which is the whole reason the
# vendored copy is allowed to exist. The colour join and each position's
# aspect read the generated stage_correspondence.json, the canonical source the
# database is seeded from (#2667, #2666); the labelings test also reads the
# curriculum dataset for the stage ``title``, which the artifact does not carry.


def _curriculum_stages() -> list[dict[str, object]]:
    """The curriculum's own copy of the ten positions."""
    source = (
        pathlib.Path(__file__).resolve().parents[2]
        / "src"
        / "curriculum"
        / "archetypal_wavelength.json"
    )
    stages: list[dict[str, object]] = json.loads(source.read_text(encoding="utf-8"))["stages"]
    return stages


def test_the_vendored_colours_match_the_curriculum() -> None:
    """Colour is the primary key, so it is the join that must hold exactly.

    Held against the generated stage-correspondence artifact, the source the
    ``coursestage`` rows are seeded from. If this fails, one of the two
    spellings of a single ontology has moved and every colour-keyed surface --
    content directories, STAGE_COLORS, the habit ring -- is now pointing
    somewhere the other does not agree with.
    """
    curriculum = {
        stage.stage_number: stage.spiral_dynamics_color for stage in stage_correspondence().stages
    }

    assert curriculum == {int(code.value[1:]): FREQUENCY_COLORS[code] for code in Frequency}


def test_the_curriculum_has_exactly_ten_positions() -> None:
    """More than ten rings still means these ten, cycling.

    The habits surface repeats Beige -> Clear Light for extra laps rather than
    extending the set; an eleventh position would be a contract change.
    """
    assert len(_curriculum_stages()) == _EXPECTED_FREQUENCY_COUNT


def _acceptable_names(stage_number: int) -> set[str]:
    """The names a Frequency could carry if it matched its curriculum position.

    The aspect comes from the correspondence artifact and the title from the
    curriculum dataset, each the one owner of its field.
    """
    aspect = next(
        stage.aspect
        for stage in stage_correspondence().stages
        if stage.stage_number == stage_number
    )
    title = stage_curriculum(stage_number).title
    return {aspect, f"{aspect} / {title}"}


def test_the_two_labelings_of_a_position_may_differ_but_the_colour_may_not() -> None:
    """Names drift between labelings; the colour is what actually joins them.

    This is why colour is the primary key rather than a display detail. The
    vault-side Frequency name and the curriculum's aspect/title agree for six
    of the ten positions and diverge for the middle four:

    ======  ==========================  ============================
    Code    Frequency name              Curriculum aspect / title
    ======  ==========================  ============================
    F5      Achievism                   Intellectual Understanding / Achievist
    F6      Pluralism                   Embodied Understanding / Pluralist
    F7      Integration                 Systems Wisdom / Integrative
    F8      True Self / Transcendence   True Self Wisdom / True Self Connection
    ======  ==========================  ============================

    Those are the same four positions under two vocabularies, not eight
    positions. Joining on a name would silently mismatch them; joining on
    colour cannot. Recorded as a test so the divergence is a known, asserted
    fact rather than something the next reader rediscovers as a bug.
    """
    diverging = {
        code
        for code in Frequency
        if FREQUENCY_NAMES[code] not in _acceptable_names(int(code.value[1:]))
    }

    assert diverging == {Frequency.F5, Frequency.F6, Frequency.F7, Frequency.F8}


def test_every_colour_resolves_back_to_the_position_it_names() -> None:
    """The colour join reads both ways, and the two directions agree exactly.

    Anything holding a colour — a course stage's ``spiral_dynamics_color``, an
    ``NN-colour`` content directory, a design token — reaches its frequency
    through this. A round trip over all ten is what makes that a fact rather
    than an intention.
    """
    assert {colour: frequency_for_color(colour) for colour in FREQUENCY_COLORS.values()} == {
        FREQUENCY_COLORS[code]: code for code in Frequency
    }


def test_a_colour_arrives_from_more_hands_than_the_vocabulary_does() -> None:
    """Spacing and casing are normalised, because a stored colour has been copied.

    ``Clear Light`` is two words in every surface that spells it, so a row that
    picked up an extra space or a lowercase l on the way through a seeder or a
    fixture still names the position it means.
    """
    assert frequency_for_color("  clear   light ") is Frequency.F10


def test_a_colour_that_names_no_position_resolves_to_nothing() -> None:
    """An unrecognised colour is not coerced onto the nearest position.

    An eleventh colour is a change to the shared ontology — Creek declares the
    set with ``extra="forbid"`` — not a lookup miss to paper over.
    """
    assert frequency_for_color("Chartreuse") is None


# --- the vault boundary (#3156) -------------------------------------------------


@pytest.mark.asyncio
async def test_a_vault_bound_caller_is_refused_before_any_dial(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """This classifier is the app provider: a vault-bound caller reaching it is a defect, loudly.

    Raised, not degraded to ``UNCLASSIFIED``: a caller that forgot its own
    boundary check must fail instead of quietly shipping writing to the one
    provider its writer connected a vault to stay answered without. A BYOK key
    changes nothing.
    """
    calls = _patch_provider(monkeypatch, _WELL_FORMED_REPLY)

    with pytest.raises(AppProviderRefusedError):
        await fc.classify_frequencies(
            "I finally said no.",
            classification=_ORDINARY_TIER,
            boundary=ReflectionBoundary.VAULT_BOUND,
            api_key=_FAKE_BYOK_KEY,
        )

    assert calls == []


@pytest.mark.asyncio
async def test_the_tier_refusal_still_precedes_the_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An intimate fragment is refused as intimate whatever the boundary, ahead of it."""
    calls = _patch_provider(monkeypatch, _WELL_FORMED_REPLY)

    with pytest.raises(fc.IntimateContentRefusedError):
        await fc.classify_frequencies(
            "...",
            classification=JournalClassification.INTIMATE,
            boundary=ReflectionBoundary.VAULT_BOUND,
        )

    assert calls == []
