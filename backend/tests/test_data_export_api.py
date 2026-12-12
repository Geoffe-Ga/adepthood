"""End-to-end contract for ``GET /users/me/export`` — take your writing with you.

GDPR Art. 20 asks for portability; a journal-first product asking people to
trust it with their most private sentences owes the same thing for its own
reasons. These tests pin the observable half of that promise: the route exists,
it answers only for the caller, it emits what the user wrote rather than what
the database stores, it keeps streaming past the size where a single buffered
response would stop working, and the fact that an export happened is recorded
without any of what it contained.

The exhaustive "which tables are in scope" half lives in
``test_data_export_manifest.py``, which drives the schema itself rather than a
hand-maintained list.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Any
from unittest.mock import AsyncMock

import pytest
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import SQLModel

from domain.data_export import EXPORT_PAGE_SIZE, MANIFEST, Included, Omitted
from main import app
from models.journal_entry import JournalEntry
from routers.data_export import _VAULT_FILENAME
from services import journal_encryption as je
from services.data_export import ExportSubject, stream_json_export
from services.habit_goblin_client import (
    HabitGoblinUnavailableError,
    HttpHabitGoblinClient,
    get_habit_goblin_client,
)
from tests.helpers.feedback_triage import make_account, seed_report

_EXPORT_PATH = "/users/me/export"
_JOURNAL_MARKDOWN_PATH = "/users/me/export/journal.md"

# What each download actually puts on the wire. The published document has to
# say the same thing, or every consumer generated from it -- client, contract
# test, fuzzer -- is told to expect a body the route never sends.
_DOWNLOAD_MEDIA_TYPES = (
    (_EXPORT_PATH, "application/json"),
    (_JOURNAL_MARKDOWN_PATH, "text/markdown"),
)

_PASSWORD = "securepassword123"  # pragma: allowlist secret

# The marker real ciphertext carries. Spelled out rather than imported from the
# private constant so this file pins the shape an export must never contain.
_CIPHERTEXT_MARKER = "enc::v1::"

_MINE = "The sentence I would least like a database dump to be able to read."
_MY_TITLE = "What I could not say out loud"
_THEIRS = "A stranger's confession, which is none of my business."

# The one log line an export is allowed to emit, matched exactly so a future
# line that narrates more than a count cannot hide behind it.
_EXPORT_LOG_EVENT = "data_exported"


@pytest.fixture
def keyed(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Configure a throwaway encryption key for the duration of one test.

    The key registry is process-cached on purpose (rotation is a deploy-time
    operation), so it is reset on both sides or later tests read the wrong
    answer.
    """
    monkeypatch.setenv(je.KEYS_ENV_VAR, Fernet.generate_key().decode())
    je.reset_cache()
    yield
    je.reset_cache()


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Create a user; return ``(auth headers, user id)``."""
    resp = await client.post(
        "/auth/signup",
        json={"email": f"{username}@example.com", "password": _PASSWORD},
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, data["user_id"]


async def _write_entry(client: AsyncClient, headers: dict[str, str], message: str) -> int:
    """Write one journal entry through the real write path; return its id."""
    resp = await client.post(
        "/journal/",
        json={"message": message, "classification": "personal"},
        headers=headers,
    )
    assert resp.status_code in {HTTPStatus.OK, HTTPStatus.CREATED}
    return int(resp.json()["id"])


async def _title_entry(client: AsyncClient, headers: dict[str, str], entry_id: int) -> None:
    """Give an entry a title, which is encrypted at rest alongside its body."""
    resp = await client.patch(
        f"/journal/{entry_id}",
        json={"title": _MY_TITLE},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK


async def _export(client: AsyncClient, headers: dict[str, str]) -> tuple[str, dict[str, Any]]:
    """Fetch the JSON export; return the raw text and the parsed document."""
    resp = await client.get(_EXPORT_PATH, headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text
    return resp.text, json.loads(resp.text)


def _records(document: dict[str, Any], key: str) -> list[dict[str, Any]]:
    """The rows the export filed under one collection name."""
    records: dict[str, list[dict[str, Any]]] = document["records"]
    return records[key]


@pytest.mark.asyncio
async def test_export_returns_the_callers_own_writing(async_client: AsyncClient) -> None:
    """The document names the account and carries the entry it just wrote."""
    headers, _ = await _signup(async_client, "exporter")
    await _write_entry(async_client, headers, _MINE)

    raw, document = await _export(async_client, headers)

    assert document["format"] == "adepthood-export"
    assert document["format_version"] >= 1
    assert _records(document, "account")[0]["email"] == "exporter@example.com"
    assert [entry["message"] for entry in _records(document, "journal_entries")] == [_MINE]
    assert _MINE in raw


@pytest.mark.asyncio
async def test_export_includes_authoritative_habit_goblin_snapshot(
    async_client: AsyncClient,
) -> None:
    """The main archive carries the independently owned Habit-domain graph."""
    headers, user_id = await _signup(async_client, "authoritative-habits")
    authoritative = {
        "format": "habit-goblin-export",
        "format_version": 1,
        "habits": [{"habit": {"id": "habit-service-owned"}, "events": []}],
    }
    habit_goblin = AsyncMock(spec=HttpHabitGoblinClient)
    habit_goblin.export_account.return_value = authoritative
    app.dependency_overrides[get_habit_goblin_client] = lambda: habit_goblin
    try:
        _, document = await _export(async_client, headers)
    finally:
        app.dependency_overrides.pop(get_habit_goblin_client, None)

    habit_goblin.export_account.assert_awaited_once_with(user_id=user_id)
    assert document["authoritative_habits"] == {
        "source": "habit-goblin",
        "complete": True,
        "export": authoritative,
    }


@pytest.mark.asyncio
async def test_export_marks_authoritative_habits_incomplete_when_service_is_unavailable(
    async_client: AsyncClient,
) -> None:
    """A partial archive never silently presents itself as the whole account."""
    headers, _ = await _signup(async_client, "unavailable-habits")
    habit_goblin = AsyncMock(spec=HttpHabitGoblinClient)
    habit_goblin.export_account.side_effect = HabitGoblinUnavailableError
    app.dependency_overrides[get_habit_goblin_client] = lambda: habit_goblin
    try:
        _, document = await _export(async_client, headers)
    finally:
        app.dependency_overrides.pop(get_habit_goblin_client, None)

    assert document["authoritative_habits"] == {
        "source": "habit-goblin",
        "complete": False,
        "export": None,
        "incomplete_reason": "service_unavailable",
    }


@pytest.mark.asyncio
async def test_export_is_offered_as_a_downloadable_file(async_client: AsyncClient) -> None:
    """The response is a named attachment, not a page the caller must save by hand."""
    headers, _ = await _signup(async_client, "attachment")

    resp = await async_client.get(_EXPORT_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.headers["content-type"].startswith("application/json")
    assert "attachment" in resp.headers["content-disposition"]
    assert ".json" in resp.headers["content-disposition"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("keyed")
async def test_export_emits_plaintext_and_never_ciphertext(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """The star of this file: an export must decrypt, not copy the column.

    The raw-column assertion is what keeps the rest of it honest. Without it a
    reader could not tell whether the export decrypted anything or whether the
    database simply had nothing encrypted to begin with, and the test would
    stay green against an export that shipped ciphertext.
    """
    headers, _ = await _signup(async_client, "cipher")
    entry_id = await _write_entry(async_client, headers, _MINE)
    await _title_entry(async_client, headers, entry_id)

    stored = await db_session.execute(
        text("SELECT message, title FROM journalentry WHERE id = :id"),
        {"id": entry_id},
    )
    at_rest = stored.one()
    assert at_rest.message.startswith(_CIPHERTEXT_MARKER)
    assert at_rest.title.startswith(_CIPHERTEXT_MARKER)

    raw, document = await _export(async_client, headers)

    assert _CIPHERTEXT_MARKER not in raw
    entry = _records(document, "journal_entries")[0]
    assert entry["message"] == _MINE
    assert entry["title"] == _MY_TITLE


@pytest.mark.asyncio
async def test_export_excludes_another_accounts_writing(async_client: AsyncClient) -> None:
    """User A's export can contain nothing of user B's, and vice versa."""
    mine, _ = await _signup(async_client, "mine")
    theirs, _ = await _signup(async_client, "theirs")
    await _write_entry(async_client, mine, _MINE)
    await _write_entry(async_client, theirs, _THEIRS)

    raw, document = await _export(async_client, mine)

    assert _THEIRS not in raw
    assert "theirs@example.com" not in raw
    assert [entry["message"] for entry in _records(document, "journal_entries")] == [_MINE]
    assert [row["email"] for row in _records(document, "account")] == ["mine@example.com"]


@pytest.mark.asyncio
async def test_export_never_exposes_a_credential(async_client: AsyncClient) -> None:
    """The account's own password hash is not part of "everything you wrote"."""
    headers, _ = await _signup(async_client, "secretless")

    raw, document = await _export(async_client, headers)

    assert "password_hash" not in raw
    assert "password_hash" not in _records(document, "account")[0]


@pytest.mark.asyncio
async def test_export_requires_authentication(async_client: AsyncClient) -> None:
    """There is no anonymous export: the subject comes from the token alone."""
    resp = await async_client.get(_EXPORT_PATH)

    assert resp.status_code in {HTTPStatus.UNAUTHORIZED, HTTPStatus.FORBIDDEN}


@pytest.mark.asyncio
async def test_export_reaches_past_a_single_page_of_a_long_corpus(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A corpus larger than one read page comes back whole, not truncated."""
    headers, user_id = await _signup(async_client, "prolific")
    written = EXPORT_PAGE_SIZE + 5
    start = datetime.now(UTC) - timedelta(days=written)
    db_session.add_all(
        [
            JournalEntry(
                sender="user",
                user_id=user_id,
                message=f"Entry number {index}.",
                timestamp=start + timedelta(days=index),
            )
            for index in range(written)
        ],
    )
    await db_session.commit()

    _, document = await _export(async_client, headers)

    entries = _records(document, "journal_entries")
    assert len(entries) == written
    assert {entry["message"] for entry in entries} == {
        f"Entry number {index}." for index in range(written)
    }


@pytest.mark.asyncio
async def test_export_is_produced_incrementally_not_buffered_whole(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Bytes are ready before the last row is read, so no gateway waits on the total.

    A buffered response for a long-tenured account is the failure mode this
    design exists to avoid: it works for a new account and times out for the
    person with the most to lose. The claim is asserted against the generator
    rather than against the response, because the in-process test transport
    collects the whole body before handing any of it back and would report a
    buffered archive and a streamed one identically.
    """
    _, user_id = await _signup(async_client, "streamer")
    written = EXPORT_PAGE_SIZE + 5
    db_session.add_all(
        [
            JournalEntry(sender="user", user_id=user_id, message=f"Entry {index}.")
            for index in range(written)
        ],
    )
    await db_session.commit()

    archive = stream_json_export(
        db_session,
        ExportSubject(user_id=user_id, email="streamer@example.com"),
    )
    opening = await anext(archive)
    rest = [chunk async for chunk in archive]

    # The archive describes itself before a single row has been fetched.
    assert '"format":"adepthood-export"' in opening
    # And every row is its own chunk, so nothing is assembled whole in memory.
    assert len(rest) > written
    assert json.loads(opening + "".join(rest))["format"] == "adepthood-export"


@pytest.mark.asyncio
async def test_export_records_a_content_free_audit_event(
    async_client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """That an export happened is auditable; what it said is not logged."""
    headers, user_id = await _signup(async_client, "audited")
    await _write_entry(async_client, headers, _MINE)

    with caplog.at_level(logging.INFO):
        await _export(async_client, headers)

    emitted = "\n".join(record.getMessage() for record in caplog.records)
    assert _MINE not in emitted
    events = [record for record in caplog.records if record.getMessage() == _EXPORT_LOG_EVENT]
    assert len(events) == 1
    assert events[0].__dict__["user_id"] == user_id
    assert events[0].__dict__["records_exported"] > 0


@pytest.mark.asyncio
@pytest.mark.usefixtures("keyed")
async def test_journal_markdown_is_readable_prose_not_ciphertext(
    async_client: AsyncClient,
) -> None:
    """The companion format a person can read without a JSON viewer."""
    headers, _ = await _signup(async_client, "reader")
    entry_id = await _write_entry(async_client, headers, _MINE)
    await _title_entry(async_client, headers, entry_id)

    resp = await async_client.get(_JOURNAL_MARKDOWN_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.headers["content-type"].startswith("text/markdown")
    assert "attachment" in resp.headers["content-disposition"]
    assert _CIPHERTEXT_MARKER not in resp.text
    assert resp.text.startswith("# ")
    assert _MY_TITLE in resp.text
    assert _MINE in resp.text


@pytest.mark.asyncio
async def test_journal_markdown_excludes_another_accounts_writing(
    async_client: AsyncClient,
) -> None:
    """The Markdown path is scoped to the caller exactly as the JSON path is."""
    mine, _ = await _signup(async_client, "mdmine")
    theirs, _ = await _signup(async_client, "mdtheirs")
    await _write_entry(async_client, mine, _MINE)
    await _write_entry(async_client, theirs, _THEIRS)

    resp = await async_client.get(_JOURNAL_MARKDOWN_PATH, headers=mine)

    assert resp.status_code == HTTPStatus.OK
    assert _MINE in resp.text
    assert _THEIRS not in resp.text


@pytest.mark.asyncio
async def test_journal_markdown_leaves_out_entries_the_user_deleted(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A deleted entry is not offered back as if it were still in the journal."""
    headers, user_id = await _signup(async_client, "tidy")
    db_session.add(
        JournalEntry(
            sender="user",
            user_id=user_id,
            message=_THEIRS,
            deleted_at=datetime.now(UTC),
        ),
    )
    await db_session.commit()
    await _write_entry(async_client, headers, _MINE)

    resp = await async_client.get(_JOURNAL_MARKDOWN_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert _MINE in resp.text
    assert _THEIRS not in resp.text


@pytest.mark.asyncio
async def test_journal_markdown_requires_authentication(async_client: AsyncClient) -> None:
    """Same door, same lock."""
    resp = await async_client.get(_JOURNAL_MARKDOWN_PATH)

    assert resp.status_code in {HTTPStatus.UNAUTHORIZED, HTTPStatus.FORBIDDEN}


@pytest.mark.asyncio
async def test_the_json_archive_leaves_out_entries_the_user_deleted(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Deleting writing has to mean the same thing in both files.

    The Markdown route already honours this. The JSON route pages every
    included table through one generic query, so a soft-delete column it does
    not know about is a row it hands back -- decrypted, from an archive the
    person asked for by pressing "export everything".
    """
    headers, user_id = await _signup(async_client, "tidyjson")
    db_session.add(
        JournalEntry(
            sender="user",
            user_id=user_id,
            message=_THEIRS,
            deleted_at=datetime.now(UTC),
        ),
    )
    await db_session.commit()
    await _write_entry(async_client, headers, _MINE)

    resp = await async_client.get(_EXPORT_PATH, headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert _MINE in resp.text
    assert _THEIRS not in resp.text


@pytest.mark.asyncio
@pytest.mark.parametrize(("path", "expected_media_type"), _DOWNLOAD_MEDIA_TYPES)
async def test_each_download_declares_the_media_type_it_sends(
    async_client: AsyncClient,
    path: str,
    expected_media_type: str,
) -> None:
    """The document's 200 media type is exactly the one the live response sends.

    Asserted as an equality on the declared key set rather than a prefix match,
    because a prefix match is what the older header assertions in this file do
    and it is precisely what cannot tell a truthful declaration from a
    convenient one. A stray ``application/json`` published alongside
    ``text/markdown`` fails here, and so does declaring only JSON for a route
    that streams Markdown.
    """
    declared = app.openapi()["paths"][path]["get"]["responses"]["200"]["content"]
    assert set(declared) == {expected_media_type}

    subtype = expected_media_type.split("/")[1]
    headers, _ = await _signup(async_client, f"declares{subtype}")
    resp = await async_client.get(path, headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    sent = resp.headers["content-type"].split(";")[0].strip().lower()
    assert sent == expected_media_type


_FEEDBACK_SUMMARY = "The habit card vanished the moment I accepted the offer."
_FEEDBACK_INTENT = "I was trying to log the sit I had just finished."
_WRITE_IDEMPOTENCY_KEY = "export-journal-write-0001"  # pragma: allowlist secret


@pytest.mark.asyncio
async def test_a_keyed_journal_entry_and_prompt_answer_export_without_their_retry_token(
    async_client: AsyncClient,
) -> None:
    """The writing comes out; the digest of the key it was sent under does not (#2936).

    ``idem_key`` is transport bookkeeping, like the feedback report's: it names
    no thing the account wrote, and a digest in an archive answers no question
    a person asks about their own data.
    """
    headers, _ = await _signup(async_client, "keyed_writer_exporter")
    keyed = {**headers, "Idempotency-Key": _WRITE_IDEMPOTENCY_KEY}
    entry = await async_client.post("/journal/", json={"message": "A keyed page."}, headers=keyed)
    answer = await async_client.post(
        "/prompts/1/respond", json={"response": "A keyed answer."}, headers=keyed
    )
    assert (entry.status_code, answer.status_code) == (HTTPStatus.CREATED, HTTPStatus.CREATED)

    _, document = await _export(async_client, headers)

    entries = _records(document, "journal_entries")
    responses = _records(document, "prompt_responses")
    assert {row["message"] for row in entries} >= {"A keyed page."}
    assert [row["response"] for row in responses] == ["A keyed answer."]
    assert all("idem_key" not in row for row in entries)
    assert all("idem_key" not in row for row in responses)


_FEEDBACK_IDEMPOTENCY_KEY = "export-round-trip-0001"  # pragma: allowlist secret


@pytest.mark.asyncio
async def test_a_submitted_beta_report_round_trips_into_the_archive_as_plaintext(
    async_client: AsyncClient,
) -> None:
    """A report the account filed comes back out whole, and readable.

    Encrypted at rest and decrypted on the way out, exactly like the journal.
    The retry token the client sent is the one thing withheld -- it is transport
    bookkeeping rather than something the account wrote, and a hashed digest in
    an archive answers no question a person has about their own data.
    """
    headers, _ = await _signup(async_client, "feedback_exporter")
    payload = {
        "category": "broken",
        "impact": "blocked",
        "summary": _FEEDBACK_SUMMARY,
        "intent": _FEEDBACK_INTENT,
        "context": {
            "screen": "habits.grid",
            "platform": "ios",
            "app_build": "1.4.2",
            "viewport_class": "compact",
        },
    }
    filed = await async_client.post(
        "/feedback/",
        json=payload,
        headers={**headers, "Idempotency-Key": _FEEDBACK_IDEMPOTENCY_KEY},
    )
    assert filed.status_code == HTTPStatus.CREATED

    raw, document = await _export(async_client, headers)

    reports = _records(document, "feedback_reports")
    assert [report["summary"] for report in reports] == [_FEEDBACK_SUMMARY]
    assert reports[0]["intent"] == _FEEDBACK_INTENT
    assert reports[0]["public_id"] == filed.json()["public_id"]
    assert "idem_key" not in reports[0]
    assert "user_id" not in reports[0]
    assert _CIPHERTEXT_MARKER not in raw


# What a report row in the archive carries once an operator has triaged it:
# what the account filed, and nothing the operator added (#2900).
_EXPORTED_REPORT_KEYS = frozenset(
    {
        "id",
        "public_id",
        "category",
        "impact",
        "platform",
        "viewport_class",
        "summary",
        "intent",
        "expected",
        "actual",
        "screen",
        "control",
        "app_build",
        "locale",
        "correlation_id",
        "created_at",
    }
)
_OPERATOR_NOTE_SENTINEL = "OPERATOR-NOTE-SENTINEL-NEVER-EXPORTED"


@pytest.mark.asyncio
async def test_the_export_after_triage_carries_no_operator_state(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Status, duplicate link, notes and the trail stay with the operator."""
    reporter = await make_account(db_session, "reviewed_exporter@example.com")
    admin = await make_account(db_session, "triaging_admin@example.com", admin=True)
    canonical = await seed_report(db_session, reporter.user_id)
    report = await seed_report(db_session, reporter.user_id)
    actions = f"/admin/feedback/{report.public_id}/actions"
    for command in (
        {"action": "transition", "status": "triaged"},
        {"action": "link_duplicate", "target_public_id": canonical.public_id},
        {"action": "add_note", "body": _OPERATOR_NOTE_SENTINEL},
    ):
        response = await async_client.post(actions, json=command, headers=admin.headers)
        assert response.status_code == HTTPStatus.OK, response.text

    raw, document = await _export(async_client, reporter.headers)

    assert _OPERATOR_NOTE_SENTINEL not in raw
    assert '"triaged"' not in raw
    reports = _records(document, "feedback_reports")
    assert len(reports) == 2
    for row in reports:
        assert set(row) == _EXPORTED_REPORT_KEYS
    included = {rule.key for rule in MANIFEST.values() if isinstance(rule, Included)}
    assert set(document["records"]) == included
    assert isinstance(MANIFEST["feedbacknote"], Omitted)
    assert isinstance(MANIFEST["feedbacktriageevent"], Omitted)


@pytest.mark.asyncio
async def test_the_writing_timer_habit_link_is_exported_as_the_habit_id(
    async_client: AsyncClient,
) -> None:
    """The habit a writer linked to the timer is a choice they made, so it goes with them (#2861).

    It is exported as the habit's id, which names a row in the same archive's
    ``habits`` collection. The one-time interface flags beside it on the same
    row are the app's memory of a session, and stay behind.
    """
    headers, _ = await _signup(async_client, "linked_exporter")
    habit = await async_client.post(
        "/habits/",
        json={
            "name": "Morning pages",
            "icon": "✍️",
            "start_date": "2024-01-01",
            "energy_cost": 1,
            "energy_return": 2,
            # A writing link needs timer units (#3150).
            "goals": {
                "target_unit": "minutes",
                "frequency": 1,
                "frequency_unit": "per_day",
                "low": 10,
                "clear": 20,
                "stretch": 45,
            },
        },
        headers=headers,
    )
    habit_id = int(habit.json()["id"])
    linked = await async_client.patch(
        "/ui-flags", json={"writing_session_habit_id": habit_id}, headers=headers
    )
    assert linked.status_code == HTTPStatus.OK

    _, document = await _export(async_client, headers)

    rows = _records(document, "writing_timer")
    assert [row["writing_session_habit_id"] for row in rows] == [habit_id]
    assert habit_id in {row["id"] for row in _records(document, "habits")}
    assert all("has_seen_welcome" not in row for row in rows)
    assert all("energy_scaffolding_archived" not in row for row in rows)


# --------------------------------------------------------------------------
# The reasons under ``not_included`` are copy the account holder reads (#3829)
# --------------------------------------------------------------------------

# "vault" as a word of prose, or the internal product name. What stays is what
# is not prose: the export route ``/users/me/export/vault`` and the collection
# key ``vault_agents``, each fenced by the slash or underscore beside it.
_INTERNAL_NAME_IN_PROSE = re.compile(r"Creek|(?<![\w/])[Vv]aults?(?![\w/])")

# Every reason that named the vault or Creek before it was reworded. The key
# each is filed under is a table name, and none of them moved.
_REWORDED_REASON_KEYS = (
    "journalwithdrawalnote",
    "journalwithdrawalobligation",
    "oauth_authorization_code",
    "oauth_client",
    "oauth_refresh_token",
    "uservaultconfig",
    "vaultactivation",
    "vaultbulkimportrun",
    "vaultclassificationkey",
    "vaultpipelinefollowup",
    "vaultpipelinerun",
    "voicedraftretraction",
)

# Collection names and field names that spell "vault". They are identifiers a
# reader's own tooling may key on, so the rewording left every one alone.
_VAULT_NAMED_FIELDS = {
    "vault_agents": (),
    "journal_entries": ("vault_destination",),
    "upload_receipts": ("vault_ref", "vault_status"),
}


@pytest.mark.asyncio
async def test_the_archive_says_why_it_leaves_things_out_in_the_apps_own_words(
    async_client: AsyncClient,
) -> None:
    """A downloaded archive's ``not_included`` never says "vault" or "Creek" as prose.

    The reasons are written into the file the account holder opens, so they are
    held to the app's names: the writing is the Corpus, and the place is where
    it is kept.
    """
    headers, _ = await _signup(async_client, "reasons")

    _, document = await _export(async_client, headers)

    reasons: dict[str, str] = document["not_included"]
    offenders = {
        name: reason for name, reason in reasons.items() if _INTERNAL_NAME_IN_PROSE.search(reason)
    }
    assert offenders == {}
    assert reasons["uservaultconfig"].startswith(
        "What the account connected to keep its Corpus, and the key that opens it."
    )
    assert "GET /users/me/export/vault" in reasons["uservaultconfig"]
    assert "the vault_agents collection" in reasons["oauth_refresh_token"]


def test_the_naming_guard_on_reasons_flags_prose_and_spares_identifiers() -> None:
    """The guard fails on the words it retired and passes the route and the key."""
    assert _INTERNAL_NAME_IN_PROSE.search("The Creek Vault the account connected")
    assert _INTERNAL_NAME_IN_PROSE.search("for a managed vault that is")
    assert _INTERNAL_NAME_IN_PROSE.search("whether that vault confirmed it.")
    assert not _INTERNAL_NAME_IN_PROSE.search("by GET /users/me/export/vault, so")
    assert not _INTERNAL_NAME_IN_PROSE.search("the vault_agents collection already carries")


@pytest.mark.asyncio
async def test_rewording_the_reasons_moved_no_key_collection_field_or_file_name(
    async_client: AsyncClient,
) -> None:
    """Only sentences changed: the archive's keys and the downloads' names did not."""
    headers, _ = await _signup(async_client, "shape")

    _, document = await _export(async_client, headers)
    vault_download = await async_client.get(f"{_EXPORT_PATH}/vault", headers=headers)

    assert list(document) == [
        "format",
        "format_version",
        "exported_at",
        "records",
        "authoritative_habits",
        "not_included",
    ]
    assert set(_REWORDED_REASON_KEYS) <= set(document["not_included"])
    assert set(document["not_included"]) == {
        name for name, rule in MANIFEST.items() if isinstance(rule, Omitted)
    }
    for collection, fields in _VAULT_NAMED_FIELDS.items():
        assert collection in document["records"]
        table, rule = next(
            (table, rule)
            for table, rule in MANIFEST.items()
            if isinstance(rule, Included) and rule.key == collection
        )
        exported = set(SQLModel.metadata.tables[table].columns.keys()) - rule.dropped()
        assert set(fields) <= exported
    assert _VAULT_FILENAME == ("adepthood-vault", "json")
    # No vault is connected, so the vault file is refused, by the same route.
    assert vault_download.status_code == HTTPStatus.NOT_FOUND
    assert vault_download.json()["detail"] == "vault_not_connected"
