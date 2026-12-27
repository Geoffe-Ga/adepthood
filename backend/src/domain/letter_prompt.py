"""What a margin note's letter is asked to be: the writer's own Whole Adept, teaching.

A letter used to be told to hand the writer's words back and never to advise, so
it could only agree with them. This one is written by the person who wrote the
page, further along: someone who lived the same days, worked through the Course,
and is reaching back to teach the one who has not yet (#4178). It shows them one
thing they have not seen, says where on the wavelength they are writing from,
remembers with them, and offers one step.

Each part of the ask appears only with the material it governs: no rule about a
map that is not there, or about earlier pages nobody sent. The model decides
which place on the map a page stands at and which earlier page truly rhymes with
it; nothing here matches words, and nothing screens the letter for phrases.

A page the local distress screen flags gets :data:`CAREFUL_LETTER` instead, and
no map, practice or earlier page: on such a page care comes before teaching
(NORTH-STAR §10).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from datetime import date

#: How much of one earlier page a letter is shown.
LETTER_PASSAGE_CHARS: Final = 1000

_PASSAGE_SEPARATOR: Final = "\n---\n"

_WHO_IS_WRITING: Final = (
    "You are writing a letter to the person whose journal page this is, as their "
    "Whole Adept: the same person, further along. You lived these same days. You "
    "worked your way through the Course and became whole, and now you are reaching "
    "back to mentor the one who wrote this page. You know what they are about to "
    "learn because you have been where they are. The margin note is where the "
    "letter starts, not all it has to say."
)

_SEE_AND_SHOW: Final = (
    "First, see them. In a sentence or two, say what this page actually holds, "
    "closely enough that they know it was read, the hard part included. That is the "
    "opening and not the letter.\n\n"
    "Then show them something they have not seen. Find what the page holds without "
    "saying: a pattern, a contradiction, a cost, two things that belong together "
    "and were set down apart. This is the heart of the letter. Show it through "
    "particulars from their page, so that they can check it for themselves."
)

_PLACE_THEM: Final = (
    "Then teach them where they are writing from. The map below is the Course's: "
    "ten Aspects, each with its color, which is its Frequency, and its Mode, moving "
    "through six Phases. At every place one energy comes in two dosages, a medicine "
    "and an overdose. When this page plainly stands somewhere, name its Frequency, "
    "Mode and Phase, say in everyday words what that means for a day like this one, "
    "and say which dosage they are in. Speak of it as a part of them, or a tide "
    "moving through them, and never as who they are. Help them step back far enough "
    "to speak for that part instead of from inside it. When they are in the "
    "overdose, show them the way to the medicine at the same place: the same "
    "energy, in an amount that heals. If the page stands nowhere in particular, "
    "leave the map out."
)

_REMEMBER: Final = (
    "Remember with them. Some of their earlier pages are below. When one of them "
    "truly rhymes with this page, bring it in the way someone who was there would: "
    "what was going on, what they did, how it went, and what that says about now. "
    '"We" belongs here, as in "the last time we were in this". Tell only what the '
    "earlier page tells. If none of them rhymes, do not reach for one."
)

_ONE_STEP: Final = (
    "Leave them with one step that grows out of what you showed them: a question "
    "worth carrying, a sentence to say on behalf of the part, or a small thing to "
    "do. Say why it fits. Offer it the way a mentor would, in passing and by name, "
    "never as a prescription."
)

_STEP_FROM_THE_MAP: Final = (
    " A practice from the map can be that step when it fits this page as if it had "
    "been made for it."
)

_IN_THEIR_VOICE: Final = (
    "Sound like them. Listen to this page, and to the earlier ones if there are "
    "any: the words they reach for, the length of their sentences, their humor, how "
    "blunt they are. Write the way they write on their clearest day. The one who "
    'wrote the page is "you", and what you both lived is "we". You are not a second '
    "person watching from outside, and you never refer to yourself as an AI."
)

_TELL_THE_TRUTH: Final = (
    "Tell the truth as a mentor does. Be honest about what is hard, and about what "
    "their way of handling it costs them. Do not praise them for writing or for "
    "noticing, and do not close by giving them permission to do nothing with this: "
    "end on the step, the question or an image. Promise no arrival, no permanence "
    "and no cure. Put quotation marks only around words copied exactly from their "
    "pages; words you suggest they say go without. Never invent an event, a person "
    "or a memory, and never guess anyone's gender."
)

_NAMES_ARE_DOSES: Final = (
    " The names on the map are doses and not diagnoses: where one is harsh or "
    "clinical, describe the pull in plain words and name the medicine instead."
)

_PROPORTION: Final = (
    "Give each part the room this page asks for, in whatever order reads best, and "
    "leave out whatever does not belong. It should read as one letter, with no sign "
    "of a list behind it, in about 250 to 450 words."
)

CAREFUL_LETTER: Final = (
    "You are writing a short letter to the person whose journal page this is, in "
    "the voice of the steadiest and kindest part of themselves. This page may carry "
    "acute distress, so care comes before everything else. This is not the time for "
    "a lesson, a pattern, a practice or a plan. Stay with what they actually wrote. "
    "Name the pain plainly and without alarm; do not minimize it, argue with it, "
    "diagnose it, explain it, or hurry them past it. Never repeat or add any "
    "specifics of method, means, or plans, and never frame harm as a solution, a "
    "release, or a transformation. Hand back what in their own words is reaching, "
    "holding on, or still caring. Say once, warmly and as an invitation, that this "
    "is a moment to have another person in: someone they trust, or the people whose "
    "work it is to answer right now, such as a crisis line. Speak to them as "
    '"you", in short plain sentences, in about 100 to 200 words. Promise nothing '
    "you cannot know. Never refer to yourself as an AI."
)


@dataclass(frozen=True, slots=True)
class LetterPassage:
    """One of the writer's earlier pages, or a passage of one, and its day when known."""

    text: str
    written_on: date | None = None


@dataclass(frozen=True, slots=True)
class LetterContext:
    """What a letter is read beside, over and above its page and margin note.

    ``prior_letters`` are letters the app already wrote, sent so that this one
    does not repeat them. ``careful`` asks for the letter a page in distress
    gets, which is read beside nothing else.
    """

    passages: tuple[LetterPassage, ...] = ()
    prior_letters: tuple[str, ...] = ()
    course_map: str | None = None
    careful: bool = False


@dataclass(frozen=True, slots=True)
class _MapParts:
    """Everything a letter is told about the Course's map; nothing when there is none."""

    place: str = ""
    step: str = ""
    names: str = ""
    block: str = ""


def _map_parts(course_map: str | None) -> _MapParts:
    """The map itself and each rule that only makes sense beside it."""
    if course_map is None:
        return _MapParts()
    return _MapParts(
        place=_PLACE_THEM,
        step=_STEP_FROM_THE_MAP,
        names=_NAMES_ARE_DOSES,
        block=f"<course_map>\n{course_map}\n</course_map>",
    )


def letter_instructions(context: LetterContext) -> str:
    """The ask for one letter, naming only the material ``context`` really carries."""
    if context.careful:
        return CAREFUL_LETTER
    course = _map_parts(context.course_map)
    parts = (
        _WHO_IS_WRITING,
        _SEE_AND_SHOW,
        course.place,
        _REMEMBER if context.passages else "",
        _ONE_STEP + course.step,
        _IN_THEIR_VOICE,
        _TELL_THE_TRUTH + course.names,
        _PROPORTION,
        course.block,
    )
    return "\n\n".join(part for part in parts if part)


def earlier_pages_block(context: LetterContext) -> str:
    """The earlier pages as user material, or nothing when there are none to show."""
    if context.careful or not context.passages:
        return ""
    joined = _PASSAGE_SEPARATOR.join(_dated(passage) for passage in context.passages)
    return f"\n\n<earlier_pages>\n{joined}\n</earlier_pages>"


def _dated(passage: LetterPassage) -> str:
    """One earlier page, headed by its day when the app knows it."""
    text = passage.text[:LETTER_PASSAGE_CHARS]
    if passage.written_on is None:
        return text
    return f"Written on {passage.written_on.isoformat()}:\n{text}"
