"""Every column holding a person's own prose must hold ciphertext, not plaintext.

``journalentry.message`` has been encrypted at rest since audit-destub-05b, but
the same sentences are copied into other tables — a margin note snapshots the
passage it anchors to, a completion suggestion snapshots the passage it claims
attests to a habit, a promoted quote snapshots the passage the user lifted. A
copy stored in the clear beside the ciphertext is the copy a stolen dump yields,
so the encryption of the source column is worth only what the least-protected
copy is worth.

Two guards, because each catches what the other cannot.

*The inventory guard* pins the exact set of ``table.column`` names that carry
ciphertext, in both directions. A new journal-text column that ships plaintext
fails here, and so does an encrypted column quietly reverted to plaintext — the
failure mode nothing else in the suite can see, because an ORM round-trip reads
identically either way.

*The raw-SQL guards* bypass the ORM entirely and read the bytes the database
actually stores. An ORM round-trip proves only that ``EncryptedString`` is a
faithful codec; it passes just as green against an unencrypted column. Reading
the raw column is the only assertion that tells the two apart.

The inventory began as journal text and no longer stops there, because "a copy
of an entry" is a narrower rule than the thing worth protecting. The reflection
and the insight written after a practice are copies of nothing — original prose,
composed in a different surface — and that is precisely why a sweep for copies
walked past them and left them in the clear. The category the encryption is for
is a person's own writing, not one table's.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, date, datetime
from http import HTTPStatus

import pytest
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from models.completion_suggestion import CompletionSuggestion, CompletionTargetType
from models.feedback import FeedbackReport
from models.feedback_triage import FeedbackNote
from models.goal import Goal
from models.habit import Habit
from models.journal_entry import JournalEntry
from models.marginalia import Marginalia, MarginaliaKind
from models.practice import Practice
from models.practice_session import PracticeSession
from models.user import User
from models.user_practice import UserPractice
from services import journal_encryption as je
from services.encryption_inventory import (
    ROW_ID_COLUMN,
    EncryptedColumn,
    encrypted_columns,
    raw_table,
)
from tests.support.encrypted_rows import ROW_FACTORIES, insert_row, stored_plaintext

# The literal marker real ciphertext carries. Spelled out rather than imported
# from ``journal_encryption._PREFIX`` so this file pins the on-disk format
# itself: a change to the private constant should fail here, not pass silently.
_MARKER = "enc::v1::"

# Every ``table.column`` in the live schema that must store ciphertext, with the
# journal text each one holds. A column that snapshots, quotes, or paraphrases a
# journal entry belongs here *and* must be typed ``EncryptedString``.
_JOURNAL_TEXT_COLUMNS: frozenset[str] = frozenset(
    {
        # The entry body, and the title the user gave it.
        "journalentry.message",
        "journalentry.praxis_shown",
        "journalentry.title",
        # A passage the user lifted out of one entry to carry into another.
        "promotedquote.anchor_text",
        # The passage a margin note anchors to, plus the note and the essay
        # written about it (both quote and paraphrase that passage).
        "marginalia.anchor_text",
        "marginalia.note",
        "marginalia.past_note",
        "marginalia.essay",
        # The writer's own vault pages a vault letter's entry touched (#3778):
        # praxis excerpts are their words verbatim, and every title names them.
        "marginalia.essay_related",
        # The passage a completion suggestion claims attests to a habit, and the
        # label — which is that same passage, sanitized.
        "completionsuggestion.anchor_text",
        "completionsuggestion.label",
        # A weekly prompt response, written into journalentry.message
        # byte-for-byte in the same transaction. (``question`` is the shared
        # curriculum's prompt, not the user's writing, and stays plaintext.)
        "promptresponse.response",
        # The ontologized copy of an entry, held for retrieval.
        "corpusfragment.content",
    }
)

# Prose written after sitting a practice. Kept apart from the set above because
# it is not a copy of an entry and never was — no snapshot, no quote, no
# paraphrase — so the copy-of-journal-text argument does not reach it and a
# sweep conducted on that argument passed straight over it. It is protected for
# the reason underneath that argument: it is writing a person did, and a stolen
# dump reads it the same way. Every other column of ``practicesession`` is a
# measurement or a machine-chosen discriminator and stays plaintext.
_PRACTICE_PROSE_COLUMNS: frozenset[str] = frozenset(
    {
        "practicesession.reflection",
        "practicesession.insight",
    }
)

# What a tester wrote about the beta. A fourth named set rather than a line
# added to one above, for the reason the three already exist: each keeps a
# distinct argument for why the column is ciphertext, and folding this in would
# blur the one that matters here. This is not a copy of a journal entry, and it
# is not prose written after a practice -- it is somebody describing their
# experience of the product, to its authors, in confidence. Every other column
# of ``feedbackreport`` is the allowlisted diagnostic envelope or the enum
# states, none of which is writing, and all of which triage reads.
_FEEDBACK_PROSE_COLUMNS: frozenset[str] = frozenset(
    {
        "feedbackreport.summary",
        "feedbackreport.intent",
        "feedbackreport.expected",
        "feedbackreport.actual",
    }
)

# What an operator wrote about somebody's beta report. Its own set, because the
# argument is its own: this is not the reporter's writing, but it is prose about
# what they wrote, typed by an administrator in the expectation that only other
# administrators read it -- and a stolen dump would read it just as easily.
_OPERATOR_NOTE_COLUMNS: frozenset[str] = frozenset(
    # An operator's note to a writer on a request to read their vault (#3887):
    # written for that writer alone, and as readable in a stolen dump.
    {"feedbacknote.body", "vaultoperatorgrantnote.note"}
)

# Values derived from a person's writing that are not text: the embedding a
# model computes from a corpus passage, and the frequency / Wavelength-phase
# labels a vault returns for an entry. Neither is the person's words, but each
# says what the words mean, and a stolen dump would read that meaning. The owner
# chose to encrypt these two rather than keep disclosing them (#3263); the
# derived values still stored in the clear are named in
# ``tests/test_column_classification.py`` and in the privacy policy.
_DERIVED_LIST_COLUMNS: frozenset[str] = frozenset(
    {
        "corpusfragment.embedding",
        "journalentry.vault_tags",
    }
)

# Columns encrypted for a reason other than holding anyone's writing. They are
# named here rather than folded into the sets above because the distinction is
# the whole subject of this module: the argument for encrypting a person's prose
# is that a stolen dump reads what they wrote, and that argument does not apply
# to a value the user never wrote. Keeping them apart is what lets the
# inventories above stay readable as "what somebody wrote" while the assertion
# below still refuses to let any encrypted column go undeclared.
_OTHER_ENCRYPTED_COLUMNS: frozenset[str] = frozenset(
    {
        # A credential for a third-party service the user connected. Encrypted
        # because it is a live secret at rest, not because it is anyone's
        # writing.
        "uservaultconfig.api_key",
        # The writer's own AI provider key, kept for their vault's background
        # classification (R1-1). The same kind of live secret.
        "vaultclassificationkey.api_key",
    }
)

_ANCHOR = "the willow bending without breaking"
_NOTE = "A recurring image of yielding strength."
_ESSAY = "The willow is this entry's whole argument, in one plant."
_PAST_NOTE = (
    '{"title": "Low water", "written_on": "2026-03-04", '
    '"relation": "same_place", "quote": "I bent before I broke."}'
)
_ESSAY_RELATED = (
    '{"praxis": [], "eddies": [], '
    '"threads": [{"id": "t-1", "title": "Bending", "status": "active"}]}'
)
_TITLE = "What I could not say out loud"
_PROMPT_RESPONSE = "The week I stopped pretending it was fine."
_ANCHOR_START = 11
_REFLECTION = "Twenty minutes in, the grief I had been outrunning sat down beside me."
_INSIGHT = "It is not the silence I am afraid of, it is what it keeps saying."
_FEEDBACK_SUMMARY = "The habit card vanished the moment I accepted the offer."
_FEEDBACK_INTENT = "I was trying to log the sit I had just finished."
_FEEDBACK_EXPECTED = "The card would stay on the shelf and show today as done."
_FEEDBACK_ACTUAL = "The whole row went blank and I could not get it back."
_OPERATOR_NOTE = "Same fault as the offer-card crash; reproduce on a cold start."


@pytest.fixture
def _keyed(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Configure a throwaway encryption key for the duration of one test.

    The key registry is process-cached on purpose (rotation is a deploy-time
    operation), so it is reset on both sides or later tests read the wrong
    answer.
    """
    monkeypatch.setenv(je.KEYS_ENV_VAR, Fernet.generate_key().decode())
    je.reset_cache()
    yield
    je.reset_cache()


def _encrypted_columns() -> frozenset[str]:
    """Every ``table.column`` in the live schema typed as ``EncryptedString``.

    Read from the shared inventory, the same derivation the operator audit and
    re-encrypt sweep use, so this pin and those tools cannot disagree.
    """
    return frozenset(target.qualified for target in encrypted_columns())


async def _user(session: AsyncSession, email: str = "atrest@example.com") -> int:
    """Insert a user row and return its id."""
    user = User(email=email, password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.flush()
    assert user.id is not None
    return user.id


async def _entry(session: AsyncSession, user_id: int) -> int:
    """Insert a titled journal entry whose body contains ``_ANCHOR``."""
    entry = JournalEntry(
        sender="user",
        user_id=user_id,
        message=f"I noticed {_ANCHOR}, and something settled.",
        title=_TITLE,
    )
    session.add(entry)
    await session.flush()
    assert entry.id is not None
    return entry.id


async def _goal(session: AsyncSession, user_id: int) -> int:
    """Insert a habit + goal for a completion suggestion to point at."""
    habit = Habit(
        name="Walk",
        icon="🚶",
        start_date=date(2025, 1, 1),
        energy_cost=10,
        energy_return=20,
        user_id=user_id,
    )
    session.add(habit)
    await session.flush()
    goal = Goal(
        habit_id=habit.id,
        title="Daily walk",
        tier="clear",
        target=1.0,
        target_unit="walk",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    session.add(goal)
    await session.flush()
    assert goal.id is not None
    return goal.id


async def _user_practice(session: AsyncSession, user_id: int) -> int:
    """Insert a catalogue practice plus the user's selection of it."""
    practice = Practice(
        stage_number=1,
        name="Sitting still",
        description="Sit, and let what arrives arrive.",
        instructions="Set a timer. Sit. Do not manage what comes up.",
        default_duration_minutes=20.0,
    )
    session.add(practice)
    await session.flush()
    selection = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=1,
        start_date=date(2025, 1, 1),
    )
    session.add(selection)
    await session.flush()
    assert selection.id is not None
    return selection.id


# Raw reads, one literal statement per column, so the assertion never depends on
# the ORM type that is under test here.
_RAW_READS: dict[str, str] = {
    "journalentry.message": "SELECT message FROM journalentry",
    "journalentry.title": "SELECT title FROM journalentry",
    "promptresponse.response": "SELECT response FROM promptresponse",
    "marginalia.anchor_text": "SELECT anchor_text FROM marginalia",
    "marginalia.note": "SELECT note FROM marginalia",
    "marginalia.essay": "SELECT essay FROM marginalia",
    "marginalia.essay_related": "SELECT essay_related FROM marginalia",
    "marginalia.past_note": "SELECT past_note FROM marginalia",
    "completionsuggestion.anchor_text": "SELECT anchor_text FROM completionsuggestion",
    "completionsuggestion.label": "SELECT label FROM completionsuggestion",
    "practicesession.reflection": "SELECT reflection FROM practicesession",
    "practicesession.insight": "SELECT insight FROM practicesession",
    "feedbackreport.summary": "SELECT summary FROM feedbackreport",
    "feedbackreport.intent": "SELECT intent FROM feedbackreport",
    "feedbackreport.expected": "SELECT expected FROM feedbackreport",
    "feedbackreport.actual": "SELECT actual FROM feedbackreport",
    "feedbacknote.body": "SELECT body FROM feedbacknote",
}


async def _raw(session: AsyncSession, column: str) -> str | None:
    """Read one column of the single row in its table with raw SQL, no ORM."""
    stored: str | None = (await session.execute(text(_RAW_READS[column]))).scalar_one()
    return stored


def _assert_ciphertext_of(stored: str | None, plaintext: str, where: str) -> None:
    """Assert the raw bytes are marked ciphertext that decrypts to ``plaintext``."""
    assert stored is not None, f"{where} stored NULL"
    assert stored.startswith(_MARKER), f"{where} is stored in the clear: {stored[:40]!r}"
    assert plaintext not in stored, f"{where} leaks its plaintext"
    assert je.decrypt(stored) == plaintext, f"{where} does not decrypt to what was written"


def test_the_pinned_inventory_is_exactly_what_the_schema_encrypts() -> None:
    """The set of encrypted columns matches the inventory, in both directions.

    A journal-text column that ships plaintext, and an encrypted column quietly
    reverted to plaintext, both fail here — the second being the one an ORM
    round-trip cannot see.

    The comparison is against every inventory together rather than against
    ``_JOURNAL_TEXT_COLUMNS`` alone, so that a column encrypted for some *other*
    reason has to be declared as such instead of quietly widening the set this
    module is named after. A subset check would have been the smaller edit and
    the wrong one: it would stop failing when a genuinely new encrypted column
    appeared, which is half of what this guard is for.
    """
    assert (
        _encrypted_columns()
        == _JOURNAL_TEXT_COLUMNS
        | _PRACTICE_PROSE_COLUMNS
        | _FEEDBACK_PROSE_COLUMNS
        | _OPERATOR_NOTE_COLUMNS
        | _DERIVED_LIST_COLUMNS
        | _OTHER_ENCRYPTED_COLUMNS
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_marginalia_text_is_ciphertext_in_the_raw_columns(
    db_session: AsyncSession,
) -> None:
    """The bytes stored for a margin note carry the marker, not the passage."""
    user_id = await _user(db_session)
    entry_id = await _entry(db_session, user_id)
    db_session.add(
        Marginalia(
            journal_entry_id=entry_id,
            user_id=user_id,
            kind=MarginaliaKind.SYMBOL,
            anchor_start=_ANCHOR_START,
            anchor_end=_ANCHOR_START + len(_ANCHOR),
            anchor_text=_ANCHOR,
            note=_NOTE,
            essay=_ESSAY,
            # essay and its timestamp are set together or the paired CHECK fires.
            essay_generated_at=datetime.now(UTC),
            essay_related=_ESSAY_RELATED,
            past_note=_PAST_NOTE,
        )
    )
    await db_session.commit()

    for column, plaintext in (
        ("marginalia.anchor_text", _ANCHOR),
        ("marginalia.note", _NOTE),
        ("marginalia.essay", _ESSAY),
        ("marginalia.essay_related", _ESSAY_RELATED),
        ("marginalia.past_note", _PAST_NOTE),
    ):
        _assert_ciphertext_of(await _raw(db_session, column), plaintext, column)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_completion_suggestion_text_is_ciphertext_in_the_raw_columns(
    db_session: AsyncSession,
) -> None:
    """The bytes stored for a suggestion carry the marker, not the passage."""
    user_id = await _user(db_session)
    entry_id = await _entry(db_session, user_id)
    goal_id = await _goal(db_session, user_id)
    db_session.add(
        CompletionSuggestion(
            journal_entry_id=entry_id,
            user_id=user_id,
            target_type=CompletionTargetType.HABIT,
            goal_id=goal_id,
            label=_ANCHOR,
            anchor_start=_ANCHOR_START,
            anchor_end=_ANCHOR_START + len(_ANCHOR),
            anchor_text=_ANCHOR,
        )
    )
    await db_session.commit()

    for column in ("completionsuggestion.anchor_text", "completionsuggestion.label"):
        _assert_ciphertext_of(await _raw(db_session, column), _ANCHOR, column)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_journal_title_is_ciphertext_in_the_raw_column(
    db_session: AsyncSession,
) -> None:
    """An entry's title is as revealing as its body, and is stored the same way."""
    user_id = await _user(db_session)
    await _entry(db_session, user_id)
    await db_session.commit()

    stored = await _raw(db_session, "journalentry.title")
    _assert_ciphertext_of(stored, _TITLE, "journalentry.title")


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_a_prompt_response_is_ciphertext_in_both_rows_it_writes(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Submitting a weekly prompt leaves no plaintext copy of what was written.

    The endpoint writes the same sanitized string into ``promptresponse`` and
    ``journalentry`` in one transaction, so this goes through the real route
    rather than constructing rows: an encrypted body beside a plaintext
    duplicate is precisely the seam being closed, and only the endpoint proves
    both halves.
    """
    signup = await async_client.post(
        "/auth/signup",
        json={
            "email": "prompt-at-rest@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    assert signup.status_code == HTTPStatus.OK
    headers = {"Authorization": f"Bearer {signup.json()['token']}"}

    submitted = await async_client.post(
        "/prompts/1/respond",
        json={"response": _PROMPT_RESPONSE},
        headers=headers,
    )
    assert submitted.status_code == HTTPStatus.CREATED

    for column in ("promptresponse.response", "journalentry.message"):
        stored = await _raw(db_session, column)
        _assert_ciphertext_of(stored, _PROMPT_RESPONSE, column)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_an_untitled_entry_stores_null_not_ciphertext(
    db_session: AsyncSession,
) -> None:
    """A NULL title stays NULL — encryption must not manufacture a value."""
    user_id = await _user(db_session)
    entry = JournalEntry(sender="user", user_id=user_id, message="No title today.")
    db_session.add(entry)
    await db_session.commit()

    assert await _raw(db_session, "journalentry.title") is None


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_practice_session_prose_is_ciphertext_in_the_raw_columns(
    db_session: AsyncSession,
) -> None:
    """What a person writes after a sit is stored the way their journal is.

    Neither column is a copy of an entry, so nothing else in this module reaches
    them: the ORM read is identical whether the bytes are ciphertext or prose,
    and the API returns the plaintext either way. The raw column is the only
    place the difference is visible.
    """
    user_id = await _user(db_session)
    user_practice_id = await _user_practice(db_session, user_id)
    db_session.add(
        PracticeSession(
            user_id=user_id,
            user_practice_id=user_practice_id,
            duration_minutes=20.0,
            reflection=_REFLECTION,
            insight=_INSIGHT,
        )
    )
    await db_session.commit()

    for column, plaintext in (
        ("practicesession.reflection", _REFLECTION),
        ("practicesession.insight", _INSIGHT),
    ):
        _assert_ciphertext_of(await _raw(db_session, column), plaintext, column)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_a_session_logged_without_prose_stores_null_not_ciphertext(
    db_session: AsyncSession,
) -> None:
    """Both columns are optional — encryption must not manufacture a value.

    Most sits are logged with nothing written afterwards, so this is the common
    row rather than the edge case, and a NULL turned into a token would be an
    empty string handed back to every one of them.
    """
    user_id = await _user(db_session)
    user_practice_id = await _user_practice(db_session, user_id)
    db_session.add(
        PracticeSession(
            user_id=user_id,
            user_practice_id=user_practice_id,
            duration_minutes=20.0,
        )
    )
    await db_session.commit()

    assert await _raw(db_session, "practicesession.reflection") is None
    assert await _raw(db_session, "practicesession.insight") is None


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_feedback_prose_is_ciphertext_in_the_raw_columns(
    db_session: AsyncSession,
) -> None:
    """What a tester wrote about the product is stored the way their journal is.

    A beta report is unusually disclosing -- it names what somebody was doing in
    the app, what they expected of it, and how it failed them -- and it is
    written in confidence to the people who built the thing. Nothing else in
    this module reaches these columns, and the ORM read is identical whether the
    bytes are ciphertext or prose, so the raw column is the only place the
    difference shows.
    """
    user_id = await _user(db_session)
    db_session.add(
        FeedbackReport(
            user_id=user_id,
            public_id="FB-23456789",
            category="broken",
            impact="blocked",
            platform="ios",
            viewport_class="compact",
            summary=_FEEDBACK_SUMMARY,
            intent=_FEEDBACK_INTENT,
            expected=_FEEDBACK_EXPECTED,
            actual=_FEEDBACK_ACTUAL,
            screen="habits.shelf",
            app_build="1.4.2",
        )
    )
    await db_session.commit()

    for column, plaintext in (
        ("feedbackreport.summary", _FEEDBACK_SUMMARY),
        ("feedbackreport.intent", _FEEDBACK_INTENT),
        ("feedbackreport.expected", _FEEDBACK_EXPECTED),
        ("feedbackreport.actual", _FEEDBACK_ACTUAL),
    ):
        _assert_ciphertext_of(await _raw(db_session, column), plaintext, column)


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_an_operator_note_is_ciphertext_in_the_raw_column(
    db_session: AsyncSession,
) -> None:
    """An administrator's triage note is stored the way the report it annotates is."""
    user_id = await _user(db_session)
    report = FeedbackReport(
        user_id=user_id,
        public_id="FB-34567892",
        category="broken",
        impact="blocked",
        platform="ios",
        viewport_class="compact",
        summary=_FEEDBACK_SUMMARY,
        screen="habits.shelf",
        app_build="1.4.2",
    )
    db_session.add(report)
    await db_session.commit()
    db_session.add(FeedbackNote(report_id=report.id or 0, body=_OPERATOR_NOTE))
    await db_session.commit()

    _assert_ciphertext_of(
        await _raw(db_session, "feedbacknote.body"), _OPERATOR_NOTE, "feedbacknote.body"
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
async def test_a_report_filed_without_the_optional_answers_stores_null(
    db_session: AsyncSession,
) -> None:
    """Three of the four prose slots are optional; encryption must not fill them.

    A one-line praise report leaves ``intent``, ``expected`` and ``actual``
    unset, which is the common shape rather than the edge case. A NULL turned
    into a ciphertext token would hand every such reporter three empty strings
    back through their own export.
    """
    user_id = await _user(db_session)
    db_session.add(
        FeedbackReport(
            user_id=user_id,
            public_id="FB-34567892",
            category="praise",
            impact="not_applicable",
            platform="web",
            viewport_class="regular",
            summary=_FEEDBACK_SUMMARY,
            screen="course.reader",
            app_build="1.4.2",
        )
    )
    await db_session.commit()

    for column in ("feedbackreport.intent", "feedbackreport.expected", "feedbackreport.actual"):
        assert await _raw(db_session, column) is None, column


# ---------------------------------------------------------------------------
# Schema-driven raw canary (#3058): one case per encrypted column, generated
# from the inventory rather than written by hand, so a column added tomorrow is
# read raw the day it lands.
# ---------------------------------------------------------------------------

_SCHEMA_ENCRYPTED = encrypted_columns()


def _canary(target: EncryptedColumn) -> str:
    """A per-column sentence, so a value copied into the wrong column is visible."""
    return f"canary for {target.qualified}: what I would not say aloud"


def test_every_encrypted_table_has_a_row_factory() -> None:
    """A new encrypted table must teach the canary how to build a row, or fail here."""
    assert set(ROW_FACTORIES) == {target.table for target in _SCHEMA_ENCRYPTED}


@pytest.mark.asyncio
@pytest.mark.usefixtures("_keyed")
@pytest.mark.parametrize("target", _SCHEMA_ENCRYPTED, ids=lambda target: target.qualified)
async def test_every_encrypted_column_stores_ciphertext(
    db_session: AsyncSession, target: EncryptedColumn
) -> None:
    """Written through the ORM, the stored bytes are marked ciphertext of the canary."""
    row_id = await insert_row(
        db_session,
        target.table,
        lambda column: _canary(EncryptedColumn(target.table, column)),
    )
    await db_session.commit()

    raw = raw_table(target)
    stored = (
        await db_session.execute(select(raw.c[target.column]).where(raw.c[ROW_ID_COLUMN] == row_id))
    ).scalar_one()

    _assert_ciphertext_of(stored, stored_plaintext(target, _canary(target)), target.qualified)
