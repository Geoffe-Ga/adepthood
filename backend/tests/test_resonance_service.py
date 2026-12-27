"""Tests for the resonance generation domain service (journal-resonance-04)."""

from __future__ import annotations

import json
from typing import ClassVar

import pytest

from domain import resonance
from domain.care import MEDICATION_GUARDRAIL
from domain.letter_prompt import LetterContext, LetterPassage
from domain.resonance import (
    CARE_READING_INSTRUCTION,
    NO_NOTES_MESSAGES,
    CarefulReading,
    DropReason,
    MarginaliaOutcome,
    NoNotesReason,
    explain_no_notes,
    generate_marginalia,
)
from models import marginalia
from models.marginalia import MarginaliaKind

_BODY = (
    "Today I walked by the river and felt the old fear rise again. "
    "But I noticed the willow bending without breaking, and something settled."
)


class FakeLLM:
    """Injected LLM stub: returns a fixed completion, records the prompt."""

    def __init__(self, completion: str) -> None:
        """Store the canned completion this fake will return."""
        self._completion = completion
        self.prompt: str | None = None

    async def complete(self, prompt: str) -> str:
        self.prompt = prompt
        return self._completion


def _notes_json(*notes: dict[str, str]) -> str:
    return json.dumps({"notes": list(notes)})


def test_valid_kinds_match_the_model_enum() -> None:
    """The domain's local kind set must not drift from MarginaliaKind."""
    assert {k.value for k in MarginaliaKind} == resonance.VALID_KINDS


def test_size_constants_match_the_model_caps() -> None:
    """The domain's caps must match the model's, which is what bounds a write.

    The columns are ``EncryptedString`` (a Fernet token exceeds any plaintext
    bound), so the model no longer carries a DB length to compare against: the
    caps declared beside the model are the contract, and this domain is the layer
    that enforces them. Drift between the two is what silently truncates or
    over-accepts a note, so it is pinned here.
    """
    assert resonance.ANCHOR_TEXT_MAX == marginalia.MARGINALIA_ANCHOR_TEXT_MAX
    assert resonance.NOTE_MAX == marginalia.MARGINALIA_NOTE_MAX
    assert resonance.ESSAY_MAX == marginalia.MARGINALIA_ESSAY_MAX


@pytest.mark.asyncio
async def test_prior_entries_are_capped_in_the_prompt() -> None:
    """At most MAX_PRIOR_ENTRIES prior entries reach the prompt, each truncated."""
    llm = FakeLLM(_notes_json())
    priors = [f"PRIOR_{i}_" + ("x" * 5000) for i in range(10)]
    await generate_marginalia(_BODY, llm=llm, prior_entries=priors)
    assert llm.prompt is not None
    included = sum(f"PRIOR_{i}_" in llm.prompt for i in range(10))
    assert included == resonance.MAX_PRIOR_ENTRIES
    # Each included entry is truncated to the per-entry budget.
    assert ("x" * 5000) not in llm.prompt


@pytest.mark.asyncio
async def test_valid_drafts_become_anchored_notes() -> None:
    """Each kept note's offsets exactly index the body."""
    llm = FakeLLM(
        _notes_json(
            {"kind": "theme", "quote": "the old fear rise again", "note": "Fear returns, gently."},
            {"kind": "symbol", "quote": "the willow bending", "note": "The willow holds you."},
        )
    )
    out = await generate_marginalia(_BODY, llm=llm)
    assert len(out.notes) == 2
    for note in out.notes:
        assert _BODY[note.anchor_start : note.anchor_end] == note.anchor_text
        assert note.anchor_text in _BODY
        assert note.kind in {k.value for k in MarginaliaKind}


@pytest.mark.asyncio
async def test_absent_quote_is_dropped_not_raised() -> None:
    """A quote that isn't a verbatim substring is silently dropped."""
    llm = FakeLLM(
        _notes_json(
            {"kind": "theme", "quote": "a phrase not in the entry", "note": "n"},
            {"kind": "theme", "quote": "the willow bending", "note": "kept"},
        )
    )
    out = await generate_marginalia(_BODY, llm=llm)
    assert len(out.notes) == 1
    assert out.notes[0].note == "kept"


@pytest.mark.asyncio
async def test_unknown_kind_is_dropped() -> None:
    """A note with an out-of-set kind is dropped."""
    llm = FakeLLM(_notes_json({"kind": "vibe", "quote": "the willow bending", "note": "n"}))
    assert (await generate_marginalia(_BODY, llm=llm)).notes == []


@pytest.mark.asyncio
async def test_malformed_json_returns_empty() -> None:
    """Non-JSON / wrong-shape completions never raise — they yield no notes."""
    assert (await generate_marginalia(_BODY, llm=FakeLLM("not json at all"))).notes == []
    assert (await generate_marginalia(_BODY, llm=FakeLLM('{"notes": "nope"}'))).notes == []
    assert (await generate_marginalia(_BODY, llm=FakeLLM("{}"))).notes == []


@pytest.mark.asyncio
async def test_fenced_json_is_parsed() -> None:
    """A ```json-fenced payload is read, not discarded.

    Providers routinely wrap structured output in a markdown fence even when
    asked for bare JSON. Treating that as malformed silently discarded every
    note the model produced, on every pass.
    """
    fenced = (
        "```json\n"
        + _notes_json(
            {"kind": "theme", "quote": "the willow bending", "note": "The willow holds you."}
        )
        + "\n```"
    )
    out = await generate_marginalia(_BODY, llm=FakeLLM(fenced))
    assert len(out.notes) == 1
    assert out.notes[0].anchor_text == "the willow bending"


@pytest.mark.asyncio
async def test_bare_fenced_json_is_parsed() -> None:
    """A fence with no language tag is read the same way."""
    fenced = (
        "```\n"
        + _notes_json({"kind": "theme", "quote": "the willow bending", "note": "n"})
        + "\n```"
    )
    assert len((await generate_marginalia(_BODY, llm=FakeLLM(fenced))).notes) == 1


@pytest.mark.asyncio
async def test_fenced_json_tolerates_surrounding_whitespace() -> None:
    """Leading / trailing whitespace around the fence does not defeat parsing."""
    fenced = (
        "\n\n  ```json\n"
        + _notes_json({"kind": "theme", "quote": "the willow bending", "note": "n"})
        + "\n```  \n\n"
    )
    assert len((await generate_marginalia(_BODY, llm=FakeLLM(fenced))).notes) == 1


@pytest.mark.asyncio
async def test_fenced_malformed_json_still_returns_empty() -> None:
    """Stripping the fence must not smuggle malformed content past the guard.

    A fenced body that is not usable JSON stays *unparsed* — the fence never
    upgrades garbage into a completion the caller would report as empty-by-choice.
    """
    for raw in ("```json\nnot json\n```", "```\n{}\n```"):
        out = await generate_marginalia(_BODY, llm=FakeLLM(raw))
        assert out.notes == []
        assert out.completion_parsed is False


@pytest.mark.asyncio
async def test_overlapping_spans_are_deduped() -> None:
    """Two notes anchoring to overlapping spans keep only the first."""
    llm = FakeLLM(
        _notes_json(
            {"kind": "theme", "quote": "the willow bending without breaking", "note": "first"},
            {"kind": "symbol", "quote": "willow bending", "note": "overlaps-first"},
        )
    )
    out = await generate_marginalia(_BODY, llm=llm)
    assert len(out.notes) == 1
    assert out.notes[0].note == "first"


@pytest.mark.asyncio
async def test_max_notes_is_respected() -> None:
    """No more than max_notes are returned even when more anchor cleanly."""
    llm = FakeLLM(
        _notes_json(
            {"kind": "theme", "quote": "Today", "note": "1"},
            {"kind": "theme", "quote": "river", "note": "2"},
            {"kind": "theme", "quote": "fear", "note": "3"},
        )
    )
    out = await generate_marginalia(_BODY, llm=llm, max_notes=2)
    assert len(out.notes) == 2


@pytest.mark.asyncio
async def test_prompt_includes_prior_entries_for_connection_context() -> None:
    """prior_entries are embedded in the prompt for connection notes."""
    llm = FakeLLM(_notes_json())
    await generate_marginalia(_BODY, llm=llm, prior_entries=["An earlier page about the river."])
    assert llm.prompt is not None
    assert "An earlier page about the river." in llm.prompt


class TestDropTally:
    """A pass that produced nothing must say why (issue-2396 shape).

    ``count=0`` states an outcome and never a cause, so three quite different
    situations — the model returned nothing, the completion would not parse, the
    model's every quote was paraphrased past the verbatim anchor — were
    indistinguishable to an operator and identical to the writer: a button that
    does nothing.
    """

    @staticmethod
    def _assert_counts_reconcile(out: MarginaliaOutcome) -> None:
        """Every proposed draft ended in exactly one bucket, or the tally lies."""
        assert out.kept + sum(out.dropped.values()) + out.unexamined == out.proposed

    @pytest.mark.asyncio
    async def test_model_returning_no_drafts_is_not_reported_as_a_failure(self) -> None:
        """An empty ``notes`` array is a model declining to comment, not a fault."""
        out = await generate_marginalia(_BODY, llm=FakeLLM(_notes_json()))

        assert out.notes == []
        assert out.completion_parsed is True
        assert out.proposed == 0
        assert sum(out.dropped.values()) == 0
        assert out.produced_nothing_usable is False
        self._assert_counts_reconcile(out)

    @pytest.mark.asyncio
    async def test_unparsable_completion_is_distinguishable_from_an_empty_one(self) -> None:
        """The model returned text, and none of it was usable — a different event."""
        out = await generate_marginalia(_BODY, llm=FakeLLM("not json at all"))

        assert out.notes == []
        assert out.completion_parsed is False
        assert out.proposed == 0
        assert out.produced_nothing_usable is True

    @pytest.mark.asyncio
    async def test_every_draft_unanchorable_is_recorded_by_reason(self) -> None:
        """The silent-failure case: the model spoke, the writer received nothing."""
        llm = FakeLLM(
            _notes_json(
                {"kind": "theme", "quote": "a phrase not in the entry", "note": "n"},
                {"kind": "symbol", "quote": "another absent phrase", "note": "n"},
            )
        )

        out = await generate_marginalia(_BODY, llm=llm)

        assert out.notes == []
        assert out.proposed == 2
        assert out.examined == 2
        assert out.dropped[DropReason.UNANCHORABLE] == 2
        assert out.produced_nothing_usable is True
        self._assert_counts_reconcile(out)

    @pytest.mark.asyncio
    async def test_each_drop_reason_is_counted_separately(self) -> None:
        """Four faults, four buckets: a bulk failure names its own remedy."""
        long_note = "x" * (resonance.NOTE_MAX + 1)
        raw = json.dumps(
            {
                "notes": [
                    {"kind": "theme", "quote": "the willow bending without breaking", "note": "k"},
                    {"kind": "vibe", "quote": "the old fear", "note": "bad kind"},
                    {"kind": "theme", "quote": "a phrase not in the entry", "note": "no anchor"},
                    {"kind": "theme", "quote": "willow bending", "note": "overlaps the first"},
                    {"kind": "symbol", "quote": "the river", "note": long_note},
                    # Wrong shape: never becomes a draft at all.
                    {"kind": "theme", "quote": 7},
                ]
            }
        )
        llm = FakeLLM(raw)

        out = await generate_marginalia(_BODY, llm=llm)

        assert [note.note for note in out.notes] == ["k"]
        assert out.proposed == 6
        assert out.dropped[DropReason.MALFORMED] == 1
        assert out.dropped[DropReason.KIND] == 1
        assert out.dropped[DropReason.UNANCHORABLE] == 1
        assert out.dropped[DropReason.OVERLAPPING] == 1
        assert out.dropped[DropReason.UNSANITISABLE] == 1
        assert out.produced_nothing_usable is False
        self._assert_counts_reconcile(out)

    @pytest.mark.asyncio
    async def test_drafts_beyond_the_cap_are_unexamined_not_dropped(self) -> None:
        """Hitting ``max_notes`` is a cap, not a fault, and must not read as one."""
        llm = FakeLLM(
            _notes_json(
                {"kind": "theme", "quote": "Today", "note": "1"},
                {"kind": "theme", "quote": "river", "note": "2"},
                {"kind": "theme", "quote": "fear", "note": "3"},
            )
        )

        out = await generate_marginalia(_BODY, llm=llm, max_notes=2)

        assert out.kept == 2
        assert out.unexamined == 1
        assert sum(out.dropped.values()) == 0
        self._assert_counts_reconcile(out)

    @pytest.mark.asyncio
    async def test_log_fields_carry_counts_and_never_text(self) -> None:
        """Journal text is encrypted at rest; the tally must never undo that."""
        quote = "the old fear rise again"
        note_text = "Fear returns, gently."
        llm = FakeLLM(_notes_json({"kind": "theme", "quote": quote, "note": note_text}))

        extra = (await generate_marginalia(_BODY, llm=llm)).as_log_extra()

        assert extra["drafts_proposed"] == 1
        assert extra["drafts_kept"] == 1
        assert extra["completion_parsed"] is True
        assert all(f"dropped_{reason.value}" in extra for reason in DropReason)
        rendered = repr(extra)
        assert quote not in rendered
        assert note_text not in rendered
        assert _BODY not in rendered


class SequencedLLM:
    """Injected LLM stub returning a different completion per call.

    The single-completion :class:`FakeLLM` cannot express "the first attempt
    failed and the second succeeded", which is exactly the sequence the
    zero-note retry exists to handle. Calls past the last completion repeat it.
    """

    def __init__(self, *completions: str) -> None:
        """Store the completions this fake returns, in call order."""
        self._completions = list(completions)
        self.prompts: list[str] = []

    async def complete(self, prompt: str) -> str:
        self.prompts.append(prompt)
        return self._completions[min(len(self.prompts) - 1, len(self._completions) - 1)]


class TestZeroNoteRetry:
    """A pass that anchors nothing gets one corrective second attempt.

    The writer spent a wallet unit and waited; handing them silence because the
    model paraphrased its own quotes is the failure this retry addresses. The
    retry re-asks rather than manufacturing a note, so anchoring stays exactly as
    strict and nothing reaches the page that the writer did not write.
    """

    _ABSENT: ClassVar[dict[str, str]] = {
        "kind": "theme",
        "quote": "a phrase not in the entry",
        "note": "n",
    }
    _PRESENT: ClassVar[dict[str, str]] = {
        "kind": "theme",
        "quote": "the willow bending",
        "note": "kept on retry",
    }

    @pytest.mark.asyncio
    async def test_unanchorable_first_attempt_is_retried_and_can_succeed(self) -> None:
        """The salvageable case: attempt one paraphrased, attempt two quoted."""
        llm = SequencedLLM(_notes_json(self._ABSENT), _notes_json(self._PRESENT))

        out = await generate_marginalia(_BODY, llm=llm)

        assert [note.note for note in out.notes] == ["kept on retry"]
        assert out.attempts == 2
        assert len(llm.prompts) == 2

    @pytest.mark.asyncio
    async def test_the_retry_prompt_names_the_verbatim_requirement(self) -> None:
        """A retry that re-asks identically would just fail identically."""
        llm = SequencedLLM(_notes_json(self._ABSENT), _notes_json(self._PRESENT))

        await generate_marginalia(_BODY, llm=llm, prior_entries=["An earlier page."])

        first, second = llm.prompts
        assert second != first
        assert "character-for-character" in second
        # The retry must still carry the entry and its grounding, or it asks a
        # different (and worse) question than the one that just failed.
        assert _BODY in second
        assert "An earlier page." in second

    @pytest.mark.asyncio
    async def test_the_retry_forbids_inventing_a_note(self) -> None:
        """Hollow reflection is worse than none, so the retry must say so."""
        llm = SequencedLLM(_notes_json(self._ABSENT), _notes_json())

        await generate_marginalia(_BODY, llm=llm)

        assert "empty list is better than inventing" in llm.prompts[1]

    @pytest.mark.asyncio
    async def test_a_model_declining_to_comment_is_not_retried(self) -> None:
        """A well-formed empty array is a considered decline, not a fault.

        Re-asking spends a second provider call to be told the same thing, so
        the decline is surfaced to the writer instead.
        """
        llm = SequencedLLM(_notes_json(), _notes_json(self._PRESENT))

        out = await generate_marginalia(_BODY, llm=llm)

        assert out.notes == []
        assert out.attempts == 1
        assert len(llm.prompts) == 1

    @pytest.mark.asyncio
    async def test_a_successful_first_attempt_is_never_retried(self) -> None:
        """One kept note is a success; a second call would only cost money."""
        llm = SequencedLLM(_notes_json(self._PRESENT))

        out = await generate_marginalia(_BODY, llm=llm)

        assert out.kept == 1
        assert out.attempts == 1
        assert len(llm.prompts) == 1

    @pytest.mark.asyncio
    async def test_a_retry_that_also_fails_stops_there(self) -> None:
        """Exactly one retry — never a loop billing us for silence."""
        llm = SequencedLLM(_notes_json(self._ABSENT))

        out = await generate_marginalia(_BODY, llm=llm)

        assert out.notes == []
        assert out.attempts == 2
        assert len(llm.prompts) == 2

    @pytest.mark.asyncio
    async def test_attempt_count_rides_the_log_record(self) -> None:
        """An operator must be able to see the retry happened, and that it is billed."""
        llm = SequencedLLM(_notes_json(self._ABSENT), _notes_json(self._PRESENT))

        extra = (await generate_marginalia(_BODY, llm=llm)).as_log_extra()

        assert extra["resonance_attempts"] == 2


class TestNoNotesExplanation:
    """Zero notes must always come with copy the writer can read.

    Silence is indistinguishable from a dead button. Each shape gets its own
    sentence because the writer's next move differs: more writing, another ask,
    or simply waiting a moment.
    """

    @pytest.mark.asyncio
    async def test_a_pass_that_kept_a_note_explains_nothing(self) -> None:
        """The notes are the outcome; an explanation beside them would be noise."""
        llm = FakeLLM(_notes_json({"kind": "theme", "quote": "the willow bending", "note": "k"}))

        assert explain_no_notes(await generate_marginalia(_BODY, llm=llm)) is None

    @pytest.mark.asyncio
    async def test_a_declining_model_reads_as_an_invitation_to_write_more(self) -> None:
        """Nothing to say yet is a legitimate answer, and must not read as a fault."""
        out = await generate_marginalia(_BODY, llm=FakeLLM(_notes_json()))

        assert explain_no_notes(out) == NO_NOTES_MESSAGES[NoNotesReason.NOTHING_TO_ADD]

    @pytest.mark.asyncio
    async def test_unanchorable_drafts_read_as_a_pass_worth_repeating(self) -> None:
        """The reported bug's shape: the model spoke and nothing could be pinned."""
        llm = SequencedLLM(_notes_json({"kind": "theme", "quote": "absent phrase", "note": "n"}))

        out = await generate_marginalia(_BODY, llm=llm)

        assert explain_no_notes(out) == NO_NOTES_MESSAGES[NoNotesReason.NOTHING_ANCHORED]

    @pytest.mark.asyncio
    async def test_an_unreadable_completion_has_its_own_sentence(self) -> None:
        """Came back in an unreadable shape is a different next step for the writer."""
        out = await generate_marginalia(_BODY, llm=FakeLLM("not json at all"))

        assert explain_no_notes(out) == NO_NOTES_MESSAGES[NoNotesReason.UNREADABLE]

    @pytest.mark.asyncio
    async def test_drafts_that_never_reached_anchoring_read_as_unreadable(self) -> None:
        """Wrong-shape items never reached the anchor, so anchoring cannot be blamed."""
        out = await generate_marginalia(_BODY, llm=FakeLLM(json.dumps({"notes": [7, "nope"]})))

        assert explain_no_notes(out) == NO_NOTES_MESSAGES[NoNotesReason.UNREADABLE]

    def test_every_reason_has_copy_that_neither_blames_nor_alarms(self) -> None:
        """The copy is contract with the writer, so its tone is asserted, not assumed."""
        blaming = ("you failed", "invalid", "error", "sorry", "unfortunately", "too short")
        for reason in NoNotesReason:
            message = NO_NOTES_MESSAGES[reason]
            assert message
            assert message == message.strip()
            lowered = message.lower()
            assert not any(word in lowered for word in blaming)
            # Every message tells the writer the pass cost them nothing — the
            # wallet is refunded, and a silent refund is still silence.
            assert "wasn't charged" in lowered


class TestEssayIsRefusedWhenItIsNotALetter:
    """The essay half validates its completion, the way the marginalia half does.

    ``_parse_completion`` refuses a completion that is not the JSON the notes
    prompt asked for, and a refused pass degrades to a ``NO_NOTES_MESSAGES``
    line. The essay path published whatever came back (#2762), so a provider
    that echoed its input handed the writer the app's own prompt — safety
    guardrail, instructions and all — as their letter. These pin the missing
    half of that symmetry.
    """

    @staticmethod
    def _note() -> resonance.MarginaliaAnchored:
        """One anchored note over ``_BODY``, the input the essay expands."""
        quote = "the willow bending without breaking"
        start = _BODY.index(quote)
        return resonance.MarginaliaAnchored(
            kind="symbol",
            anchor_start=start,
            anchor_end=start + len(quote),
            anchor_text=quote,
            note="Something in you knows how to bend.",
        )

    @pytest.mark.asyncio
    async def test_every_echo_marker_really_occurs_in_the_essay_prompt(self) -> None:
        """A marker absent from the prompt guards nothing, so drift fails here.

        Built through the real prompt builder, with every optional block, rather
        than a hand-copied string, so rewording the prompt out from under the
        guard is caught by this test instead of silently reopening the disclosure.
        """
        llm = FakeLLM("A warm letter.")

        await resonance.generate_essay(
            llm=llm,
            body=_BODY,
            note=self._note(),
            context=LetterContext(
                passages=(LetterPassage("An earlier page."),),
                prior_letters=("An earlier letter.",),
                course_map="Beige, Rising.",
            ),
        )

        assert llm.prompt is not None
        for marker in resonance.PROMPT_ECHO_MARKERS:
            assert marker in llm.prompt

    @pytest.mark.asyncio
    async def test_a_completion_echoing_the_prompt_is_refused(self) -> None:
        """The reported bug: the provider hands back its input, verbatim."""

        class EchoLLM:
            """Returns the prompt it was given, the way the stub provider did."""

            def __init__(self) -> None:
                self.prompt: str | None = None

            async def complete(self, prompt: str) -> str:
                self.prompt = prompt
                return f'BotMason hears you. You said: "{prompt}"'

        assert await resonance.generate_essay(llm=EchoLLM(), body=_BODY, note=self._note()) is None

    @pytest.mark.asyncio
    @pytest.mark.parametrize("marker", list(resonance.PROMPT_ECHO_MARKERS))
    async def test_any_single_marker_is_enough_to_refuse(self, marker: str) -> None:
        """A partial echo is still the prompt reaching the writer."""
        completion = f"Dear you,\n\n{marker}\n\nWith warmth."

        result = await resonance.generate_essay(
            llm=FakeLLM(completion), body=_BODY, note=self._note()
        )

        assert result is None

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "marker",
        [MEDICATION_GUARDRAIL, "<entry>", "</entry>", "<passage>"],
        ids=["guardrail", "entry_open", "entry_close", "passage_open"],
    )
    async def test_the_markers_the_report_named_are_refused_by_name(self, marker: str) -> None:
        """Named literally, not read off the tuple under test.

        The parametrized case above derives its inputs from
        ``PROMPT_ECHO_MARKERS``, so deleting an entry from that tuple deletes the
        case that would have caught the deletion. These are the markers the
        writer was actually shown, so they are spelled out here by hand and a
        shortened tuple fails.
        """
        result = await resonance.generate_essay(
            llm=FakeLLM(f"Dear you,\n\n{marker}\n\nWith warmth."),
            body=_BODY,
            note=self._note(),
        )

        assert result is None

    @pytest.mark.asyncio
    async def test_a_letter_quoting_the_writer_is_published(self) -> None:
        """The predicate must not refuse the thing a good letter actually does.

        Quoting the writer back to themselves is the whole point of this
        feature, so a letter carrying their own words verbatim -- including the
        passage the note anchors to -- has to survive the guard untouched.
        """
        letter = (
            "You wrote, \u201cthe willow bending without breaking,\u201d and then moved "
            "straight past it. It is worth standing still there for a moment: you were "
            "describing yourself, and you did not stop to notice."
        )

        result = await resonance.generate_essay(llm=FakeLLM(letter), body=_BODY, note=self._note())

        assert result == letter

    @pytest.mark.asyncio
    async def test_a_completion_that_sanitizes_to_nothing_is_not_a_letter(self) -> None:
        """A blank essay must not be cached as one -- there is nothing to read."""
        result = await resonance.generate_essay(
            llm=FakeLLM("   \n\t  "), body=_BODY, note=self._note()
        )

        assert result is None

    @pytest.mark.asyncio
    async def test_an_accepted_letter_is_still_sanitized_and_capped(self) -> None:
        """Validation is added alongside the cap, never in place of it."""
        result = await resonance.generate_essay(
            llm=FakeLLM("clean\u200bword " + "x" * 20_000), body=_BODY, note=self._note()
        )

        assert result is not None
        assert len(result) <= resonance.ESSAY_MAX
        assert "\u200b" not in result


class TestCareReading:
    """A care-flagged entry is read carefully, and still read (NORTH-STAR §10)."""

    @pytest.mark.asyncio
    async def test_care_reading_puts_the_instruction_in_the_system_half(self) -> None:
        """The careful-reading rule is task instruction, never user material."""
        llm = FakeLLM(_notes_json())

        await generate_marginalia(_BODY, llm=CarefulReading(llm))

        assert llm.prompt is not None
        instructions, material = resonance.split_resonance_prompt(llm.prompt)
        assert CARE_READING_INSTRUCTION in instructions
        assert CARE_READING_INSTRUCTION not in material
        # The medication guardrail still leads; care adds to it, never replaces it.
        assert instructions.startswith(MEDICATION_GUARDRAIL)

    @pytest.mark.asyncio
    async def test_an_ordinary_reading_carries_no_care_instruction(self) -> None:
        """Default is unchanged for every unflagged entry."""
        llm = FakeLLM(_notes_json())

        await generate_marginalia(_BODY, llm=llm)

        assert llm.prompt is not None
        assert CARE_READING_INSTRUCTION not in llm.prompt

    @pytest.mark.asyncio
    async def test_the_retry_keeps_the_care_instruction(self) -> None:
        """A re-ask of a flagged entry is just as careful as the first ask."""
        absent = {"kind": "theme", "quote": "not in the entry at all", "note": "n"}
        present = {"kind": "theme", "quote": "the willow bending", "note": "kept"}
        llm = SequencedLLM(_notes_json(absent), _notes_json(present))

        out = await generate_marginalia(_BODY, llm=CarefulReading(llm))

        assert [note.note for note in out.notes] == ["kept"]
        assert all(CARE_READING_INSTRUCTION in prompt for prompt in llm.prompts)

    @pytest.mark.asyncio
    async def test_a_plain_prompt_still_gets_the_rule_as_its_system_half(self) -> None:
        """A legacy one-string prompt gains a system half holding only the rule."""
        llm = FakeLLM(_notes_json())

        await CarefulReading(llm).complete("just a body")

        assert llm.prompt is not None
        instructions, material = resonance.split_resonance_prompt(llm.prompt)
        assert instructions == CARE_READING_INSTRUCTION
        assert material == "just a body"

    def test_the_instruction_keeps_reflection_real_and_points_to_people(self) -> None:
        """Pin the substance a reviewer signed off on, not merely its presence."""
        text = CARE_READING_INSTRUCTION.lower()
        assert "still" in text  # a real reflection, not a refusal
        assert "method" in text  # no specifics of means or method
        assert "support" in text  # gently points toward people
        assert "verbatim" not in text  # anchoring rules stay where they live
