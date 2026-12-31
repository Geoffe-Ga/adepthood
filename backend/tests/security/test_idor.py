"""IDOR matrix — every owned-resource endpoint returns 403, not 404, for cross-user access.

Each parametrised case exercises one HTTP method on one resource type:
Alice creates the row, Bob calls the endpoint with Alice's id.  The
endpoint MUST return 403 ``forbidden`` so the auth-failure path is
distinguishable in audit logs and so a future change cannot silently
collapse the cross-user branch back into 404.

Per the BUG-T7 remediation (prompt ``07-normalize-idor-ordering``):

- Genuinely missing rows still 404 (sibling tests in each
  ``test_<resource>_api.py``).
- Rows that exist but belong to another user 403, never 404 — EXCEPT the
  enumeration-safe resources (goals, marginalia, journal entries, and beta
  feedback receipts) which deliberately collapse the cross-user branch to 404
  on every method.  Feedback receipts are the fourth because their handle is a
  minted public reference rather than a row id: a 403 on a real reference would
  confirm that a guessed one names an existing report, which is exactly the
  enumeration the 403 exists to make auditable elsewhere.  The audit row is
  written either way, so the distinction survives where an attacker cannot read
  it.
- Course content is a shared catalog rather than a per-user resource;
  its enumeration oracle (BUG-COURSE-004) is closed by masking the
  locked branch as 404 instead.  That mask is asserted in
  ``test_course_api.py`` and revisited here so a regression on either
  side surfaces in the security suite.

Also asserts that no owned-resource response DTO echoes ``user_id``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import jwt
import pytest
from httpx import AsyncClient, Response
from sqlalchemy import ColumnElement, func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select, update

from content_config import content_ref
from dependencies.creek_vault import vault_destination_fingerprint
from domain.frequencies import Frequency
from models.agent_grant import AgentGrant
from models.auth_identity import AuthIdentity
from models.completion_suggestion import (
    CompletionSuggestion,
    CompletionTargetType,
    SuggestionStatus,
)
from models.corpus_fragment import CorpusFragment
from models.corpus_invitation_state import CorpusInvitationState
from models.corpus_sweep import CorpusSweep
from models.course_stage import CourseStage
from models.feedback import FeedbackReport
from models.feedback_triage import FeedbackNote, FeedbackTriageEvent
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.goal_log_event import GoalLogEvent
from models.habit import Habit
from models.journal_entry import JournalClassification, JournalEntry
from models.journal_withdrawal_obligation import JournalWithdrawalObligation
from models.marginalia import Marginalia, MarginaliaKind
from models.metta_return_arc import MettaReturnArc
from models.metta_return_habit_release import MettaReturnHabitRelease
from models.metta_return_habit_rescore import MettaReturnHabitRescore
from models.oauth_authorization_code import OAuthAuthorizationCode
from models.oauth_refresh_token import OAuthRefreshToken
from models.practice import Practice
from models.practice_session import PracticeSession
from models.promoted_quote import PromotedQuote, PromotedQuoteSourceKind
from models.prompt_dismissal import PromptDismissal
from models.prompt_response import PromptResponse
from models.stage_content import StageContent
from models.stage_progress import StageProgress
from models.upload_receipt import RECEIPT_VAULT_STATUSES, UploadReceipt
from models.user import User
from models.user_practice import UserPractice
from models.user_ui_flags import UserUiFlags
from models.user_vault_config import UserVaultConfig
from models.vault_access_row import VaultAccessRow
from models.vault_activation import VaultActivation, VaultActivationState
from models.vault_bulk_import_run import VaultBulkImportRun
from models.vault_operator_grant import VaultOperatorGrantEvent
from models.vault_pipeline_run import VaultPipelineRun
from routers.auth import get_current_user
from security.idempotency import hash_idem_key
from services import clerk_sessions, clerk_sign_in, corpus_sort_run, vault_bulk_import_run
from services import frequency_classification as fc
from services.content_repository import (
    ContentRepository,
    reset_content_repository_for_tests,
    set_content_repository_for_tests,
)
from services.creek_vault_agent_connection import reset_agent_discovery_cache
from services.creek_vault_client import HttpCreekVaultClient
from services.journal_retention import PURGE_MIN_RETENTION_DAYS
from services.oauth_authorization import OAUTH_ISSUER_ENV_VAR
from services.user_vault_config import store_vault_config
from services.vault_agent_activity_copy import ACTIVITY_SOMETHING_ELSE
from services.workshop_assertions import WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR
from tests.helpers import oauth as oauth_flow
from tests.helpers.feedback_triage import (
    DRAFT_BODY,
    make_account,
    report_state,
    row_count,
    seed_report,
)
from tests.support.account_service_stand_in import running_account_service
from tests.support.clerk_stand_in import CLIENT_ID, running_stand_in, s256

# Severity: probe attempts use a sentinel id well above any seeded row so
# the missing-row branch is the same code path as a malicious enumeration.
_DEFINITELY_MISSING_ID = 999_999


@pytest.mark.asyncio
async def test_cross_owner_check_in_persists_neither_aggregate_nor_log_event(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Keep the goal's enumeration-safe 404 and leave both write tables empty."""
    owner = await make_account(db_session, "event-owner@example.com")
    other = await make_account(db_session, "event-other@example.com")
    habit = Habit(user_id=owner.user_id, **{**_HABIT_PAYLOAD, "start_date": date(2024, 1, 1)})
    db_session.add(habit)
    await db_session.flush()
    goal = Goal(
        habit_id=habit.id,
        title="Water",
        tier="clear",
        target=8,
        target_unit="cups",
        frequency=1,
        frequency_unit="per_day",
    )
    db_session.add(goal)
    await db_session.commit()
    response = await async_client.post(
        "/goal_completions/",
        headers=other.headers,
        json={"goal_id": goal.id, "completed_units": 2, "source": "practice_link"},
    )
    assert response.status_code == HTTPStatus.NOT_FOUND
    assert (await db_session.execute(select(GoalCompletion))).scalars().all() == []
    assert (await db_session.execute(select(GoalLogEvent))).scalars().all() == []


_JOURNAL_PROBE_MESSAGE = "A perfectly ordinary entry."

# A backlog larger than one, so a stranger's zero cannot coincide with a
# miscount of a single row.
_SWEEP_BACKLOG = 2

# A classifier reply naming one position, and words only Alice wrote, so their
# presence in any provider prompt Bob's pass sent could only mean a crossing.
_SWEEP_CLASSIFIED_REPLY = json.dumps(
    {"weights": {Frequency.F5.value: 0.9}, "overall_confidence": 0.9}
)
_SWEEP_ALICE_WORDS = "alice-only-backlog-sentinel"

_HABIT_PAYLOAD: dict[str, object] = {
    "name": "Drink Water",
    "icon": "💧",
    "start_date": "2024-01-01",
    "energy_cost": 1,
    "energy_return": 2,
}

# A habit a timer may log to (#3150): its goals count minutes, per day.
_TIMER_GOALS: dict[str, object] = {
    "target_unit": "minutes",
    "frequency": 1,
    "frequency_unit": "per_day",
    "low": 10,
    "clear": 20,
    "stretch": 45,
}
_LINKABLE_HABIT_PAYLOAD: dict[str, object] = {**_HABIT_PAYLOAD, "goals": _TIMER_GOALS}

_PRACTICE_DEFAULTS: dict[str, object] = {
    "stage_number": 1,
    "name": "Meditation",
    "description": "Sit quietly",
    "instructions": "Close your eyes and breathe",
    "default_duration_minutes": 10,
    "approved": True,
    "mode": "meditation_timer",
    "mode_config": {
        "mode": "meditation_timer",
        "duration_minutes": 10,
        "start_bell": True,
        "halfway_bell": False,
        "end_bell": True,
    },
}


async def _signup(client: AsyncClient, username: str) -> tuple[dict[str, str], int]:
    """Create a user and return (auth headers, user_id)."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    return {"Authorization": f"Bearer {body['token']}"}, body["user_id"]


async def _dismissal_owners(session: AsyncSession) -> list[int]:
    """Every ``promptdismissal`` row's owner, ascending — the whole table, per test.

    ``populate_existing=True`` so a row the request wrote through its own
    session is read from the database rather than from this session's identity
    map, which is what makes "no row was persisted" an assertion about storage
    instead of about caching.
    """
    owners = (
        (
            await session.execute(
                select(col(PromptDismissal.user_id))
                .order_by(col(PromptDismissal.user_id))
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    return list(owners)


async def _promote(session: AsyncSession, username: str) -> None:
    """Flip ``is_admin`` so the caller may publish a shared template."""
    await session.execute(
        update(User).where(col(User.email) == f"{username}@example.com").values(is_admin=True)
    )
    await session.commit()


def _goal_put_payload(goal: dict[str, object]) -> dict[str, object]:
    """Rebuild the full-replace ``PUT /goals/{id}`` body from an API-returned goal."""
    return {
        field: goal[field]
        for field in (
            "title",
            "tier",
            "target",
            "target_unit",
            "frequency",
            "frequency_unit",
            "is_additive",
        )
    }


async def _seed_practice(db_session: AsyncSession, **overrides: object) -> Practice:
    """Insert a practice row directly through the ORM."""
    fields = {**_PRACTICE_DEFAULTS, **overrides}
    practice = Practice(**fields)
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)
    return practice


async def _create_user_practice(
    client: AsyncClient,
    db_session: AsyncSession,
    headers: dict[str, str],
    user_id: int,
    *,
    practice_name: str | None = None,
) -> int:
    """Seed a practice the user owns (via UserPractice) and return its id.

    ``practice_name`` must be supplied when one test seeds two of these: the
    preset catalog is uniquely indexed on (stage_number, normalized name).
    """
    overrides: dict[str, object] = {} if practice_name is None else {"name": practice_name}
    practice = await _seed_practice(db_session, **overrides)
    return await _adopt_seeded_practice(client, db_session, headers, user_id, practice)


async def _adopt_seeded_practice(
    client: AsyncClient,
    db_session: AsyncSession,
    headers: dict[str, str],
    user_id: int,
    practice: Practice,
) -> int:
    """Adopt an already-seeded catalog ``practice`` and return the UserPractice id.

    Split out of :func:`_create_user_practice` so two users can adopt the *same*
    catalog row -- the ordinary case for a preset, and the one a per-practice
    aggregate has to keep apart.
    """
    # Make sure the user is unlocked for stage 1 -- a fresh signup is.
    db_session.add(
        StageProgress(
            user_id=user_id,
            current_stage=1,
            completed_stages=[],
            stage_started_at=datetime.now(UTC),
        )
    )
    await db_session.commit()
    resp = await client.post(
        "/user-practices/",
        json={"practice_id": practice.id, "stage_number": 1},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"])


def _session_window_payload(user_practice_id: int) -> dict[str, object]:
    """Build a fresh ``started_at``/``ended_at`` payload for a 5-minute session.

    Mirrors :mod:`schemas.practice.PracticeSessionCreate` after the
    BUG-PRACTICE-006 server-derived-duration migration -- the API rejects
    legacy ``duration_minutes`` payloads with 422.
    """
    ended = datetime.now(UTC)
    started = ended - timedelta(minutes=5)
    return {
        "user_practice_id": user_practice_id,
        "started_at": started.isoformat(),
        "ended_at": ended.isoformat(),
    }


def _journal_payload(**foreign_keys: int) -> dict[str, object]:
    """Build an otherwise-valid ``POST /journal/`` body carrying the given body FKs.

    Everything except the injected id is benign, so a rejection can only be
    about the id -- never about a malformed message or a missing field.
    """
    return {"message": _JOURNAL_PROBE_MESSAGE, **foreign_keys}


def _denial_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    """Return the ``resource_access_denied`` audit records captured so far."""
    return [record for record in caplog.records if record.message == "resource_access_denied"]


async def _sessions_where(
    db_session: AsyncSession, condition: ColumnElement[bool]
) -> list[PracticeSession]:
    """Return every persisted practice session matching ``condition``.

    Sibling of :func:`_entries_where`, and expires the shared session for the
    same reason: the assertion has to read committed state, not the identity
    map the request left behind.
    """
    db_session.expire_all()
    result = await db_session.execute(select(PracticeSession).where(condition))
    return list(result.scalars().all())


async def _entries_where(
    db_session: AsyncSession, condition: ColumnElement[bool]
) -> list[JournalEntry]:
    """Return every persisted journal entry matching ``condition``.

    Expires the shared test session first so the assertion reads committed
    state rather than the identity map the request left behind.
    """
    db_session.expire_all()
    result = await db_session.execute(select(JournalEntry).where(condition))
    return list(result.scalars().all())


async def _create_practice_session(
    client: AsyncClient,
    headers: dict[str, str],
    user_practice_id: int,
) -> int:
    """Log a practice session against the given user-practice."""
    resp = await client.post(
        "/practice-sessions/",
        json=_session_window_payload(user_practice_id),
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"])


async def _seed_expanded_marginalia(
    db_session: AsyncSession,
    *,
    owner_id: int,
    column_user_id: int | None = None,
) -> int:
    """Persist an entry owned by ``owner_id`` carrying one expanded margin note.

    ``column_user_id`` overrides the denormalized ``Marginalia.user_id`` column
    so a drifted row — one naming a user who does not own the parent entry —
    can be probed.
    """
    entry = JournalEntry(sender="user", user_id=owner_id, message=_JOURNAL_PROBE_MESSAGE)
    db_session.add(entry)
    await db_session.flush()
    note = Marginalia(
        journal_entry_id=entry.id,
        user_id=column_user_id if column_user_id is not None else owner_id,
        kind=MarginaliaKind.SYMBOL,
        anchor_start=0,
        anchor_end=1,
        anchor_text="A",
        note="A margin note.",
        essay="An expanded letter.",
        essay_generated_at=datetime.now(UTC),
    )
    db_session.add(note)
    await db_session.commit()
    await db_session.refresh(note)
    assert note.id is not None
    return int(note.id)


# ── Cross-user matrix: every endpoint must return 403 ─────────────────────


@pytest.mark.asyncio
async def test_idor_habit_get_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_h_get")
    bob_headers, _ = await _signup(async_client, "bob_h_get")

    create = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    habit_id = create.json()["id"]

    resp = await async_client.get(f"/habits/{habit_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.FORBIDDEN, (
        "404→403 ordering regression: cross-user GET /habits/{id} must 403, not 404"
    )


@pytest.mark.asyncio
async def test_idor_habit_put_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_h_put")
    bob_headers, _ = await _signup(async_client, "bob_h_put")

    create = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    habit_id = create.json()["id"]

    resp = await async_client.put(
        f"/habits/{habit_id}",
        json={**_HABIT_PAYLOAD, "name": "Hijacked"},
        headers=bob_headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_habit_delete_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_h_del")
    bob_headers, _ = await _signup(async_client, "bob_h_del")

    create = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    habit_id = create.json()["id"]

    resp = await async_client.delete(f"/habits/{habit_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_habit_story_returns_403(async_client: AsyncClient) -> None:
    """The lifetime Story read retains the owned-habit authorization boundary."""
    alice_headers, _ = await _signup(async_client, "alice_story")
    bob_headers, _ = await _signup(async_client, "bob_story")
    created = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    habit_id = created.json()["id"]
    response = await async_client.get(f"/habits/{habit_id}/story", headers=bob_headers)
    assert response.status_code == HTTPStatus.FORBIDDEN


# Journal entries are the deliberate exception to the 403-everywhere rule: GET,
# DELETE, and PATCH all collapse a cross-user probe to 404 (enumeration-safe),
# matching the goal/marginalia contract.
@pytest.mark.asyncio
async def test_idor_journal_entry_get_returns_404(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_j_get")
    bob_headers, _ = await _signup(async_client, "bob_j_get")

    create = await async_client.post(
        "/journal/", json={"message": "private"}, headers=alice_headers
    )
    entry_id = create.json()["id"]

    resp = await async_client.get(f"/journal/{entry_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_idor_journal_entry_delete_returns_404(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_j_del")
    bob_headers, _ = await _signup(async_client, "bob_j_del")

    create = await async_client.post(
        "/journal/", json={"message": "private"}, headers=alice_headers
    )
    entry_id = create.json()["id"]

    resp = await async_client.delete(f"/journal/{entry_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_idor_journal_entry_erase_locally_returns_404(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``POST /journal/{id}/erase-locally`` (#3094) collapses a cross-user probe to 404.

    Nothing is persisted for the prober: no deletion stamp and no withdrawal
    obligation. The owner's call to the same URL succeeds, so the 404 is the
    ownership check and not a missing route.
    """
    alice_headers, _ = await _signup(async_client, "alice_j_erase")
    bob_headers, _ = await _signup(async_client, "bob_j_erase")
    create = await async_client.post(
        "/journal/", json={"message": "private"}, headers=alice_headers
    )
    entry_id = create.json()["id"]

    resp = await async_client.post(f"/journal/{entry_id}/erase-locally", headers=bob_headers)

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json() == {"detail": "journal_entry_not_found"}
    row = (
        await db_session.execute(
            select(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert row.deleted_at is None
    obligations = (
        await db_session.execute(
            select(func.count())
            .select_from(JournalWithdrawalObligation)
            .where(col(JournalWithdrawalObligation.journal_entry_id) == entry_id)
        )
    ).scalar_one()
    assert obligations == 0
    await db_session.commit()

    owned = await async_client.post(f"/journal/{entry_id}/erase-locally", headers=alice_headers)
    assert owned.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_idor_goal_group_get_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_gg_get")
    bob_headers, _ = await _signup(async_client, "bob_gg_get")

    create = await async_client.post(
        "/goal-groups/", json={"name": "Alice Private"}, headers=alice_headers
    )
    group_id = create.json()["id"]

    resp = await async_client.get(f"/goal-groups/{group_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_goal_group_put_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_gg_put")
    bob_headers, _ = await _signup(async_client, "bob_gg_put")

    create = await async_client.post(
        "/goal-groups/", json={"name": "Alice Private"}, headers=alice_headers
    )
    group_id = create.json()["id"]

    resp = await async_client.put(
        f"/goal-groups/{group_id}",
        json={"name": "Hijacked"},
        headers=bob_headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_goal_group_delete_returns_403(async_client: AsyncClient) -> None:
    alice_headers, _ = await _signup(async_client, "alice_gg_del")
    bob_headers, _ = await _signup(async_client, "bob_gg_del")

    create = await async_client.post(
        "/goal-groups/", json={"name": "Alice Private"}, headers=alice_headers
    )
    group_id = create.json()["id"]

    resp = await async_client.delete(f"/goal-groups/{group_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_shared_template_mutation_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """BUG-GOAL-006: an ordinary user cannot mutate a shared template.

    A template is ownerless (``user_id IS NULL``), so it can never match the
    caller's id.  The admin moderation surface this docstring once anticipated
    now exists -- ``require_manageable_goal_group`` routes templates to admin --
    but a *non-admin* is still refused, which is what this pins.  Bob, an
    ordinary user, is the one probing here.
    """
    alice_headers, _ = await _signup(async_client, "alice_shared")
    await _promote(db_session, "alice_shared")
    bob_headers, _ = await _signup(async_client, "bob_shared_probe")

    create = await async_client.post(
        "/goal-groups/",
        json={"name": "Community", "shared_template": True, "source": "community"},
        headers=alice_headers,
    )
    assert create.status_code == HTTPStatus.CREATED
    group_id = create.json()["id"]

    put = await async_client.put(
        f"/goal-groups/{group_id}",
        json={"name": "Hijacked"},
        headers=bob_headers,
    )
    assert put.status_code == HTTPStatus.FORBIDDEN

    delete = await async_client.delete(f"/goal-groups/{group_id}", headers=bob_headers)
    assert delete.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_shared_template_get_is_visible(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Shared templates are readable by every authenticated user."""
    alice_headers, _ = await _signup(async_client, "alice_shared_get")
    bob_headers, _ = await _signup(async_client, "bob_shared_get")
    await _promote(db_session, "alice_shared_get")

    create = await async_client.post(
        "/goal-groups/",
        json={"name": "Community Yoga", "shared_template": True, "source": "community"},
        headers=alice_headers,
    )
    group_id = create.json()["id"]

    resp = await async_client.get(f"/goal-groups/{group_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["name"] == "Community Yoga"


@pytest.mark.asyncio
async def test_idor_goal_update_cannot_write_into_another_users_group(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Alice cannot smuggle her goal into Bob's private group via ``PUT /goals/{id}``.

    ``require_owned_goal`` authorises the goal but not the ``goal_group_id``
    in the body, so an unguarded full-replace write would publish Alice's
    goal (title, target, units, parent habit) into Bob's group, which Bob
    then reads through ``GET /goal-groups/{id}``.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_goal_xgroup")
    bob_headers, _bob_id = await _signup(async_client, "bob_goal_xgroup")

    habit = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    assert habit.status_code == HTTPStatus.OK
    alice_goals = habit.json()["goals"]
    assert alice_goals, "habit creation must embed its default tier goals"
    goal_id = alice_goals[0]["id"]
    payload = _goal_put_payload(alice_goals[0])

    create_group = await async_client.post(
        "/goal-groups/", json={"name": "Bob Private"}, headers=bob_headers
    )
    assert create_group.status_code == HTTPStatus.CREATED
    bob_group_id = create_group.json()["id"]

    # The victim group really exists and its owner can read it, so a 403 below
    # cannot be an artefact of a missing target row.
    owner_read = await async_client.get(f"/goal-groups/{bob_group_id}", headers=bob_headers)
    assert owner_read.status_code == HTTPStatus.OK
    assert owner_read.json()["name"] == "Bob Private"

    # The identical payload with a benign group is accepted, so a 403 below
    # cannot be an artefact of an unrelated validation failure.
    baseline = await async_client.put(
        f"/goals/{goal_id}",
        json={**payload, "goal_group_id": None},
        headers=alice_headers,
    )
    assert baseline.status_code == HTTPStatus.OK
    assert baseline.json()["goal_group_id"] is None

    with caplog.at_level(logging.WARNING):
        attack = await async_client.put(
            f"/goals/{goal_id}",
            json={**payload, "goal_group_id": bob_group_id},
            headers=alice_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"

    db_session.expire_all()
    stored = (await db_session.execute(select(Goal).where(Goal.id == goal_id))).scalars().one()
    assert stored.goal_group_id is None, (
        "cross-user goal-group write persisted; the goal moved into the victim's group"
    )

    victim_view = await async_client.get(f"/goal-groups/{bob_group_id}", headers=bob_headers)
    assert victim_view.status_code == HTTPStatus.OK
    assert victim_view.json()["goals"] == [], "attacker's goal surfaced inside the victim's group"

    denials = [r for r in caplog.records if r.message == "resource_access_denied"]
    assert denials, "expected a resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "goal_group"
    assert getattr(denials[0], "resource_id", None) == bob_group_id
    assert getattr(denials[0], "user_id", None) == alice_id


@pytest.mark.asyncio
async def test_idor_user_practice_get_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    alice_headers, alice_id = await _signup(async_client, "alice_up_get")
    bob_headers, _ = await _signup(async_client, "bob_up_get")

    user_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id
    )

    resp = await async_client.get(f"/user-practices/{user_practice_id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_practice_session_create_returns_403(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot log a practice session against Alice's user-practice.

    ``POST /practice-sessions/`` takes ``user_practice_id`` from the request
    body, so the path-parameter ownership dependencies never see it.  An
    unguarded write would graft sessions onto a victim's practice history --
    rows that then surface in her session list and her analytics rollups.

    Asserted three ways rather than on the status alone.  The 403 was already
    correct before this test grew; what was missing is that a *denial nobody
    records* is a cross-tenant probe nobody can see, and that a status code
    says nothing about whether a row was written anyway.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_ps_post")
    bob_headers, bob_id = await _signup(async_client, "bob_ps_post")

    alice_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id, practice_name="Alice PS Post"
    )
    bob_practice_id = await _create_user_practice(
        async_client, db_session, bob_headers, bob_id, practice_name="Bob PS Post"
    )

    with caplog.at_level(logging.WARNING):
        attack = await async_client.post(
            "/practice-sessions/",
            json=_session_window_payload(alice_practice_id),
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"

    # The identical payload against Bob's own practice is accepted, so the 403
    # above can only be about ownership -- not a malformed body or a stage gate.
    baseline = await async_client.post(
        "/practice-sessions/",
        json=_session_window_payload(bob_practice_id),
        headers=bob_headers,
    )
    assert baseline.status_code == HTTPStatus.CREATED
    assert baseline.json()["user_practice_id"] == bob_practice_id

    smuggled = await _sessions_where(
        db_session, col(PracticeSession.user_practice_id) == alice_practice_id
    )
    assert smuggled == [], "cross-user practice session persisted against the victim's practice"

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "user_practice"
    assert getattr(denials[0], "resource_id", None) == alice_practice_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_practice_session_story_returns_403_and_leaks_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot read the all-time totals for Alice's practice.

    ``GET /practice-sessions/story`` takes ``user_practice_id`` from the query
    string, so the path-parameter ownership dependencies never see it.  An
    unguarded read is a quiet one: it persists nothing and raises nothing, it
    would simply hand a stranger a count of how often a victim practises and how
    many minutes she has spent doing it.  So this asserts on the body as well as
    the status: a refusal that still carried an aggregate would pass a
    status-only check.

    Two barriers have to hold, and they are asserted separately because either
    alone would make the other's failure invisible.  The dependency is the
    first: it is what makes the refusal a uniform 403 with a
    ``resource_access_denied`` audit line rather than an empty-looking 200 that
    doubles as an existence oracle.  The caller-scoped fan-out is the second:
    the aggregate widens from the named adoption to every adoption of the same
    catalog practice, and two people adopting the same preset is the ordinary
    case, so the baseline below pins that Bob's own Story call sees only Bob's
    minutes even though he and Alice sat the very same practice.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_ps_stats")
    bob_headers, bob_id = await _signup(async_client, "bob_ps_stats")

    shared = await _seed_practice(db_session, name="Shared Preset Stats")
    alice_practice_id = await _adopt_seeded_practice(
        async_client, db_session, alice_headers, alice_id, shared
    )
    bob_practice_id = await _adopt_seeded_practice(
        async_client, db_session, bob_headers, bob_id, shared
    )
    await _create_practice_session(async_client, alice_headers, alice_practice_id)
    await _create_practice_session(async_client, alice_headers, alice_practice_id)

    before = await _sessions_where(db_session, col(PracticeSession.user_id) == alice_id)

    with caplog.at_level(logging.WARNING):
        attack = await async_client.get(
            "/practice-sessions/story",
            params={"user_practice_id": alice_practice_id},
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json() == {"detail": "forbidden"}
    # Not merely "not 200": the refusal body must carry no aggregate at all.
    assert "total_sessions" not in attack.text
    assert "total_minutes" not in attack.text

    # The same call against Bob's own adoption is accepted, so the 403 can only
    # be about ownership -- and it reports his empty history, not Alice's two
    # sits on the very same catalog practice.
    baseline = await async_client.get(
        "/practice-sessions/story",
        params={"user_practice_id": bob_practice_id},
        headers=bob_headers,
    )
    assert baseline.status_code == HTTPStatus.OK
    assert baseline.json()["total_sessions"] == 0
    assert baseline.json()["total_minutes"] == 0.0

    # A read must not write, and must not have disturbed what it refused to show.
    after = await _sessions_where(db_session, col(PracticeSession.user_id) == alice_id)
    assert [s.id for s in after] == [s.id for s in before]

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "user_practice"
    assert getattr(denials[0], "resource_id", None) == alice_practice_id
    assert getattr(denials[0], "user_id", None) == bob_id


async def _probe_missing_user_practice(
    async_client: AsyncClient, spelling: str, headers: dict[str, str]
) -> Response:
    """Name a nonexistent user practice in the request position ``spelling`` asks for."""
    if spelling == "body":
        return await async_client.post(
            "/practice-sessions/",
            json=_session_window_payload(_DEFINITELY_MISSING_ID),
            headers=headers,
        )
    path = "/practice-sessions/story" if spelling == "story_query" else "/practice-sessions/"
    return await async_client.get(
        path,
        params={"user_practice_id": _DEFINITELY_MISSING_ID},
        headers=headers,
    )


@pytest.mark.parametrize("spelling", ["body", "query", "story_query"])
@pytest.mark.asyncio
async def test_practice_session_missing_user_practice_is_404_and_unaudited(
    async_client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
    spelling: str,
) -> None:
    """A ``user_practice_id`` that exists for nobody 404s, and audits nothing.

    A missing row must never reach the ownership comparison -- inverting that
    order makes the endpoint an existence oracle.  A denial record for a row
    that never existed would likewise poison the audit signal that genuine
    cross-tenant probes are meant to raise.  The sibling case is pinned for
    ``POST /journal/`` but was unpinned for this endpoint.

    The create body and the list query string reach the rule through two
    separate dependencies, so both spellings are pinned rather than only the
    one that happened to be written first.
    """
    headers, _ = await _signup(async_client, f"ps_missing_up_{spelling}")

    with caplog.at_level(logging.WARNING):
        resp = await _probe_missing_user_practice(async_client, spelling, headers)

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json()["detail"] == "user_practice_not_found"
    assert _denial_records(caplog) == []


@pytest.mark.asyncio
async def test_idor_journal_create_user_practice_returns_403(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot bind a new journal entry to Alice's user-practice.

    ``POST /journal/`` takes ``user_practice_id`` from the request body, so the
    path-parameter ownership dependencies never see it.  An unguarded write
    would let an attacker graft rows onto a victim's practice history -- rows
    that then surface in the victim's practice-scoped views and aggregates.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_j_up_post")
    bob_headers, bob_id = await _signup(async_client, "bob_j_up_post")

    alice_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id, practice_name="Alice Sit"
    )
    bob_practice_id = await _create_user_practice(
        async_client, db_session, bob_headers, bob_id, practice_name="Bob Sit"
    )

    with caplog.at_level(logging.WARNING):
        attack = await async_client.post(
            "/journal/",
            json=_journal_payload(user_practice_id=alice_practice_id),
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"

    # The identical payload against Bob's own practice is accepted, so the 403
    # above can only be about ownership -- not a missing row or a bad body.
    baseline = await async_client.post(
        "/journal/",
        json=_journal_payload(user_practice_id=bob_practice_id),
        headers=bob_headers,
    )
    assert baseline.status_code == HTTPStatus.CREATED
    assert baseline.json()["user_practice_id"] == bob_practice_id

    smuggled = await _entries_where(
        db_session, col(JournalEntry.user_practice_id) == alice_practice_id
    )
    assert smuggled == [], "cross-user journal entry persisted against the victim's user-practice"

    denials = _denial_records(caplog)
    assert denials, "expected a resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "user_practice"
    assert getattr(denials[0], "resource_id", None) == alice_practice_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_journal_create_practice_session_returns_403(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot bind a new journal entry to Alice's practice session.

    ``practice_session_id`` is the second unguarded body FK on ``POST
    /journal/``; ``GET /journal/?practice_session_id=`` filters on it, so a
    forged link is an attacker-controlled write into the victim's session view.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_j_ps_post")
    bob_headers, bob_id = await _signup(async_client, "bob_j_ps_post")

    alice_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id, practice_name="Alice Sit"
    )
    bob_practice_id = await _create_user_practice(
        async_client, db_session, bob_headers, bob_id, practice_name="Bob Sit"
    )
    alice_session_id = await _create_practice_session(
        async_client, alice_headers, alice_practice_id
    )
    bob_session_id = await _create_practice_session(async_client, bob_headers, bob_practice_id)

    with caplog.at_level(logging.WARNING):
        attack = await async_client.post(
            "/journal/",
            json=_journal_payload(practice_session_id=alice_session_id),
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"

    baseline = await async_client.post(
        "/journal/",
        json=_journal_payload(practice_session_id=bob_session_id),
        headers=bob_headers,
    )
    assert baseline.status_code == HTTPStatus.CREATED
    assert baseline.json()["practice_session_id"] == bob_session_id

    smuggled = await _entries_where(
        db_session, col(JournalEntry.practice_session_id) == alice_session_id
    )
    assert smuggled == [], "cross-user journal entry persisted against the victim's session"

    denials = _denial_records(caplog)
    assert denials, "expected a resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "practice_session"
    assert getattr(denials[0], "resource_id", None) == alice_session_id
    assert getattr(denials[0], "user_id", None) == bob_id


# ── Idempotency keys are namespaced per account (#2936) ───────────────────

_SHARED_IDEMPOTENCY_KEY = "the-same-raw-key"


@pytest.mark.asyncio
async def test_idor_journal_create_idempotency_key_is_scoped_per_account(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob presenting Alice's raw key writes Bob's own entry; Alice's is neither shown nor touched.

    A key space shared across accounts would turn a guessed or leaked key into
    a read of somebody else's journal: Bob's "replay" would be answered with
    Alice's page.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_j_idem")
    bob_headers, bob_id = await _signup(async_client, "bob_j_idem")
    alice = await async_client.post(
        "/journal/",
        json={"message": "Alice's private page."},
        headers={**alice_headers, "Idempotency-Key": _SHARED_IDEMPOTENCY_KEY},
    )

    bob = await async_client.post(
        "/journal/",
        json={"message": "Bob's own page."},
        headers={**bob_headers, "Idempotency-Key": _SHARED_IDEMPOTENCY_KEY},
    )

    assert bob.status_code == HTTPStatus.CREATED
    assert bob.json()["id"] != alice.json()["id"]
    assert bob.json()["message"] == "Bob's own page."
    assert "Alice" not in bob.text
    rows = await _entries_where(db_session, col(JournalEntry.user_id).in_([alice_id, bob_id]))
    assert sorted((row.user_id, row.message, row.idem_key) for row in rows) == sorted(
        [
            (alice_id, "Alice's private page.", hash_idem_key(alice_id, _SHARED_IDEMPOTENCY_KEY)),
            (bob_id, "Bob's own page.", hash_idem_key(bob_id, _SHARED_IDEMPOTENCY_KEY)),
        ]
    )


@pytest.mark.asyncio
async def test_idor_prompt_respond_idempotency_key_is_scoped_per_account(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob presenting Alice's raw key answers Bob's week; Alice's answer is never returned."""
    alice_headers, alice_id = await _signup(async_client, "alice_p_idem")
    bob_headers, bob_id = await _signup(async_client, "bob_p_idem")
    await async_client.post(
        "/prompts/1/respond",
        json={"response": "Alice's private answer."},
        headers={**alice_headers, "Idempotency-Key": _SHARED_IDEMPOTENCY_KEY},
    )

    bob = await async_client.post(
        "/prompts/1/respond",
        json={"response": "Bob's own answer."},
        headers={**bob_headers, "Idempotency-Key": _SHARED_IDEMPOTENCY_KEY},
    )

    assert bob.status_code == HTTPStatus.CREATED
    assert bob.json()["response"] == "Bob's own answer."
    assert "Alice" not in bob.text
    db_session.expire_all()
    rows = (await db_session.execute(select(PromptResponse))).scalars().all()
    assert sorted((row.user_id, row.response) for row in rows) == sorted(
        [(alice_id, "Alice's private answer."), (bob_id, "Bob's own answer.")]
    )


@pytest.mark.asyncio
async def test_idor_journal_keyed_replay_still_authorizes_practice_links(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A replay is not a way around the body-FK check: it runs first, unconditionally.

    Bob's key already names an entry of his, so a replay lookup placed ahead of
    the ownership check would answer 201 and never look at the forged link.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_j_idem_link")
    bob_headers, bob_id = await _signup(async_client, "bob_j_idem_link")
    alice_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id, practice_name="Alice Sit"
    )
    alice_session_id = await _create_practice_session(
        async_client, alice_headers, alice_practice_id
    )
    keyed = {**bob_headers, "Idempotency-Key": _SHARED_IDEMPOTENCY_KEY}
    first = await async_client.post("/journal/", json=_journal_payload(), headers=keyed)
    assert first.status_code == HTTPStatus.CREATED

    with caplog.at_level(logging.WARNING):
        forged = await async_client.post(
            "/journal/", json=_journal_payload(practice_session_id=alice_session_id), headers=keyed
        )
    missing = await async_client.post(
        "/journal/", json=_journal_payload(user_practice_id=_DEFINITELY_MISSING_ID), headers=keyed
    )

    assert forged.status_code == HTTPStatus.FORBIDDEN
    assert forged.json()["detail"] == "forbidden"
    assert missing.status_code == HTTPStatus.NOT_FOUND
    denials = _denial_records(caplog)
    assert denials, "expected a resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "practice_session"
    assert getattr(denials[0], "user_id", None) == bob_id
    assert len(await _entries_where(db_session, col(JournalEntry.user_id) == bob_id)) == 1


@pytest.mark.asyncio
async def test_idor_practice_session_list_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Cross-user GET /practice-sessions/?user_practice_id=... must 403."""
    alice_headers, alice_id = await _signup(async_client, "alice_ps_list")
    bob_headers, _ = await _signup(async_client, "bob_ps_list")

    user_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id
    )
    await _create_practice_session(async_client, alice_headers, user_practice_id)

    resp = await async_client.get(
        "/practice-sessions/",
        params={"user_practice_id": user_practice_id},
        headers=bob_headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN


@pytest.mark.asyncio
async def test_idor_practice_unapproved_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """BUG-PRACTICE-001: Bob cannot read Alice's pending practice submission."""
    alice_headers, alice_id = await _signup(async_client, "alice_p_pending")
    bob_headers, _ = await _signup(async_client, "bob_p_pending")

    practice = await _seed_practice(
        db_session,
        name="Alice Draft",
        approved=False,
        submitted_by_user_id=alice_id,
    )

    bob_resp = await async_client.get(f"/practices/{practice.id}", headers=bob_headers)
    assert bob_resp.status_code == HTTPStatus.FORBIDDEN

    # Alice (the submitter) can still read her own draft.
    alice_resp = await async_client.get(f"/practices/{practice.id}", headers=alice_headers)
    assert alice_resp.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_idor_practice_approved_visible_to_all(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Approved catalog practices stay readable to every authenticated user."""
    _, _ = await _signup(async_client, "submitter_p_approved")
    bob_headers, _ = await _signup(async_client, "reader_p_approved")

    practice = await _seed_practice(db_session, name="Public", approved=True)

    resp = await async_client.get(f"/practices/{practice.id}", headers=bob_headers)
    assert resp.status_code == HTTPStatus.OK


# ── Genuinely-missing rows still 404 ──────────────────────────────────────


@pytest.mark.parametrize(
    ("method", "url"),
    [
        ("GET", f"/habits/{_DEFINITELY_MISSING_ID}"),
        ("PUT", f"/habits/{_DEFINITELY_MISSING_ID}"),
        ("DELETE", f"/habits/{_DEFINITELY_MISSING_ID}"),
        ("GET", f"/habits/{_DEFINITELY_MISSING_ID}/story"),
        ("GET", f"/journal/{_DEFINITELY_MISSING_ID}"),
        ("DELETE", f"/journal/{_DEFINITELY_MISSING_ID}"),
        ("GET", f"/goal-groups/{_DEFINITELY_MISSING_ID}"),
        ("PUT", f"/goal-groups/{_DEFINITELY_MISSING_ID}"),
        ("DELETE", f"/goal-groups/{_DEFINITELY_MISSING_ID}"),
        ("GET", f"/user-practices/{_DEFINITELY_MISSING_ID}"),
        ("GET", f"/practices/{_DEFINITELY_MISSING_ID}"),
    ],
)
@pytest.mark.asyncio
async def test_missing_row_returns_404(async_client: AsyncClient, method: str, url: str) -> None:
    """Missing rows must still 404; the IDOR fix does not collapse them into 403."""
    headers, _ = await _signup(async_client, f"missing_{method}_{abs(hash(url))}")
    if method == "PUT":
        resp = await async_client.put(
            url,
            json={**_HABIT_PAYLOAD, "name": "anything"},
            headers=headers,
        )
    elif method == "DELETE":
        resp = await async_client.delete(url, headers=headers)
    else:
        resp = await async_client.get(url, headers=headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND, (
        f"missing-row regression: {method} {url} must 404, got {resp.status_code}"
    )


@pytest.mark.parametrize(
    ("field", "detail"),
    [
        ("user_practice_id", "user_practice_not_found"),
        ("practice_session_id", "practice_session_not_found"),
    ],
)
@pytest.mark.asyncio
async def test_journal_create_missing_body_fk_returns_404(
    async_client: AsyncClient, field: str, detail: str
) -> None:
    """A ``POST /journal/`` body FK that exists for nobody 404s, never 403.

    Pins the canonical ordering the IDOR matrix relies on: existence is
    checked before ownership, so a nonexistent id cannot be mistaken for
    someone else's.
    """
    headers, _ = await _signup(async_client, f"journal_missing_{field}")

    resp = await async_client.post(
        "/journal/",
        json=_journal_payload(**{field: _DEFINITELY_MISSING_ID}),
        headers=headers,
    )

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json()["detail"] == detail


# ── BUG-COURSE-004: locked course content masks as 404 ──────────────────


@pytest.mark.asyncio
async def test_locked_content_indistinguishable_from_missing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """BUG-COURSE-004: a stage-locked content row reads as 404, not 403.

    Course content is shared catalog (no per-user ownership), so the
    canonical 403-for-cross-user rule does not apply.  The leak surface
    is content-row count — masking the locked branch as 404 closes the
    enumeration oracle by making locked-but-existing indistinguishable
    from never-existed.
    """
    headers, _ = await _signup(async_client, "locked_content_probe")

    # Seed stage-2 content; the user has no progress so stage 2 is locked.
    stage = CourseStage(
        title="S2",
        subtitle="x",
        stage_number=2,
        overview_url="https://example.com/s2",
        category="x",
        aspect="x",
        spiral_dynamics_color="x",
        growing_up_stage="x",
        divine_gender_polarity="x",
        relationship_to_free_will="active",
        free_will_description="x",
    )
    db_session.add(stage)
    await db_session.flush()
    item = StageContent(
        course_stage_id=stage.id,
        title="locked",
        content_type="essay",
        release_day=0,
        url="https://cms.example.com/locked",
    )
    db_session.add(item)
    await db_session.commit()
    await db_session.refresh(item)

    locked_resp = await async_client.get(f"/course/content/{item.id}", headers=headers)
    missing_resp = await async_client.get(
        f"/course/content/{_DEFINITELY_MISSING_ID}", headers=headers
    )

    assert locked_resp.status_code == HTTPStatus.NOT_FOUND
    assert missing_resp.status_code == HTTPStatus.NOT_FOUND
    assert locked_resp.json()["detail"] == missing_resp.json()["detail"] == "content_not_found"

    mark_locked = await async_client.post(f"/course/content/{item.id}/mark-read", headers=headers)
    assert mark_locked.status_code == HTTPStatus.NOT_FOUND


# ── Beta feedback receipts: a reference is not an oracle ──────────────────

# The report body both feedback cases file. Minimal on purpose: what is under
# test is who may resolve the reference, not what the envelope may carry.
_FEEDBACK_PAYLOAD: dict[str, object] = {
    "category": "broken",
    "impact": "blocked",
    "summary": "The habit card vanished.",
    "context": {
        "screen": "journal.shelf",
        "platform": "ios",
        "app_build": "1.4.2",
        "viewport_class": "compact",
    },
}

# A reference that is well-formed and was never minted. The comparison target
# for the cross-tenant refusal: the two answers must be identical bytes.
_NEVER_ISSUED_REFERENCE = "FB-22222222"


@pytest.mark.asyncio
async def test_a_feedback_reference_tells_another_account_nothing_and_stores_nothing(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """Bob learns nothing from Alice's reference, and his probe writes no row.

    Both halves, per the repository's ownership playbook rule. The refusal is
    compared byte for byte against a reference that was never issued, because a
    difference of a single character -- a different detail token, a different
    status -- is an oracle telling an attacker which guesses are real. The row
    count is asserted afterwards because a read path that quietly created or
    touched a row would be a second, quieter leak.
    """
    alice_headers, _ = await _signup(async_client, "feedback_idor_alice")
    bob_headers, _ = await _signup(async_client, "feedback_idor_bob")
    filed = await async_client.post("/feedback/", json=_FEEDBACK_PAYLOAD, headers=alice_headers)
    assert filed.status_code == HTTPStatus.CREATED
    reference = filed.json()["public_id"]

    with caplog.at_level(logging.WARNING):
        cross = await async_client.get(f"/feedback/{reference}/receipt", headers=bob_headers)
    absent = await async_client.get(
        f"/feedback/{_NEVER_ISSUED_REFERENCE}/receipt", headers=bob_headers
    )

    assert cross.status_code == absent.status_code == HTTPStatus.NOT_FOUND
    assert cross.content == absent.content
    assert any(record.message == "resource_access_denied" for record in caplog.records)

    surviving = (
        await db_session.execute(select(func.count()).select_from(FeedbackReport))
    ).scalar_one()
    assert surviving == 1


# ── No response DTO leaks user_id ─────────────────────────────────────────


@pytest.mark.asyncio
async def test_no_user_id_in_owned_resource_responses(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """No owned-resource response body emits ``user_id`` (BUG-T7).

    The auth response (``POST /auth/signup``) legitimately tells the
    caller their own id, so it is excluded from this scan.
    """
    alice_headers, alice_id = await _signup(async_client, "user_id_scrub")

    create_habit = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    habit_id = create_habit.json()["id"]

    create_journal = await async_client.post(
        "/journal/", json={"message": "scrub"}, headers=alice_headers
    )
    entry_id = create_journal.json()["id"]

    create_group = await async_client.post(
        "/goal-groups/", json={"name": "Scrub"}, headers=alice_headers
    )
    group_id = create_group.json()["id"]

    user_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id
    )
    create_session = await async_client.post(
        "/practice-sessions/",
        json=_session_window_payload(user_practice_id),
        headers=alice_headers,
    )
    assert create_session.status_code == HTTPStatus.CREATED

    practice = await _seed_practice(db_session, name="Catalog Scrub")

    probes: list[tuple[str, dict[str, object]]] = [
        ("create_habit", create_habit.json()),
        ("create_journal", create_journal.json()),
        ("create_group", create_group.json()),
        ("create_practice_session", create_session.json()),
        (
            "get_habit",
            (await async_client.get(f"/habits/{habit_id}", headers=alice_headers)).json(),
        ),
        (
            "get_journal",
            (await async_client.get(f"/journal/{entry_id}", headers=alice_headers)).json(),
        ),
        (
            "get_group",
            (await async_client.get(f"/goal-groups/{group_id}", headers=alice_headers)).json(),
        ),
        (
            "get_user_practice",
            (
                await async_client.get(f"/user-practices/{user_practice_id}", headers=alice_headers)
            ).json(),
        ),
        (
            "get_practice",
            (await async_client.get(f"/practices/{practice.id}", headers=alice_headers)).json(),
        ),
    ]

    feedback = await async_client.post("/feedback/", json=_FEEDBACK_PAYLOAD, headers=alice_headers)
    assert feedback.status_code == HTTPStatus.CREATED
    feedback_reference = feedback.json()["public_id"]
    probes.extend(
        [
            ("create_feedback", feedback.json()),
            (
                "get_feedback_receipt",
                (
                    await async_client.get(
                        f"/feedback/{feedback_reference}/receipt", headers=alice_headers
                    )
                ).json(),
            ),
        ]
    )

    for label, body in probes:
        assert "user_id" not in body, f"{label} response leaked user_id"
        assert "submitted_by_user_id" not in body, f"{label} response leaked submitted_by_user_id"


# ── Return arc: a body-carried habit id may never reach another user's habit ──


_RETURN_RECOMMIT_URL = "/metta-return/arc/recommit"
_RETURN_TRIAGE_URL = "/metta-return/arc/triage"
_RETURN_SETTLE_URL = "/metta-return/rescore/settle"


async def _seed_return_arc(db_session: AsyncSession, user_id: int) -> MettaReturnArc:
    """Insert an active Return arc for a user, bypassing the eligibility gate."""
    arc = MettaReturnArc(user_id=user_id, started_at=datetime.now(UTC))
    db_session.add(arc)
    await db_session.commit()
    await db_session.refresh(arc)
    return arc


async def _seed_resting_habit(
    db_session: AsyncSession,
    client: AsyncClient,
    headers: dict[str, str],
    user_id: int,
) -> int:
    """Give the user an arc plus one habit released (resting) inside it; return its id."""
    await _seed_return_arc(db_session, user_id)
    habit = Habit(
        name="Sit",
        icon="🕯️",
        start_date=date(2024, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
        revealed=True,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    habit_id = habit.id
    assert habit_id is not None
    resp = await client.post(
        "/metta-return/arc/release",
        json={"habit_ids": [habit_id]},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    return habit_id


async def _releases_for_user(
    db_session: AsyncSession, user_id: int
) -> list[MettaReturnHabitRelease]:
    """Return every persisted release row owned by a user, read fresh from the DB."""
    db_session.expire_all()
    result = await db_session.execute(
        select(MettaReturnHabitRelease).where(col(MettaReturnHabitRelease.user_id) == user_id)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_idor_return_recommit_cannot_reach_another_users_habit(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob naming Alice's resting habit changes nothing and is audited.

    ``habit_ids`` arrives in the request body, so ownership is authorized for
    every id rather than assumed. The response stays enumeration-safe (an
    unowned id reads exactly like a nonexistent one, per the release contract),
    which is why the refusal is asserted on the data — Alice's habit stays
    paused, her release row keeps its empty ``recommitted_at``, and Bob gains no
    release row of his own — plus the ``resource_access_denied`` audit row.
    """
    alice_headers, alice_id = await _signup(async_client, "return_recommit_alice")
    bob_headers, bob_id = await _signup(async_client, "return_recommit_bob")
    alice_habit_id = await _seed_resting_habit(db_session, async_client, alice_headers, alice_id)
    await _seed_return_arc(db_session, bob_id)

    with caplog.at_level(logging.WARNING):
        resp = await async_client.post(
            _RETURN_RECOMMIT_URL,
            json={"habit_ids": [alice_habit_id]},
            headers=bob_headers,
        )

    assert resp.status_code == HTTPStatus.OK
    assert resp.json() == []

    db_session.expire_all()
    alice_habit = await db_session.get(Habit, alice_habit_id)
    assert alice_habit is not None
    assert alice_habit.revealed is False
    alice_rows = await _releases_for_user(db_session, alice_id)
    assert len(alice_rows) == 1
    assert alice_rows[0].recommitted_at is None
    assert await _releases_for_user(db_session, bob_id) == []

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "habit"
    assert getattr(denials[0], "resource_id", None) == alice_habit_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_return_recommit_missing_habit_is_unaudited_and_indistinguishable(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A nonexistent habit id reads exactly like an unowned one and raises no audit row.

    The audit row must not become the enumeration oracle the silent-skip
    contract exists to deny, so only an id that resolves to a real row owned by
    somebody else is recorded.
    """
    bob_headers, bob_id = await _signup(async_client, "return_recommit_ghost")
    await _seed_return_arc(db_session, bob_id)

    with caplog.at_level(logging.WARNING):
        resp = await async_client.post(
            _RETURN_RECOMMIT_URL,
            json={"habit_ids": [_DEFINITELY_MISSING_ID]},
            headers=bob_headers,
        )

    assert resp.status_code == HTTPStatus.OK
    assert resp.json() == []
    assert _denial_records(caplog) == []


# ── Token-scoped listings leak no other tenant's rows ─────────────────────


@pytest.mark.asyncio
async def test_idor_voice_drafts_listing_is_scoped_to_the_caller(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob's Voice Drafts shelf holds none of Alice's essays, and no count of them.

    The shelf takes no resource id — it is keyed entirely on the bearer token —
    so there is no cross-user branch to spell 403 or 404, and marginalia is one
    of the enumeration-safe resources that deliberately collapses that branch
    anyway.  The invariant to pin is therefore isolation of the *projection*:
    neither the rows nor ``total`` may carry another tenant's writing, and the
    parent entry's owner is authoritative over the denormalized
    ``Marginalia.user_id`` column.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_drafts")
    bob_headers, bob_id = await _signup(async_client, "bob_drafts")

    alices_note = await _seed_expanded_marginalia(db_session, owner_id=alice_id)
    # Drifted denormalized column: it names Bob, but the parent entry is Alice's.
    await _seed_expanded_marginalia(db_session, owner_id=alice_id, column_user_id=bob_id)

    alice_body = (await async_client.get("/journal/voice-drafts", headers=alice_headers)).json()
    bob_body = (await async_client.get("/journal/voice-drafts", headers=bob_headers)).json()

    assert [item["marginalia_id"] for item in alice_body["items"]] == [alices_note]
    assert alice_body["total"] == 1
    assert bob_body["items"] == []
    assert bob_body["total"] == 0


@pytest.mark.asyncio
async def test_idor_corpus_sweep_estimate_is_scoped_to_the_caller(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Alice's backlog is not Bob's, and Bob cannot be told how much she has waiting.

    The route takes no resource id -- it is keyed entirely on the bearer token
    -- so there is no cross-user branch to spell 403 or 404, and the invariant
    to pin is the one :func:`test_idor_corpus_invitation_is_scoped_to_the_caller`
    pins for the invitation: the number is the caller's own. A backlog is a
    disclosure about how much somebody has written, which is why a stranger
    reading it as zero matters even though no row is named.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_sweep")
    bob_headers, _ = await _signup(async_client, "bob_sweep")

    for index in range(_SWEEP_BACKLOG):
        db_session.add(
            JournalEntry(
                message=f"alice writes {index}",
                sender="user",
                user_id=alice_id,
                classification=JournalClassification.PERSONAL.value,
                timestamp=datetime.now(UTC),
            )
        )
    await db_session.commit()

    alice_body = (await async_client.get("/corpus/sweep", headers=alice_headers)).json()
    bob_body = (await async_client.get("/corpus/sweep", headers=bob_headers)).json()

    assert alice_body["entries_pending"] == _SWEEP_BACKLOG
    assert bob_body["entries_pending"] == 0


@pytest.mark.asyncio
async def test_idor_corpus_sweep_run_cannot_sort_another_accounts_writing(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bob's pass sorts Bob's writing, and nothing of Alice's leaves her journal.

    Both have granted, so the only thing standing between Bob's request and
    Alice's backlog is the account the token names. Asserted at the provider --
    no prompt carries Alice's words -- and in the store: Alice gains no
    fragment, no sweep receipt is filed against her, and her backlog is still
    hers to sort.
    """
    prompts: list[str] = []

    async def recording(**kwargs: object) -> SimpleNamespace:
        prompts.append(repr(kwargs))
        return SimpleNamespace(text=_SWEEP_CLASSIFIED_REPLY)

    monkeypatch.setattr(fc, "generate_response", recording)
    alice_headers, alice_id = await _signup(async_client, "alice_sweep_run")
    bob_headers, bob_id = await _signup(async_client, "bob_sweep_run")
    for headers in (alice_headers, bob_headers):
        granted = await async_client.put(
            "/corpus/consent/journal", json={"granted": True}, headers=headers
        )
        assert granted.status_code == HTTPStatus.OK, granted.text

    for index in range(_SWEEP_BACKLOG):
        db_session.add(
            JournalEntry(
                message=f"{_SWEEP_ALICE_WORDS} {index}",
                sender="user",
                user_id=alice_id,
                classification=JournalClassification.PERSONAL.value,
                timestamp=datetime.now(UTC),
            )
        )
    await db_session.commit()

    bob_pass = await async_client.post("/corpus/sweep", headers=bob_headers)
    await corpus_sort_run.wait_for_corpus_sort_tasks()

    assert bob_pass.status_code == HTTPStatus.ACCEPTED, bob_pass.text
    bob_body = bob_pass.json()
    assert (bob_body["entries_pending"], bob_body["entries_sorted"]) == (0, 0)
    assert bob_body["run"]["entries_total"] == 0
    assert all(_SWEEP_ALICE_WORDS not in prompt for prompt in prompts)
    fragment_owners = (
        (await db_session.execute(select(col(CorpusFragment.user_id)))).scalars().all()
    )
    sweep_owners = (await db_session.execute(select(col(CorpusSweep.user_id)))).scalars().all()
    assert alice_id not in fragment_owners
    assert alice_id not in sweep_owners
    assert bob_id not in sweep_owners
    alice_left = (await async_client.get("/corpus/sweep", headers=alice_headers)).json()
    assert alice_left["entries_pending"] == _SWEEP_BACKLOG


@pytest.mark.asyncio
async def test_idor_corpus_invitation_is_scoped_to_the_caller(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Alice's "do not ask again" is not Bob's, and Bob's read provisions nothing.

    The routes take no resource id -- both are keyed entirely on the bearer
    token -- so there is no cross-user branch to spell 403 or 404. The
    invariant to pin is isolation of the *record*: exactly one row exists after
    Alice declines, it is hers, and Bob is still told the quiet default with
    no ``dismissed_at`` and no standing "do not ask again".
    """
    alice_headers, alice_id = await _signup(async_client, "alice_invitation")
    bob_headers, _ = await _signup(async_client, "bob_invitation")

    declined = await async_client.put(
        "/corpus/invitation", json={"do_not_ask_again": True}, headers=alice_headers
    )
    assert declined.status_code == HTTPStatus.OK, declined.text

    bob_body = (await async_client.get("/corpus/invitation", headers=bob_headers)).json()
    assert bob_body == {"offer": False, "dismissed_at": None, "do_not_ask_again": False}

    owners = (
        (
            await db_session.execute(
                select(col(CorpusInvitationState.user_id)).execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    assert list(owners) == [alice_id]


@pytest.mark.asyncio
async def test_idor_prompt_set_aside_is_scoped_to_the_caller(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Alice's set-aside prompt is not Bob's, and Bob cannot undo it for her.

    The routes take no resource id and no ``user_id`` at all -- the prompt is
    named by ``(stage, ordinal)``, which is curriculum, identical for everyone,
    and the owner is the JWT subject -- so there is no cross-user branch to
    spell 403 or 404.  The invariant to pin is therefore isolation of the
    *record*, in both directions:

    * Bob setting the same prompt aside writes his own row rather than adopting
      hers, and Alice's band is unchanged by it.
    * Bob's un-set-aside deletes nothing of Alice's, which is the destructive
      half and the one a mis-scoped ``WHERE`` would quietly break.

    Persistence is asserted against the table rather than inferred from a status
    code, because a route that answered 200 while writing or deleting the wrong
    owner's row would look identical from the response alone.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_set_aside")
    bob_headers, bob_id = await _signup(async_client, "bob_set_aside")
    path = "/prompts/stage/1/2/dismiss"

    alice_set_aside = await async_client.post(path, headers=alice_headers)
    assert alice_set_aside.status_code == HTTPStatus.OK, alice_set_aside.text

    # Bob's band is his own: he is told nothing is set aside, because nothing
    # of his is, and no row was provisioned for him by reading.
    bob_band = await async_client.get("/prompts/stage/1", headers=bob_headers)
    assert [p["dismissed"] for p in bob_band.json()["prompts"]] == [False, False, False]
    assert await _dismissal_owners(db_session) == [alice_id]

    # The destructive direction: Bob undoing "the same" prompt removes his own
    # nonexistent preference, never hers.
    bob_undo = await async_client.delete(path, headers=bob_headers)
    assert bob_undo.status_code == HTTPStatus.OK, bob_undo.text
    assert await _dismissal_owners(db_session) == [alice_id]

    alice_band = await async_client.get("/prompts/stage/1", headers=alice_headers)
    assert [p["dismissed"] for p in alice_band.json()["prompts"]] == [False, True, False]

    # And the additive direction: Bob's own set-aside is a second row under his
    # own id, not an edit of Alice's.
    bob_set_aside = await async_client.post(path, headers=bob_headers)
    assert bob_set_aside.status_code == HTTPStatus.OK, bob_set_aside.text
    assert await _dismissal_owners(db_session) == [alice_id, bob_id]

    # Alice keeps her own answer through all of it.
    still_hers = await async_client.get("/prompts/stage/1", headers=alice_headers)
    assert [p["dismissed"] for p in still_hers.json()["prompts"]] == [False, True, False]


@pytest.mark.asyncio
async def test_idor_prompt_set_aside_ignores_a_user_id_the_request_supplies(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A ``user_id`` smuggled into the request never becomes the owner.

    The route declares no such parameter, so a body or query string naming
    Alice is inert rather than authoritative.  Asserted at the table: the row
    the request produced belongs to the caller, and Alice has none.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_aside_spoof")
    bob_headers, bob_id = await _signup(async_client, "bob_aside_spoof")
    assert alice_headers  # Alice exists only as an id for Bob to try to name.

    spoofed = await async_client.post(
        f"/prompts/stage/1/2/dismiss?user_id={alice_id}",
        json={"user_id": alice_id},
        headers=bob_headers,
    )

    assert spoofed.status_code == HTTPStatus.OK, spoofed.text
    assert await _dismissal_owners(db_session) == [bob_id]


async def _seed_reflection_source(
    session: AsyncSession, user_id: int, message: str, moment: datetime, **overrides: object
) -> JournalEntry:
    """Persist one finished, user-authored journal entry for the sources feed."""
    defaults: dict[str, object] = {"sender": "user", "status": "finished", "timestamp": moment}
    defaults.update(overrides)
    entry = JournalEntry(user_id=user_id, message=message, **defaults)
    session.add(entry)
    await session.commit()
    await session.refresh(entry)
    return entry


@pytest.mark.asyncio
async def test_idor_reflection_sources_never_serve_another_users_material(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``GET /reflections/sources`` is owner-scoped on all four of its queries.

    The endpoint takes no ``*_id`` parameter — only ``level`` and ``scope_key`` —
    so there is no id to authorize with the ``resolve_owned_*`` helpers; ownership
    is carried instead by the ``user_id`` predicate on each of the entry query,
    the batch re-scope, and the promoted-quote grouping.  Bob's entry and Bob's
    quote on Alice's own entry are both absent from Alice's feed, while Alice's
    control entry is present — so "excluded" can never be satisfied by an empty
    feed.

    Bob's ``c1:w1`` review is a control for a DIFFERENT predicate, and this
    test cannot say anything about ownership through it: a week has no child
    scope, and ``_load_reflection_refs`` excludes any row whose key equals the
    requested one ("never stands in for itself") for every caller alike. The
    ownership predicate on that query is exercised by
    ``test_idor_wide_scope_sources_never_serve_another_users_material``, where
    Bob's review sits at a child of the requested scope and so would really be
    served if the predicate went missing.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_reflection_sources")
    bob_headers, bob_id = await _signup(async_client, "bob_reflection_sources")
    assert bob_headers  # Bob exists only to own the material Alice must not see.
    anchor = (datetime.now(UTC) - timedelta(days=8)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    for owner in (alice_id, bob_id):
        db_session.add(
            StageProgress(
                user_id=owner,
                current_stage=1,
                completed_stages=[],
                stage_started_at=anchor,
                program_started_at=anchor,
            )
        )
    await db_session.commit()

    mine = await _seed_reflection_source(
        db_session, alice_id, "Alice's own morning", anchor + timedelta(days=1)
    )
    await _seed_reflection_source(
        db_session, bob_id, "Bob's own morning", anchor + timedelta(days=1)
    )
    await _seed_reflection_source(
        db_session,
        bob_id,
        "Bob's week in review",
        anchor + timedelta(days=6),
        reflection_level="week",
        reflection_scope_key="c1:w1",
    )
    db_session.add(
        PromotedQuote(
            user_id=bob_id,
            source_entry_id=mine.id,
            anchor_start=0,
            anchor_end=5,
            anchor_text="Alice",
        )
    )
    await db_session.commit()

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=alice_headers,
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    items = resp.json()["items"]
    assert [item["body"] for item in items] == ["Alice's own morning"]
    assert items[0]["promoted_quotes"] == []


@pytest.mark.asyncio
async def test_idor_reflection_current_never_reports_another_users_review(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``GET /reflections/current`` names only the caller's own review per scope.

    Like ``/sources`` it takes no ``*_id`` parameter, so ownership rides on the
    ``user_id`` predicate of the existing-review lookup. Bob holds a live
    ``c1:w2`` review; Alice, on the same day of the same week, must see that
    scope as open (``existing_entry_id`` null) while Bob sees his own id -- so
    the null cannot be satisfied by a lookup that finds nothing for anyone.
    Neither payload carries a ``user_id`` anywhere.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_reflection_current")
    bob_headers, bob_id = await _signup(async_client, "bob_reflection_current")
    anchor = (datetime.now(UTC) - timedelta(days=8)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    for owner in (alice_id, bob_id):
        db_session.add(
            StageProgress(
                user_id=owner,
                current_stage=1,
                completed_stages=[],
                stage_started_at=anchor,
                program_started_at=anchor,
            )
        )
    await db_session.commit()
    bobs_review = await _seed_reflection_source(
        db_session,
        bob_id,
        "Bob's second week, begun early",
        anchor + timedelta(days=8),
        reflection_level="week",
        reflection_scope_key="c1:w2",
    )

    alice = await async_client.get("/reflections/current", headers=alice_headers)
    bob = await async_client.get("/reflections/current", headers=bob_headers)

    assert alice.status_code == HTTPStatus.OK, alice.text
    assert bob.status_code == HTTPStatus.OK, bob.text
    alice_ids = {s["scope_key"]: s["existing_entry_id"] for s in alice.json()["scopes"]}
    bob_ids = {s["scope_key"]: s["existing_entry_id"] for s in bob.json()["scopes"]}
    assert alice_ids["c1:w2"] is None
    assert bob_ids["c1:w2"] == bobs_review.id
    assert bobs_review.id not in alice_ids.values()
    assert "user_id" not in alice.text
    assert "user_id" not in bob.text


@pytest.mark.asyncio
async def test_idor_wide_scope_sources_never_serve_another_users_material(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The widest scopes stay owner-scoped too, and add no id to authorize.

    The section and course levels (#2866) decompose into many child scopes and
    many weeks of dailies, so they widen the blast radius of any missing
    ``user_id`` predicate more than a single week ever could: one unscoped join
    would hand over most of another account's journal. No new ``*_id`` field is
    introduced on the request — the endpoint still takes only ``level`` and
    ``scope_key`` — so there is still nothing for the ``resolve_owned_*``
    helpers to authorize, and what is asserted is that the structural scoping
    holds at the widest level.

    Bob's review is keyed to a CHILD of the requested scope (stage 5, inside
    section 2), and that placement is the whole test. Keyed to ``c1:x2`` — the
    scope Alice asks for — it would prove nothing: ``_load_reflection_refs``
    already filters ``reflection_scope_key != scope_key`` so a review never
    stands in for itself, and that predicate excludes the row for every caller,
    ownership or not. Deleting ``JournalEntry.user_id == user_id`` from that
    query leaves such a test green. From a child scope the mutant is visible
    twice over: Bob's review short-circuits the stage-5 subtree, so it appears
    in Alice's feed AND her own week-13 page disappears from it. Her two
    entries being present is also what stops "excluded" being satisfied by an
    empty feed.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_wide_scope")
    _bob_headers, bob_id = await _signup(async_client, "bob_wide_scope")
    anchor = (datetime.now(UTC) - timedelta(days=130)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    for owner in (alice_id, bob_id):
        db_session.add(
            StageProgress(
                user_id=owner,
                current_stage=6,
                completed_stages=[],
                stage_started_at=anchor,
                program_started_at=anchor,
            )
        )
    await db_session.commit()

    # Program day 64 is week 10 (stage 4) and day 88 is week 13 (stage 5) —
    # both inside section 2, which spans stages 4-6 / weeks 10-18.
    await _seed_reflection_source(
        db_session, alice_id, "Alice's tenth week", anchor + timedelta(days=64)
    )
    await _seed_reflection_source(
        db_session, alice_id, "Alice's thirteenth week", anchor + timedelta(days=88)
    )
    await _seed_reflection_source(
        db_session, bob_id, "Bob's tenth week", anchor + timedelta(days=64)
    )
    await _seed_reflection_source(
        db_session,
        bob_id,
        "Bob's fifth stage in review",
        anchor + timedelta(days=104),
        reflection_level="stage",
        reflection_scope_key="c1:s5",
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "section", "scope_key": "c1:x2"},
        headers=alice_headers,
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    bodies = [item["body"] for item in resp.json()["items"]]
    assert bodies == ["Alice's tenth week", "Alice's thirteenth week"]


@pytest.mark.asyncio
async def test_idor_past_cycle_sources_never_cross_accounts(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A past-cycle scope reads only the CALLER's own retained anchor and entries.

    Retaining per-cycle anchors (#2894) added a second anchor source to the
    sources feed, so this extends the sibling test above onto that path. There
    is still no ownership guard to write and no ``resolve_owned_*`` helper to
    call: the anchors live on the caller's own ``stageprogress`` row, whose
    ``user_id`` is UNIQUE and which is reached only through
    ``get_user_progress(session, current_user)``. No request schema on this
    endpoint carries an id of any kind, so there is no cross-tenant read path to
    defend — the safety is structural rather than a check that could be
    forgotten. What this pins is that the structure holds: Bob, whose own
    cycle-1 anchor was destroyed, sees neither Alice's anchor nor Alice's
    cycle-1 entries, and the read persists nothing.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_past_cycle")
    bob_headers, bob_id = await _signup(async_client, "bob_past_cycle")
    cycle_two_anchor = (datetime.now(UTC) - timedelta(days=30)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    alice_cycle_one = cycle_two_anchor - timedelta(days=370)
    db_session.add(
        StageProgress(
            user_id=alice_id,
            current_stage=1,
            completed_stages=[],
            stage_started_at=cycle_two_anchor,
            program_started_at=cycle_two_anchor,
            cycle_number=2,
            past_cycle_anchors=[alice_cycle_one.isoformat()],
        )
    )
    db_session.add(
        StageProgress(
            user_id=bob_id,
            current_stage=1,
            completed_stages=[],
            stage_started_at=cycle_two_anchor,
            program_started_at=cycle_two_anchor,
            cycle_number=2,
            past_cycle_anchors=[None],
        )
    )
    await db_session.commit()

    await _seed_reflection_source(
        db_session, alice_id, "Alice cycle one, week one", alice_cycle_one + timedelta(days=2)
    )
    # A control inside BOB's OWN cycle-1 week-1 window, had his anchor survived:
    # its absence is caused by his unrecorded anchor, not by an empty account.
    await _seed_reflection_source(
        db_session, bob_id, "Bob cycle one, week one", alice_cycle_one + timedelta(days=2)
    )

    alice_resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=alice_headers,
    )
    bob_resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=bob_headers,
    )

    # Alice's own past cycle resolves, and serves only her own material.
    assert alice_resp.status_code == HTTPStatus.OK, alice_resp.text
    alice_body = alice_resp.json()
    assert alice_body["anchor_status"] == "recorded"
    assert [item["body"] for item in alice_body["items"]] == ["Alice cycle one, week one"]

    # Bob's is unrecorded — and Alice's anchor did not stand in for his.
    assert bob_resp.status_code == HTTPStatus.OK, bob_resp.text
    bob_body = bob_resp.json()
    assert bob_body["anchor_status"] == "unrecorded"
    assert bob_body["items"] == []
    assert bob_body["window_start"] is None
    assert bob_body["window_end"] is None

    # Neither progress row was mutated or persisted by the read.
    rows = (
        (
            await db_session.execute(
                select(StageProgress).where(col(StageProgress.user_id).in_([alice_id, bob_id]))
            )
        )
        .scalars()
        .all()
    )
    by_user = {row.user_id: row for row in rows}
    assert by_user[alice_id].past_cycle_anchors == [alice_cycle_one.isoformat()]
    assert by_user[bob_id].past_cycle_anchors == [None]
    assert by_user[alice_id].cycle_number == 2
    assert by_user[bob_id].cycle_number == 2


async def _seed_cross_tenant_suggestion(
    session: AsyncSession,
    *,
    entry_id: int,
    owner_id: int,
    goal_id: int,
) -> int:
    """Seed Bob a suggestion whose ``goal_id`` points at Alice's goal.

    Not reachable through the API — detection only ever proposes the caller's
    own goals — so it is written directly, which is exactly the state a bug in
    the resolver would have to survive.
    """
    suggestion = CompletionSuggestion(
        journal_entry_id=entry_id,
        user_id=owner_id,
        target_type=CompletionTargetType.HABIT,
        goal_id=goal_id,
        label="went for a run",
        anchor_start=0,
        anchor_end=10,
        anchor_text="went for a",
        completed_units=5.0,
        completed_on=date(2026, 9, 11),
    )
    session.add(suggestion)
    await session.commit()
    await session.refresh(suggestion)
    assert suggestion.id is not None
    return suggestion.id


async def _seed_goal_for(session: AsyncSession, user_id: int) -> int:
    """Seed one habit + clear-tier goal owned by ``user_id``; return the goal id."""
    habit = Habit(
        name="Run",
        icon="🏃",
        start_date=date(2025, 1, 1),
        energy_cost=10,
        energy_return=20,
        user_id=user_id,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    goal = Goal(
        habit_id=habit.id,
        title="Daily run",
        tier="clear",
        target=5.0,
        target_unit="units",
        frequency=1.0,
        frequency_unit="per_day",
        is_additive=True,
    )
    session.add(goal)
    await session.commit()
    await session.refresh(goal)
    assert goal.id is not None
    return goal.id


@pytest.mark.asyncio
async def test_accepting_a_suggestion_pointing_at_another_tenants_goal_404s_and_writes_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Accepting across tenants is a 404 AND leaves no ``goalcompletion`` row.

    Neither ``completed_units`` nor ``completed_on`` enters a request schema —
    both are server-set by detection — so the ownership boundary itself is
    unchanged. The case is asserted anyway because the accept path now *writes
    more* than it used to: a 404 that still logged units against Alice's goal
    would be the bug this test exists for, and only the second half can see it.
    """
    _, alice_id = await _signup(async_client, "suggestion_accept_alice")
    bob_headers, bob_id = await _signup(async_client, "suggestion_accept_bob")
    alice_goal_id = await _seed_goal_for(db_session, alice_id)

    entry = await async_client.post(
        "/journal/", json={"message": _JOURNAL_PROBE_MESSAGE}, headers=bob_headers
    )
    assert entry.status_code == HTTPStatus.CREATED
    suggestion_id = await _seed_cross_tenant_suggestion(
        db_session,
        entry_id=int(entry.json()["id"]),
        owner_id=bob_id,
        goal_id=alice_goal_id,
    )

    resp = await async_client.post(
        f"/journal/suggestions/{suggestion_id}/accept", headers=bob_headers
    )

    assert resp.status_code == HTTPStatus.NOT_FOUND
    db_session.expire_all()
    completions = (
        (await db_session.execute(select(GoalCompletion).execution_options(populate_existing=True)))
        .scalars()
        .all()
    )
    assert list(completions) == []
    # The suggestion is untouched: no status flip smuggled past the refusal.
    refreshed = await db_session.get(CompletionSuggestion, suggestion_id)
    assert refreshed is not None
    assert refreshed.status == SuggestionStatus.PENDING


# ── Admin feedback triage: ids in a command body (#2900) ──────────────────
#
# The triage routes are role-gated, not owner-gated: an administrator acts on
# every account's reports by design, so "another tenant's id" is not a refusal
# there. What still has to hold is the scope check on ids that ride in a body:
# a draft may only quote notes on the report it is drafting, and a duplicate
# link may only target a report that exists. Each rejection is 404, and each
# leaves nothing behind -- no link, no event, no note text in the response.


@pytest.mark.asyncio
async def test_a_draft_cannot_quote_a_note_from_another_report(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A note id belonging to a different report is 404 and its text never renders."""
    admin = await make_account(db_session, "idor_triage_admin@example.com", admin=True)
    alice = await make_account(db_session, "idor_triage_alice@example.com")
    bob = await make_account(db_session, "idor_triage_bob@example.com")
    alices = await seed_report(db_session, alice.user_id)
    bobs = await seed_report(db_session, bob.user_id)
    foreign = FeedbackNote(report_id=bobs.id or 0, body="BOBS-REPORT-NOTE-SENTINEL")
    db_session.add(foreign)
    await db_session.commit()
    foreign_id, alices_ref = foreign.id, alices.public_id
    events_before = await row_count(db_session, FeedbackTriageEvent)

    resp = await async_client.post(
        f"/admin/feedback/{alices_ref}/draft",
        json={**DRAFT_BODY, "note_ids": [foreign_id]},
        headers=admin.headers,
    )

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json()["detail"] == "feedback_note_not_found"
    assert "BOBS-REPORT-NOTE-SENTINEL" not in resp.text
    assert await row_count(db_session, FeedbackTriageEvent) == events_before


@pytest.mark.asyncio
async def test_a_duplicate_link_to_a_report_that_does_not_exist_persists_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """An unknown target reference is 404; the source keeps no link and gains no event."""
    admin = await make_account(db_session, "idor_link_admin@example.com", admin=True)
    alice = await make_account(db_session, "idor_link_alice@example.com")
    report = await seed_report(db_session, alice.user_id)
    report_id, public_id = report.id or 0, report.public_id

    resp = await async_client.post(
        f"/admin/feedback/{public_id}/actions",
        json={"action": "link_duplicate", "target_public_id": "FB-22222222"},
        headers=admin.headers,
    )

    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json()["detail"] == "feedback_report_not_found"
    assert await report_state(db_session, report_id) == ("new", None)
    assert await row_count(db_session, FeedbackTriageEvent) == 0


@pytest.mark.asyncio
async def test_a_non_admin_cannot_link_their_report_to_another_tenants(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The reporter holding both references is still refused, and nothing is written."""
    alice = await make_account(db_session, "idor_nonadmin_alice@example.com")
    bob = await make_account(db_session, "idor_nonadmin_bob@example.com")
    alices = await seed_report(db_session, alice.user_id)
    bobs = await seed_report(db_session, bob.user_id)
    alices_id, alices_ref, bobs_ref = alices.id or 0, alices.public_id, bobs.public_id

    resp = await async_client.post(
        f"/admin/feedback/{alices_ref}/actions",
        json={"action": "link_duplicate", "target_public_id": bobs_ref},
        headers=alice.headers,
    )

    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert await report_state(db_session, alices_id) == ("new", None)
    assert await row_count(db_session, FeedbackTriageEvent) == 0


@pytest.mark.asyncio
async def test_idor_list_all_promotions_never_serves_another_users_quotes(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``GET /promotions`` serves the caller's own quotes and never anyone else's.

    The route takes no ``*_id`` parameter, so there is no id to authorize with the
    ``resolve_owned_*`` helpers; ownership rides on three ``user_id`` predicates
    instead, and each is pinned here by a row that only that predicate excludes:

    * Bob's quote on Bob's own entry -- the quote's ``user_id`` predicate.
    * Bob's quote anchored on *Alice's* entry id -- the source join's ``user_id``
      predicate would not catch it, but the quote's own does; and Alice's quote
      on Bob's entry is caught only by the source join's predicate.
    * Alice's control quote folded into *Bob's* review -- the inclusion join's
      ``user_id`` predicate, so Bob's review title never leaks through
      ``included_in_title``.

    Alice's control quote is present, so "excluded" is never satisfied by an
    empty list, and the read persists nothing: the table is unchanged.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_list_promotions")
    bob_headers, bob_id = await _signup(async_client, "bob_list_promotions")
    assert bob_headers  # Bob exists only to own the material Alice must not see.
    alices = JournalEntry(user_id=alice_id, sender="user", message="Alice's page", title="Mine")
    bobs = JournalEntry(user_id=bob_id, sender="user", message="Bob's page", title="Bob's")
    bobs_review = JournalEntry(
        user_id=bob_id,
        sender="user",
        message="Bob's week",
        title="Bob's secret week",
        tag="hierarchical_reflection",
        reflection_level="week",
        reflection_scope_key="c1:w1",
    )
    db_session.add_all([alices, bobs, bobs_review])
    await db_session.commit()
    control = PromotedQuote(
        user_id=alice_id,
        source_entry_id=alices.id,
        anchor_start=0,
        anchor_end=5,
        anchor_text="Alice",
        included_in_entry_id=bobs_review.id,
    )
    db_session.add_all(
        [
            control,
            PromotedQuote(
                user_id=bob_id,
                source_entry_id=bobs.id,
                anchor_start=0,
                anchor_end=3,
                anchor_text="Bob",
            ),
            PromotedQuote(
                user_id=bob_id,
                source_entry_id=alices.id,
                anchor_start=0,
                anchor_end=5,
                anchor_text="Alice",
            ),
            PromotedQuote(
                user_id=alice_id,
                source_entry_id=bobs.id,
                anchor_start=0,
                anchor_end=3,
                anchor_text="Bob",
            ),
        ]
    )
    await db_session.commit()
    count_query = select(func.count()).select_from(PromotedQuote)
    before = (await db_session.execute(count_query)).scalar_one()

    resp = await async_client.get("/promotions", headers=alice_headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    body = resp.json()
    assert [item["id"] for item in body["items"]] == [control.id]
    assert body["total"] == 1
    assert body["items"][0]["included_in_title"] is None
    assert body["items"][0]["source_title"] == "Mine"
    assert "user_id" not in body["items"][0]
    assert (await db_session.execute(count_query)).scalar_one() == before


def _letter_quote(user_id: int, marginalia_id: int) -> PromotedQuote:
    """A quote of ``user_id``'s lifted from the letter on note ``marginalia_id``."""
    return PromotedQuote(
        user_id=user_id,
        source_kind=PromotedQuoteSourceKind.LETTER,
        source_marginalia_id=marginalia_id,
        anchor_start=0,
        anchor_end=1,
        anchor_text="A",
    )


@pytest.mark.asyncio
async def test_idor_list_all_promotions_never_lists_a_letter_quote_across_tenants(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A letter quote lists only when both its note and the note's entry are the caller's.

    ``GET /promotions`` reaches a letter's parent entry through two joins, each
    scoped to the caller, and each is pinned by a row only that join excludes
    (#3656). Both are Alice's quotes, so the quote's own ``user_id`` predicate
    lets them through:

    * a note whose denormalized ``user_id`` is Bob's, on Alice's entry -- only
      the margin-note join's ``user_id`` predicate catches it;
    * a note naming Alice, on Bob's entry -- only the parent-entry join's
      ``user_id`` predicate catches it, so Bob's entry title never leaks
      through ``source_title``.

    Alice's control letter quote is present, so "excluded" is never satisfied
    by an empty list, and the read persists nothing.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_list_letter_quotes")
    _bob_headers, bob_id = await _signup(async_client, "bob_list_letter_quotes")
    own_note = await _seed_expanded_marginalia(db_session, owner_id=alice_id)
    bobs_note_on_alices_entry = await _seed_expanded_marginalia(
        db_session, owner_id=alice_id, column_user_id=bob_id
    )
    alices_note_on_bobs_entry = await _seed_expanded_marginalia(
        db_session, owner_id=bob_id, column_user_id=alice_id
    )
    control = _letter_quote(alice_id, own_note)
    db_session.add_all(
        [
            control,
            _letter_quote(alice_id, bobs_note_on_alices_entry),
            _letter_quote(alice_id, alices_note_on_bobs_entry),
        ]
    )
    await db_session.commit()
    count_query = select(func.count()).select_from(PromotedQuote)
    before = (await db_session.execute(count_query)).scalar_one()

    resp = await async_client.get("/promotions", headers=alice_headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    body = resp.json()
    assert [item["id"] for item in body["items"]] == [control.id]
    assert body["total"] == 1
    assert body["items"][0]["source_marginalia_id"] == own_note
    assert (await db_session.execute(count_query)).scalar_one() == before


# ── #3658: promoting from a letter or a chapter ──────────────────────────

#: ``"An"`` of :func:`_seed_expanded_marginalia`'s letter, "An expanded letter."
_LETTER_SPAN: dict[str, int] = {"anchor_start": 0, "anchor_end": 2}


def _letter_routes(marginalia_id: int) -> tuple[str, str]:
    """The letter promote and promotions paths for note ``marginalia_id``."""
    base = f"/journal/marginalia/{marginalia_id}/letter"
    return f"{base}/promote", f"{base}/promotions"


async def _promoted_quote_count(db_session: AsyncSession) -> int:
    """Every ``promotedquote`` row in storage."""
    count_query = select(func.count()).select_from(PromotedQuote)
    return int((await db_session.execute(count_query)).scalar_one())


@pytest.mark.asyncio
async def test_idor_letter_promote_routes_404_on_another_users_note_and_persist_nothing(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """Bob's note is ``marginalia_not_found`` to Alice on both letter routes, and audited.

    The denial reads exactly like a note that never existed, so the id is no
    oracle, and the audit row names the note and the prober. Nothing is stored.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_letter_promote")
    _bob_headers, bob_id = await _signup(async_client, "bob_letter_promote")
    bobs_note = await _seed_expanded_marginalia(db_session, owner_id=bob_id)
    promote, promotions = _letter_routes(bobs_note)
    missing_promote, _missing_promotions = _letter_routes(_DEFINITELY_MISSING_ID)

    with caplog.at_level(logging.WARNING):
        write = await async_client.post(promote, json=_LETTER_SPAN, headers=alice_headers)
        read = await async_client.get(promotions, headers=alice_headers)
    missing = await async_client.post(missing_promote, json=_LETTER_SPAN, headers=alice_headers)

    assert write.status_code == read.status_code == HTTPStatus.NOT_FOUND
    assert write.json() == read.json() == missing.json() == {"detail": "marginalia_not_found"}
    assert await _promoted_quote_count(db_session) == 0
    denials = [
        (getattr(record, "resource", None), getattr(record, "resource_id", None))
        for record in _denial_records(caplog)
        if getattr(record, "user_id", None) == alice_id
    ]
    assert denials == [("marginalia", bobs_note), ("marginalia", bobs_note)]


@pytest.mark.asyncio
async def test_idor_letter_promote_routes_404_on_a_drifted_note_and_persist_nothing(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """A note reaches Alice only when both it and the entry it sits on are hers.

    * a note whose denormalized ``user_id`` is Bob's, on Alice's entry -- the
      note's own scope refuses it;
    * a note naming Alice, on Bob's entry -- only the parent-entry check
      refuses it, and that denial is audited against the entry.

    Both letter routes 404 on each, and no quote is stored.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_letter_drift")
    _bob_headers, bob_id = await _signup(async_client, "bob_letter_drift")
    bobs_note_on_alices_entry = await _seed_expanded_marginalia(
        db_session, owner_id=alice_id, column_user_id=bob_id
    )
    alices_note_on_bobs_entry = await _seed_expanded_marginalia(
        db_session, owner_id=bob_id, column_user_id=alice_id
    )
    drifted_entry = (
        await db_session.execute(
            select(col(Marginalia.journal_entry_id)).where(
                col(Marginalia.id) == alices_note_on_bobs_entry
            )
        )
    ).scalar_one()

    with caplog.at_level(logging.WARNING):
        for note, detail in (
            (bobs_note_on_alices_entry, "marginalia_not_found"),
            (alices_note_on_bobs_entry, "journal_entry_not_found"),
        ):
            promote, promotions = _letter_routes(note)
            write = await async_client.post(promote, json=_LETTER_SPAN, headers=alice_headers)
            read = await async_client.get(promotions, headers=alice_headers)
            assert write.status_code == read.status_code == HTTPStatus.NOT_FOUND
            assert write.json() == read.json() == {"detail": detail}

    assert await _promoted_quote_count(db_session) == 0
    audited = {
        (getattr(record, "resource", None), getattr(record, "resource_id", None))
        for record in _denial_records(caplog)
    }
    assert ("journal_entry", drifted_entry) in audited
    assert ("marginalia", bobs_note_on_alices_entry) in audited


@pytest.mark.asyncio
async def test_idor_course_promote_routes_mask_a_locked_chapter_and_persist_nothing(
    async_client: AsyncClient, db_session: AsyncSession, tmp_path: Path
) -> None:
    """A chapter locked for the caller is ``content_not_found`` on both course routes.

    The chapter's body is on the shelf, so a gate that let the write through
    would store a quote: the empty table is what proves the mask held, and the
    detail matches a chapter that never existed (BUG-COURSE-004).
    """
    headers, _ = await _signup(async_client, "locked_chapter_promote")
    shelf = tmp_path / "content"
    (shelf / "markdown").mkdir(parents=True)
    (shelf / "markdown" / "locked.md").write_text("A locked chapter body.")
    chapter_meta = {
        "id": "idor-locked-1",
        "stage": 2,
        "chapter": 1,
        "slug": "locked",
        "title": "Locked",
        "content_type": "chapter",
        "release_day": 0,
        "order": 1,
        "path": "markdown/locked.md",
    }
    (shelf / "manifest.json").write_text(
        json.dumps({"schema_version": "1.1.0", "chapters": [chapter_meta], "site_resources": []})
    )
    stage = CourseStage(
        title="S2",
        subtitle="x",
        stage_number=2,
        overview_url="https://example.com/s2",
        category="x",
        aspect="x",
        spiral_dynamics_color="x",
        growing_up_stage="x",
        divine_gender_polarity="x",
        relationship_to_free_will="active",
        free_will_description="x",
    )
    db_session.add(stage)
    await db_session.flush()
    item = StageContent(
        course_stage_id=stage.id,
        title="Locked",
        content_type="chapter",
        release_day=0,
        url=content_ref("idor-locked-1"),
    )
    db_session.add(item)
    await db_session.commit()
    await db_session.refresh(item)
    span = {"anchor_start": 0, "anchor_end": 8}

    set_content_repository_for_tests(ContentRepository(shelf))
    try:
        write = await async_client.post(
            f"/course/content/{item.id}/promote", json=span, headers=headers
        )
        read = await async_client.get(f"/course/content/{item.id}/promotions", headers=headers)
        missing = await async_client.post(
            f"/course/content/{_DEFINITELY_MISSING_ID}/promote", json=span, headers=headers
        )
    finally:
        reset_content_repository_for_tests()

    assert write.status_code == read.status_code == missing.status_code == HTTPStatus.NOT_FOUND
    assert write.json() == read.json() == missing.json() == {"detail": "content_not_found"}
    assert await _promoted_quote_count(db_session) == 0


async def _ui_flags_row(db_session: AsyncSession, user_id: int) -> UserUiFlags:
    """Read ``user_id``'s stored ui-flags row from storage, not the identity map."""
    return (
        (
            await db_session.execute(
                select(UserUiFlags)
                .where(col(UserUiFlags.user_id) == user_id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .one()
    )


@pytest.mark.asyncio
async def test_idor_ui_flags_writing_habit_link_foreign_habit_returns_403(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot point his writing timer at Alice's habit.

    ``PATCH /ui-flags`` carries ``writing_session_habit_id`` in the body, so no
    path-parameter dependency sees it. An unguarded write would let a finished
    writing session check in against a stranger's habit. The refusal is 403 --
    Alice's habit exists -- it is audited, and it is atomic: the boolean Bob sent
    in the same body is not applied, and his prior link survives.
    """
    alice_headers, _alice_id = await _signup(async_client, "alice_link")
    bob_headers, bob_id = await _signup(async_client, "bob_link")
    alice_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=alice_headers
    )
    bob_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=bob_headers
    )
    alice_habit_id = int(alice_habit.json()["id"])
    bob_habit_id = int(bob_habit.json()["id"])
    own = await async_client.patch(
        "/ui-flags", json={"writing_session_habit_id": bob_habit_id}, headers=bob_headers
    )
    assert own.status_code == HTTPStatus.OK

    with caplog.at_level(logging.WARNING):
        attack = await async_client.patch(
            "/ui-flags",
            json={"writing_session_habit_id": alice_habit_id, "has_seen_welcome": True},
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"

    stored = await _ui_flags_row(db_session, bob_id)
    assert stored.writing_session_habit_id == bob_habit_id
    assert stored.has_seen_welcome is False

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "habit"
    assert getattr(denials[0], "resource_id", None) == alice_habit_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_ui_flags_link_to_foreign_non_timer_habit_is_403_not_422(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Ownership is decided before the unit rule (#3150).

    Alice's habit counts ``units``, which the link guard would refuse with a
    422 -- but answering 422 to Bob would tell him what Alice's goals measure.
    The refusal is the same 403 a timer-unit habit of hers draws, and Bob's row
    is untouched.
    """
    alice_headers, _alice_id = await _signup(async_client, "alice_units_link")
    bob_headers, bob_id = await _signup(async_client, "bob_units_link")
    alice_habit = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    alice_habit_id = int(alice_habit.json()["id"])

    attack = await async_client.patch(
        "/ui-flags", json={"writing_session_habit_id": alice_habit_id}, headers=bob_headers
    )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"
    stored = await _ui_flags_row(db_session, bob_id)
    assert stored.writing_session_habit_id is None


@pytest.mark.asyncio
async def test_idor_habit_create_goals_block_carries_no_foreign_id(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """``POST /habits/`` ``goals`` names no other row, so it has nothing to authorise (#3150).

    The block is units, cadence and three numbers. It refuses unknown fields,
    so a forged ``habit_id`` or ``goal_group_id`` cannot ride in it to reparent
    the new tiers onto a stranger's habit or group: the request is a 422 and
    no habit is written.
    """
    alice_headers, _alice_id = await _signup(async_client, "alice_goals_block")
    bob_headers, bob_id = await _signup(async_client, "bob_goals_block")
    alice_habit = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    alice_habit_id = int(alice_habit.json()["id"])

    for forged in ({"habit_id": alice_habit_id}, {"goal_group_id": alice_habit_id}):
        attack = await async_client.post(
            "/habits/",
            json={**_HABIT_PAYLOAD, "goals": {**_TIMER_GOALS, **forged}},
            headers=bob_headers,
        )
        assert attack.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    bob_rows = await db_session.execute(
        select(Habit).where(col(Habit.user_id) == bob_id).execution_options(populate_existing=True)
    )
    assert bob_rows.scalars().all() == []
    alice_goals = await db_session.execute(select(Goal).where(col(Goal.habit_id) == alice_habit_id))
    assert len(alice_goals.scalars().all()) == len(("low", "clear", "stretch"))


@pytest.mark.asyncio
async def test_idor_ui_flags_writing_habit_link_missing_habit_404s_and_persists_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A link to a habit nobody owns is 404, unaudited, and writes nothing."""
    headers, user_id = await _signup(async_client, "carol_link")

    with caplog.at_level(logging.WARNING):
        probe = await async_client.patch(
            "/ui-flags",
            json={"writing_session_habit_id": _DEFINITELY_MISSING_ID, "has_seen_welcome": True},
            headers=headers,
        )

    assert probe.status_code == HTTPStatus.NOT_FOUND
    assert _denial_records(caplog) == []
    stored = await _ui_flags_row(db_session, user_id)
    assert stored.writing_session_habit_id is None
    assert stored.has_seen_welcome is False


async def _practice_habit_link(db_session: AsyncSession, user_practice_id: int) -> int | None:
    """Read a selection's stored habit link from storage, not the identity map."""
    row = await db_session.get(UserPractice, user_practice_id, populate_existing=True)
    assert row is not None
    return row.habit_id


@pytest.mark.asyncio
async def test_idor_practice_habit_link_foreign_habit_returns_403_and_changes_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob cannot point his practice at Alice's habit (#3151).

    ``PATCH /user-practices/{id}/habit`` carries ``habit_id`` in the body, so the
    path dependency that proves Bob owns the selection says nothing about the
    habit. An unguarded write would let Bob's sessions check in against a
    stranger's habit. The refusal is 403 -- Alice's habit exists -- it is
    audited, and Bob's prior link survives.
    """
    alice_headers, _alice_id = await _signup(async_client, "alice_practice_link")
    bob_headers, bob_id = await _signup(async_client, "bob_practice_link")
    alice_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=alice_headers
    )
    bob_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=bob_headers
    )
    alice_habit_id = int(alice_habit.json()["id"])
    bob_habit_id = int(bob_habit.json()["id"])
    bob_practice_id = await _create_user_practice(async_client, db_session, bob_headers, bob_id)
    own = await async_client.patch(
        f"/user-practices/{bob_practice_id}/habit",
        json={"habit_id": bob_habit_id},
        headers=bob_headers,
    )
    assert own.status_code == HTTPStatus.OK

    with caplog.at_level(logging.WARNING):
        attack = await async_client.patch(
            f"/user-practices/{bob_practice_id}/habit",
            json={"habit_id": alice_habit_id},
            headers=bob_headers,
        )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"
    assert await _practice_habit_link(db_session, bob_practice_id) == bob_habit_id

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource", None) == "habit"
    assert getattr(denials[0], "resource_id", None) == alice_habit_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_practice_habit_link_foreign_non_timer_habit_is_403_not_422(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Ownership is decided before the unit rule (#3151).

    Alice's habit counts ``units``, which the link guard would refuse with a
    422 -- but answering 422 to Bob would tell him what Alice's goals measure.
    The refusal is the same 403, and Bob's selection stays unlinked.
    """
    alice_headers, _alice_id = await _signup(async_client, "alice_units_practice")
    bob_headers, bob_id = await _signup(async_client, "bob_units_practice")
    alice_habit = await async_client.post("/habits/", json=_HABIT_PAYLOAD, headers=alice_headers)
    alice_habit_id = int(alice_habit.json()["id"])
    bob_practice_id = await _create_user_practice(async_client, db_session, bob_headers, bob_id)

    attack = await async_client.patch(
        f"/user-practices/{bob_practice_id}/habit",
        json={"habit_id": alice_habit_id},
        headers=bob_headers,
    )

    assert attack.status_code == HTTPStatus.FORBIDDEN
    assert attack.json()["detail"] == "forbidden"
    assert await _practice_habit_link(db_session, bob_practice_id) is None


@pytest.mark.asyncio
async def test_idor_practice_habit_link_on_foreign_practice_returns_403_and_changes_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Bob cannot rewire Alice's practice, even to a habit of his own (#3151).

    The path's selection is resolved first: Alice's is 403 to Bob, and her
    existing link to her own habit is untouched.
    """
    alice_headers, alice_id = await _signup(async_client, "alice_practice_owner")
    bob_headers, _bob_id = await _signup(async_client, "bob_practice_rewire")
    alice_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=alice_headers
    )
    bob_habit = await async_client.post(
        "/habits/", json=_LINKABLE_HABIT_PAYLOAD, headers=bob_headers
    )
    alice_habit_id = int(alice_habit.json()["id"])
    alice_practice_id = await _create_user_practice(
        async_client, db_session, alice_headers, alice_id
    )
    await async_client.patch(
        f"/user-practices/{alice_practice_id}/habit",
        json={"habit_id": alice_habit_id},
        headers=alice_headers,
    )

    for body in ({"habit_id": int(bob_habit.json()["id"])}, {"habit_id": None}):
        attack = await async_client.patch(
            f"/user-practices/{alice_practice_id}/habit", json=body, headers=bob_headers
        )
        assert attack.status_code == HTTPStatus.FORBIDDEN

    assert await _practice_habit_link(db_session, alice_practice_id) == alice_habit_id


@pytest.mark.asyncio
async def test_idor_practice_habit_link_missing_habit_404s_and_persists_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A link to a habit nobody owns is 404, unaudited, and writes nothing."""
    headers, user_id = await _signup(async_client, "carol_practice_link")
    user_practice_id = await _create_user_practice(async_client, db_session, headers, user_id)

    with caplog.at_level(logging.WARNING):
        probe = await async_client.patch(
            f"/user-practices/{user_practice_id}/habit",
            json={"habit_id": _DEFINITELY_MISSING_ID},
            headers=headers,
        )

    assert probe.status_code == HTTPStatus.NOT_FOUND
    assert _denial_records(caplog) == []
    assert await _practice_habit_link(db_session, user_practice_id) is None


@pytest.mark.asyncio
async def test_admin_purge_rejects_non_admin_and_spares_rows(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A non-admin cannot purge anyone's deleted pages; nothing is removed (#3063)."""
    victim_headers, victim_id = await _signup(async_client, "purgevictim")
    entry = await async_client.post(
        "/journal/", json={"message": "mine", "classification": "personal"}, headers=victim_headers
    )
    entry_id = entry.json()["id"]
    await async_client.delete(f"/journal/{entry_id}", headers=victim_headers)
    await db_session.execute(
        update(JournalEntry)
        .where(col(JournalEntry.id) == entry_id)
        .values(deleted_at=datetime.now(UTC) - timedelta(days=PURGE_MIN_RETENTION_DAYS + 30))
    )
    await db_session.commit()
    attacker_headers, _ = await _signup(async_client, "purgeattacker")

    resp = await async_client.post(
        "/admin/maintenance/journal-entries",
        params={"older_than_days": PURGE_MIN_RETENTION_DAYS},
        headers=attacker_headers,
    )

    assert resp.status_code == HTTPStatus.FORBIDDEN
    remaining = await db_session.execute(
        select(func.count())
        .select_from(JournalEntry)
        .where(col(JournalEntry.user_id) == victim_id)
        .execution_options(populate_existing=True)
    )
    assert remaining.scalar_one() == 1


async def _authorization_rows(db_session: AsyncSession) -> tuple[int, int]:
    """How many authorization codes and agent grants exist, read from storage."""
    codes = await db_session.execute(select(func.count()).select_from(OAuthAuthorizationCode))
    grants = await db_session.execute(select(func.count()).select_from(AgentGrant))
    return codes.scalar_one(), grants.scalar_one()


@pytest.mark.asyncio
async def test_idor_oauth_authorize_refuses_another_accounts_vault_and_writes_no_code(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob cannot approve an agent for Alice's vault (#3532).

    ``GET /oauth/authorize`` carries the vault in its RFC 8707 ``resource``, so
    nothing keyed on a path sees it. A signed-in Bob naming Alice's vault MCP
    URL -- on the bearer path and through the consent page's own sign-in form --
    is refused with ``invalid_target`` before any consent page is drawn, with no
    redirect, no code and no grant written, and the refusal names neither
    vault: not on the page, not in the audit line.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_oauth")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_oauth")
    alice_resource = await oauth_flow.connect_vault(db_session, alice_id, "alice-oauth")
    await oauth_flow.connect_vault(db_session, bob_id, "bob-oauth")
    client_id = await oauth_flow.register_agent(async_client)
    params = oauth_flow.authorize_params(client_id, alice_resource)

    with caplog.at_level(logging.WARNING):
        on_bearer = await async_client.get("/oauth/authorize", params=params, headers=bob_headers)
        on_form = await async_client.post(
            "/oauth/authorize/sign-in",
            data={**params, "email": "bob_oauth@example.com", "password": oauth_flow.PASSWORD},
        )

    for attack in (on_bearer, on_form):
        assert attack.status_code == HTTPStatus.BAD_REQUEST
        assert "invalid_target" in attack.text
        assert "location" not in attack.headers
        assert 'name="ticket"' not in attack.text
        assert "alice-oauth" not in attack.text
        assert "bob-oauth" not in attack.text
    assert await _authorization_rows(db_session) == (0, 0)

    refusals = [record for record in caplog.records if record.message == "oauth_resource_refused"]
    assert [getattr(record, "user_id", None) for record in refusals] == [bob_id, bob_id]
    for record in caplog.records:
        assert "alice-oauth" not in record.getMessage()
        assert "alice-oauth" not in str(vars(record))


@pytest.mark.asyncio
async def test_idor_agent_token_status_never_pairs_one_subject_with_anothers_agent(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Alice's ``sub`` named with an agent only Bob approved is never active (#3585).

    The status lookup's body carries a ``client_id`` beside the subject, and the
    grant is resolved by the pair, so naming Bob's agent with Alice's subject
    finds no grant of Alice's: the answer is the uniform ``{"active": false}``,
    Bob's own token still answers ``true`` (the control), and the lookup writes
    nothing -- no grant is created or stamped.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    bearer = oauth_flow.install_handoff_bearer(monkeypatch, tmp_path)
    claims: dict[str, dict[str, object]] = {}
    for name in ("alice_status", "bob_status"):
        code, client_id, _resource, _user_id = await oauth_flow.approved_code(
            async_client, db_session, name
        )
        minted = await oauth_flow.exchange(
            async_client, oauth_flow.code_exchange_form(code, client_id)
        )
        claims[name] = oauth_flow.token_status_claims(minted.json()["access_token"])
    grants_before = (
        (await db_session.execute(select(AgentGrant).order_by(col(AgentGrant.id)))).scalars().all()
    )
    stamped_before = [(grant.id, grant.last_used_at) for grant in grants_before]

    crossed = {**claims["alice_status"], "client_id": claims["bob_status"]["client_id"]}
    attack = await async_client.post(
        oauth_flow.AGENT_TOKEN_STATUS_PATH, json=crossed, headers=bearer
    )
    control = await async_client.post(
        oauth_flow.AGENT_TOKEN_STATUS_PATH, json=claims["bob_status"], headers=bearer
    )

    assert attack.status_code == HTTPStatus.OK
    assert attack.json() == {"active": False}
    assert control.json() == {"active": True}
    grants_after = (
        (
            await db_session.execute(
                select(AgentGrant)
                .order_by(col(AgentGrant.id))
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    assert [(grant.id, grant.last_used_at) for grant in grants_after] == stamped_before


@pytest.mark.asyncio
async def test_idor_oauth_authorize_serves_each_account_only_its_own_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The control: Bob naming his own vault gets his consent page and, on Approve, his code.

    Without it the refusal above could pass because the endpoint refuses
    everybody. The code row that results names Bob and Bob's vault, never Alice's.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_oauth_ok")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_oauth_ok")
    await oauth_flow.connect_vault(db_session, alice_id, "alice-oauth-ok")
    bob_resource = await oauth_flow.connect_vault(db_session, bob_id, "bob-oauth-ok")
    client_id = await oauth_flow.register_agent(async_client)

    page = await async_client.get(
        "/oauth/authorize",
        params=oauth_flow.authorize_params(client_id, bob_resource),
        headers=bob_headers,
    )
    assert page.status_code == HTTPStatus.OK
    approved = await oauth_flow.decide(async_client, oauth_flow.ticket_from(page), "approve")
    assert approved.status_code == HTTPStatus.SEE_OTHER

    row = (await db_session.execute(select(OAuthAuthorizationCode))).scalars().one()
    assert (row.user_id, row.resource) == (bob_id, bob_resource)


async def _agent_tokens(db_session: AsyncSession) -> list[OAuthRefreshToken]:
    """Every refresh token stored, read fresh from storage."""
    result = await db_session.execute(
        select(OAuthRefreshToken).execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_idor_oauth_token_refuses_a_code_presented_by_another_agent(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's agent cannot spend the code Alice's agent was sent (#3533).

    ``POST /oauth/token`` carries ``client_id`` in its form body. The code is
    bound to the client it was issued to, so another client presenting it --
    even with the right PKCE verifier -- is ``invalid_grant``: no refresh token
    is written, the code stays unspent for its rightful agent, and Alice's
    grant is not stamped as used.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    code, alice_client, _resource, alice_id = await oauth_flow.approved_code(
        async_client, db_session, "alice_tokens"
    )
    bob_client = await oauth_flow.register_agent(async_client, name="Bob's agent")

    attack = await oauth_flow.exchange(
        async_client, oauth_flow.code_exchange_form(code, bob_client)
    )

    assert attack.status_code == HTTPStatus.BAD_REQUEST
    assert attack.json() == {"error": "invalid_grant"}
    assert await _agent_tokens(db_session) == []
    stored = (
        (
            await db_session.execute(
                select(OAuthAuthorizationCode).execution_options(populate_existing=True)
            )
        )
        .scalars()
        .one()
    )
    assert stored.consumed_at is None
    grant = (
        (
            await db_session.execute(
                select(AgentGrant)
                .where(AgentGrant.user_id == alice_id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .one()
    )
    assert grant.last_used_at is None

    own = await oauth_flow.exchange(async_client, oauth_flow.code_exchange_form(code, alice_client))
    assert own.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_idor_oauth_refresh_and_revoke_refuse_another_agents_token(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A refresh token presented under another agent's ``client_id`` changes nothing.

    Refreshing is ``invalid_grant`` and rotates nothing; revoking is the RFC
    7009 200 that says nothing, and revokes nothing. The control: Alice's own
    agent refreshes, and the audience it gets is Alice's vault.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    code, alice_client, alice_resource, _alice_id = await oauth_flow.approved_code(
        async_client, db_session, "alice_refresh", scope="vault:read vault:desk offline_access"
    )
    issued = await oauth_flow.exchange(
        async_client, oauth_flow.code_exchange_form(code, alice_client)
    )
    refresh_token = issued.json()["refresh_token"]
    bob_client = await oauth_flow.register_agent(async_client, name="Bob's agent")

    refresh = await oauth_flow.exchange(
        async_client,
        {"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": bob_client},
    )
    revoke = await async_client.post(
        "/oauth/revoke", data={"token": refresh_token, "client_id": bob_client}
    )

    assert refresh.status_code == HTTPStatus.BAD_REQUEST
    assert refresh.json() == {"error": "invalid_grant"}
    assert revoke.status_code == HTTPStatus.OK
    (row,) = await _agent_tokens(db_session)
    assert (row.rotated_at, row.revoked_at) == (None, None)

    own = await oauth_flow.exchange(
        async_client,
        {"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": alice_client},
    )
    assert own.status_code == HTTPStatus.OK
    claims = jwt.decode(own.json()["access_token"], options={"verify_signature": False})
    assert claims["aud"] == alice_resource


@pytest.mark.asyncio
async def test_idor_revoking_another_accounts_agent_is_refused_and_changes_nothing(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob cannot stop the agent Alice approved (#3534).

    ``DELETE /vault/agents/{agent_id}`` names a grant by id in its path, and the
    account comes from the bearer alone. Bob naming Alice's grant is the same
    404 -- status and body, byte for byte -- as naming one nobody holds, so the
    route is no oracle for which ids exist; the probe is audited with
    ``resource_access_denied``; and Alice's grant, its refresh token and her
    agent's next refresh are all exactly as they were. Bob's list never shows
    her agent either. The control: Alice's agent still refreshes afterwards.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    code, alice_client, _resource, alice_id = await oauth_flow.approved_code(
        async_client, db_session, "alice_agents", scope="vault:read vault:desk offline_access"
    )
    issued = await oauth_flow.exchange(
        async_client, oauth_flow.code_exchange_form(code, alice_client)
    )
    refresh_token = issued.json()["refresh_token"]
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_agents")
    await oauth_flow.connect_vault(db_session, bob_id, "bob-agents")
    grant = (
        (await db_session.execute(select(AgentGrant).where(AgentGrant.user_id == alice_id)))
        .scalars()
        .one()
    )
    assert grant.id is not None
    alice_grant_id = grant.id
    before = (grant.revoked_at, grant.last_used_at, grant.created_at, list(grant.grants))
    absent_id = alice_grant_id + 10_000

    with caplog.at_level(logging.WARNING):
        attack = await async_client.delete(f"/vault/agents/{alice_grant_id}", headers=bob_headers)
    missing = await async_client.delete(f"/vault/agents/{absent_id}", headers=bob_headers)

    assert attack.status_code == HTTPStatus.NOT_FOUND
    assert (attack.status_code, attack.content) == (missing.status_code, missing.content)
    denials = [r for r in caplog.records if r.message == "resource_access_denied"]
    assert [(getattr(r, "resource", None), getattr(r, "user_id", None)) for r in denials] == [
        ("agent_grant", bob_id)
    ]
    stored = (
        (
            await db_session.execute(
                select(AgentGrant)
                .where(AgentGrant.id == alice_grant_id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .one()
    )
    assert (stored.revoked_at, stored.last_used_at, stored.created_at, stored.grants) == before
    (token,) = await _agent_tokens(db_session)
    assert token.revoked_at is None
    assert (await async_client.get("/vault/agents", headers=bob_headers)).json() == []

    refresh = await oauth_flow.exchange(
        async_client,
        {"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": alice_client},
    )
    assert refresh.status_code == HTTPStatus.OK


#: The vendored Creek bundle, for the published handshake a scripted vault serves.
_CREEK_BUNDLE = Path(__file__).parent.parent / "fixtures" / "creek_v1"
#: Creek 0.24 authenticated discovery, for a scripted vault advertising ``agent_mcp``.
_DISCOVERY_FIXTURE = Path(__file__).parent.parent / "fixtures" / "creek_discovery_0_24"


async def _grant_count(db_session: AsyncSession) -> int:
    """How many agent grants exist, read from storage."""
    return int(
        (await db_session.execute(select(func.count()).select_from(AgentGrant))).scalar_one()
    )


@pytest.mark.asyncio
async def test_idor_agent_activity_reads_only_the_callers_own_vault_and_agents(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's activity is Bob's vault's, and never names Alice's agent (#3535).

    ``GET /vault/agents/activity`` takes no account or agent id: the vault it
    dials is resolved from the bearer alone, and a row's stamp is matched only
    against the caller's own grants. So even a vault answering with a row
    stamped by Alice's agent's client id -- the Creek-Vault#1976 shape -- shows
    Bob "something else", not her agent's name, and the only vault dialled for
    Bob's request is the one Bob connected. Nothing is written by the read.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_activity")
    alice_resource = await oauth_flow.connect_vault(db_session, alice_id, "alice-activity")
    alice_client = await oauth_flow.register_agent(async_client, name="Alice's agent")
    await oauth_flow.approve(async_client, alice_headers, alice_client, alice_resource)
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_activity")
    await oauth_flow.connect_vault(db_session, bob_id, "bob-activity")
    dialled: list[str] = []
    capabilities = json.loads(
        (_CREEK_BUNDLE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    row = {"consumer": alice_client, "tool": "creek.draft", "at": "2026-10-24T18:02:11Z"}
    answer = {
        "status": "ok",
        "tier_ceiling": "open",
        "skipped": 0,
        "rows": [row | {"outcome": "admitted"}],
    }

    def _vault(request: httpx.Request) -> httpx.Response:
        dialled.append(request.url.host)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=capabilities)
        return httpx.Response(HTTPStatus.OK, json=answer)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    grants_before = await _grant_count(db_session)

    response = await async_client.get("/vault/agents/activity", headers=bob_headers)

    assert response.status_code == HTTPStatus.OK
    (shown,) = response.json()["rows"]
    assert shown["agent"] == ACTIVITY_SOMETHING_ELSE
    assert "Alice" not in response.text
    assert alice_client not in response.text
    assert set(dialled) == {"v-bob-activity.vaults.example"}
    assert await _grant_count(db_session) == grants_before


@pytest.mark.asyncio
async def test_idor_a_vault_advertising_another_accounts_allocation_cannot_adopt_it(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's vault naming Alice's per-allocation resource buys Bob nothing (#3584).

    ``GET /oauth/authorize`` carries the vault in its RFC 8707 ``resource``, and
    an adopted per-allocation resource (Creek-Vault#2002) is the one value no
    two accounts may share. So even when Bob's own, authenticated discovery
    reports Alice's ``/a/<slug>/mcp`` -- on Settings and on the authorize
    request that re-runs discovery -- Bob is shown no address, keeps no
    resource, and is refused ``invalid_target`` with no code or grant written,
    while Alice's adoption is untouched. The vault dialled is only ever Bob's.
    """
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, oauth_flow.ISSUER)
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_allocation")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_allocation")
    alice_resource = oauth_flow.allocation_url_for("shared-edge")
    await oauth_flow.connect_managed_vault(
        db_session, alice_id, "shared-edge", allocation=alice_resource
    )
    edge = oauth_flow.vault_url_for("shared-edge")
    bob_key = "bob-vault-key-0123456789"  # pragma: allowlist secret
    await store_vault_config(db_session, bob_id, vault_url=edge, api_key=bob_key, provisioned=True)
    db_session.add(
        VaultActivation(
            user_id=bob_id,
            activation_id="activation-bob-allocation",
            consumer_identity="consumer-bob-allocation",
            state=VaultActivationState.READY.value,
        )
    )
    await db_session.commit()
    payload = json.loads((_DISCOVERY_FIXTURE / "agent-mcp-ready.json").read_bytes())
    payload["agent_mcp"] = {"resource": alice_resource, "authorization_server": oauth_flow.ISSUER}
    credentials: list[str | None] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        credentials.append(request.headers.get("authorization"))
        return httpx.Response(HTTPStatus.OK, json=payload)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    reset_agent_discovery_cache()
    client_id = await oauth_flow.register_agent(async_client)

    settings = await async_client.get("/vault/connection", headers=bob_headers)
    reset_agent_discovery_cache()
    attack = await async_client.get(
        "/oauth/authorize",
        params=oauth_flow.authorize_params(client_id, alice_resource),
        headers=bob_headers,
    )
    reset_agent_discovery_cache()

    assert settings.json()["mcp_address"] is None
    assert attack.status_code == HTTPStatus.BAD_REQUEST
    assert "invalid_target" in attack.text
    assert 'name="ticket"' not in attack.text
    assert await _authorization_rows(db_session) == (0, 0)
    stored = await db_session.execute(
        select(UserVaultConfig.user_id, UserVaultConfig.agent_mcp_resource)
        .order_by(col(UserVaultConfig.user_id))
        .execution_options(populate_existing=True)
    )
    assert list(stored.tuples()) == [(alice_id, alice_resource), (bob_id, None)]
    assert credentials == [f"Bearer {bob_key}", f"Bearer {bob_key}"]


# Synthetic content held only in Alice's vault (#3579). Nothing in adepthood's
# database ever holds it, so it can only reach a response through her vault.
_ALICE_VAULT_CANARY = b"synthetic canary held only in alice's vault 91ad\n"
_EXPORT_CAPABILITIES = (
    Path(__file__).parent.parent
    / "fixtures"
    / "creek_export_v027"
    / "examples"
    / "capabilities"
    / "success.json"
)


async def _ready_managed_vault(
    db_session: AsyncSession, user_id: int, name: str, api_key: str
) -> None:
    """Store a ready managed vault for ``user_id`` under its own credential."""
    await store_vault_config(
        db_session,
        user_id,
        vault_url=oauth_flow.vault_url_for(name),
        api_key=api_key,
        provisioned=True,
    )
    db_session.add(
        VaultActivation(
            user_id=user_id,
            activation_id=f"activation-{name}",
            consumer_identity=f"consumer-{name}",
            state=VaultActivationState.READY.value,
        )
    )
    await db_session.commit()


@pytest.mark.asyncio
async def test_idor_vault_export_reads_only_the_callers_own_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's vault export dials Bob's vault with Bob's key, and nothing of Alice's (#3579).

    ``GET /users/me/export/vault`` takes no account, vault or document id: the
    vault it dials is resolved from the bearer alone. So a ``user_id`` or
    ``vault_url`` smuggled into the query buys nothing -- Bob's request reaches
    only Bob's vault host, carries only Bob's credential, and Alice's canary,
    held only in her vault, is nowhere in what he gets back. Nothing is written.
    """
    alice_key = "alice-vault-key-0123456789"  # pragma: allowlist secret
    bob_key = "bob-vault-key-9876543210"  # pragma: allowlist secret
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_vault_export")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_vault_export")
    await _ready_managed_vault(db_session, alice_id, "alice-export", alice_key)
    await _ready_managed_vault(db_session, bob_id, "bob-export", bob_key)
    capabilities = json.loads(_EXPORT_CAPABILITIES.read_bytes())
    canary = {
        "document_id": "adepthood-upload-alice.txt",
        "size_bytes": len(_ALICE_VAULT_CANARY),
        "sha256": hashlib.sha256(_ALICE_VAULT_CANARY).hexdigest(),
        "content_base64": base64.b64encode(_ALICE_VAULT_CANARY).decode("ascii"),
        "content_included": True,
    }
    holdings = {"v-alice-export.vaults.example": [canary], "v-bob-export.vaults.example": []}
    dialled: list[tuple[str, str | None]] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        dialled.append((request.url.host, request.headers.get("authorization")))
        if request.url.path.endswith("/capabilities"):
            return httpx.Response(HTTPStatus.OK, json=capabilities)
        page = {
            "status": "ok",
            "documents": holdings[request.url.host],
            "fragments": [],
            "skipped": 0,
            "next_cursor": None,
        }
        return httpx.Response(HTTPStatus.OK, json=page)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    configs_before = (
        await db_session.execute(select(func.count()).select_from(UserVaultConfig))
    ).scalar_one()

    response = await async_client.get(
        "/users/me/export/vault",
        params={"user_id": alice_id, "vault_url": oauth_flow.vault_url_for("alice-export")},
        headers=bob_headers,
    )

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["items"] == []
    assert body["complete"] is True
    assert "91ad" not in response.text
    assert set(dialled) == {("v-bob-export.vaults.example", f"Bearer {bob_key}")}
    assert all(alice_key not in (credential or "") for _host, credential in dialled)
    configs_after = (
        await db_session.execute(select(func.count()).select_from(UserVaultConfig))
    ).scalar_one()
    assert configs_after == configs_before


@pytest.mark.asyncio
async def test_idor_a_bulk_import_batch_id_reaches_only_the_callers_own_run(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Alice's batch id names no run of Bob's, and pressing it touches nothing of hers (#3773).

    ``batch_id`` is the client's own random ``upload_run`` id, never a row id:
    every read and write is scoped by the bearer's account *and* the id. So Bob
    reading Alice's batch is told no run exists, and Bob pressing it records a
    run of his own -- Alice's row is neither joined, nor rewritten, nor
    duplicated under her account.
    """
    batch_id = "c3" * 16
    alice_headers, alice_id = await _signup(async_client, "alice_bulk_import")
    bob_headers, bob_id = await _signup(async_client, "bob_bulk_import")
    pressed = await async_client.post(
        "/corpus/import/complete",
        json={"batch_id": batch_id, "landed": 2},
        headers=alice_headers,
    )
    assert pressed.status_code == HTTPStatus.ACCEPTED
    await vault_bulk_import_run.wait_for_bulk_import_tasks()

    read = await async_client.get(f"/corpus/import/complete/{batch_id}", headers=bob_headers)
    bob_press = await async_client.post(
        "/corpus/import/complete",
        json={"batch_id": batch_id, "landed": 7},
        headers=bob_headers,
    )
    await vault_bulk_import_run.wait_for_bulk_import_tasks()

    assert read.status_code == HTTPStatus.OK
    assert read.json() == {"run": None}
    assert bob_press.status_code == HTTPStatus.ACCEPTED
    assert bob_press.json()["run"]["landed"] == 7
    assert "user_id" not in bob_press.text
    rows = (
        (await db_session.execute(select(VaultBulkImportRun).order_by(col(VaultBulkImportRun.id))))
        .scalars()
        .all()
    )
    assert [(row.user_id, row.batch_id, row.landed) for row in rows] == [
        (alice_id, batch_id, 2),
        (bob_id, batch_id, 7),
    ]


@pytest.mark.asyncio
async def test_idor_an_import_notice_reaches_only_its_own_account(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Bob never sees Alice's import notice, and his dismissal never sets hers aside (#3878).

    A notice is read and dismissed by the bearer's account alone, and nothing
    names it by id. So Bob's list is empty, Bob setting aside everything up to
    now touches only his own, and Alice's notice is still waiting afterwards.
    """
    batch_id = "d4" * 16
    alice_headers, alice_id = await _signup(async_client, "alice_import_notice")
    bob_headers, _ = await _signup(async_client, "bob_import_notice")
    pressed = await async_client.post(
        "/corpus/import/complete",
        json={"batch_id": batch_id, "landed": 2},
        headers=alice_headers,
    )
    assert pressed.status_code == HTTPStatus.ACCEPTED
    await vault_bulk_import_run.wait_for_bulk_import_tasks()

    bob_list = await async_client.get("/corpus/import/notices", headers=bob_headers)
    bob_dismiss = await async_client.post(
        "/corpus/import/notices/dismiss",
        json={"through": datetime.now(UTC).isoformat()},
        headers=bob_headers,
    )
    alice_list = await async_client.get("/corpus/import/notices", headers=alice_headers)

    assert bob_list.status_code == HTTPStatus.OK
    assert bob_list.json() == {"notices": []}
    assert bob_dismiss.status_code == HTTPStatus.NO_CONTENT
    assert [n["batch_id"] for n in alice_list.json()["notices"]] == [batch_id]
    row = (
        await db_session.execute(
            select(VaultBulkImportRun)
            .where(col(VaultBulkImportRun.user_id) == alice_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert row.notice_at is not None
    assert row.notice_dismissed_at is None


_PIPELINE_STATUS_SLICE = Path(__file__).parent.parent / "fixtures" / "creek_pipeline_status_v034"
#: Alice's classification's praxis count, which Bob's dashboard must never carry.
_ALICE_PRAXIS_MARKED = 7
_ALICE_RECEIPT_NAME = "alice-only-divorce-notes-7c3e.md"


@pytest.mark.asyncio
async def test_idor_vault_pipeline_shows_only_the_callers_receipts_runs_and_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's dashboard is his receipts, runs and vault, and nothing of Alice's (#3775).

    ``GET /vault/pipeline`` takes no account or vault id. Its one id-shaped
    parameter, ``before``, is a cursor compared only against rows already
    filtered to the caller, so Bob naming a cursor past Alice's receipt -- with
    her ``user_id`` smuggled in beside it -- still reads only his own (none).
    Her receipt is in none of his whole-account counts (#3795). Her stage runs
    are not his, the only vault dialled is his, under his key,
    and the read writes no row.
    """
    alice_key = "alice-pipeline-key-0123456789"  # pragma: allowlist secret
    bob_key = "bob-pipeline-key-9876543210"  # pragma: allowlist secret
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_pipeline")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_pipeline")
    await _ready_managed_vault(db_session, alice_id, "alice-pipeline", alice_key)
    await _ready_managed_vault(db_session, bob_id, "bob-pipeline", bob_key)
    alice_receipt = UploadReceipt(
        user_id=alice_id,
        filename=_ALICE_RECEIPT_NAME,
        external_id="adepthood-upload-" + "a" * 32,
        vault_ref="frag-alice",
        destination="vault",
        vault_status="accepted",
    )
    db_session.add(alice_receipt)
    db_session.add(
        VaultPipelineRun(
            user_id=alice_id,
            stage="eddies",
            outcome="completed",
            trigger="document_import",
            fragments_seen=1,
            fragments_touched=1,
            fragments_lost=0,
        )
    )
    # Her praxis count (#3814) is a count of her writing: none of it reaches Bob.
    db_session.add(
        VaultPipelineRun(
            user_id=alice_id,
            stage="classify",
            outcome="completed",
            trigger="bulk_import",
            fragments_seen=_ALICE_PRAXIS_MARKED,
            fragments_touched=_ALICE_PRAXIS_MARKED,
            fragments_lost=0,
            praxis_marked=_ALICE_PRAXIS_MARKED,
        )
    )
    await db_session.commit()
    await db_session.refresh(alice_receipt)
    assert alice_receipt.id is not None
    capabilities = json.loads(
        (_PIPELINE_STATUS_SLICE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    empty = json.loads((_PIPELINE_STATUS_SLICE / "pipeline-status" / "empty.json").read_bytes())
    dialled: list[tuple[str, str | None]] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        dialled.append((request.url.host, request.headers.get("authorization")))
        if request.url.path.endswith("/capabilities"):
            return httpx.Response(HTTPStatus.OK, json=capabilities)
        return httpx.Response(HTTPStatus.OK, json=empty)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)

    async def _counts() -> tuple[int, int]:
        receipts = (
            await db_session.execute(select(func.count()).select_from(UploadReceipt))
        ).scalar_one()
        runs = (
            await db_session.execute(select(func.count()).select_from(VaultPipelineRun))
        ).scalar_one()
        return int(receipts), int(runs)

    before_counts = await _counts()

    response = await async_client.get(
        "/vault/pipeline",
        params={"user_id": alice_id, "before": alice_receipt.id + 1},
        headers=bob_headers,
    )

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["recent_uploads"] == []
    assert body["stage_runs"] == []
    assert "praxis_marked" not in response.text
    assert body["vault_status"] == "ok"
    # Alice's accepted receipt is in no count of Bob's (#3795): every outcome is zero.
    assert set(body["totals"]["sent"]) == set(RECEIPT_VAULT_STATUSES)
    assert set(body["totals"]["sent"].values()) == {0}
    assert _ALICE_RECEIPT_NAME not in response.text
    assert set(dialled) == {("v-bob-pipeline.vaults.example", f"Bearer {bob_key}")}
    assert await _counts() == before_counts


_PRAXIS_SLICE = Path(__file__).parent.parent / "fixtures" / "creek_praxis_v049"


@pytest.mark.asyncio
async def test_idor_vault_praxis_reads_only_the_callers_vault_and_links_only_their_entries(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's Praxis pages are his vault's, and never link to Alice's journal (#3908).

    ``GET /vault/praxis`` takes no account or vault id; the ``entry_id`` that
    narrows it (#4210) is Bob's own or a 404 before any vault is dialled. The one id
    ``GET /vault/praxis/{praxis_id}`` carries names a page *in the caller's own
    vault*. So Alice's page id, asked for by Bob, reaches only Bob's vault --
    which refuses it as any unknown id -- and is ``404 praxis_not_available``.
    Even a vault that attributes one of Alice's journal-entry ids to a source
    on Bob's page gets no link out of it: the id is checked against Bob's own
    rows, the denial is audited, and the source is shown by its title alone.
    Only Bob's vault is dialled, under Bob's key, and no row is written.
    """
    alice_key = "alice-praxis-key-0123456789"  # pragma: allowlist secret
    bob_key = "bob-praxis-key-9876543210"  # pragma: allowlist secret
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_praxis")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_praxis")
    await _ready_managed_vault(db_session, alice_id, "alice-praxis", alice_key)
    await _ready_managed_vault(db_session, bob_id, "bob-praxis", bob_key)
    alice_entry = JournalEntry(sender="user", user_id=alice_id, message="alice's morning sit")
    db_session.add(alice_entry)
    await db_session.commit()
    await db_session.refresh(alice_entry)
    assert alice_entry.id is not None
    capabilities = json.loads(
        (_PRAXIS_SLICE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    listing = json.loads((_PRAXIS_SLICE / "examples" / "praxis" / "success.json").read_bytes())
    first, second = listing["pages"]
    stolen = first["sources"][0] | {"external_id": str(alice_entry.id)}
    listing["pages"] = [first | {"sources": [stolen]}, second]
    refusal = json.loads((_PRAXIS_SLICE / "examples" / "praxis" / "refusal.json").read_bytes())
    dialled: list[tuple[str, str | None]] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        dialled.append((request.url.host, request.headers.get("authorization")))
        if request.url.path.endswith("/capabilities"):
            return httpx.Response(HTTPStatus.OK, json=capabilities)
        if request.url.path == "/v1/praxis":
            return httpx.Response(HTTPStatus.OK, json=listing)
        return httpx.Response(HTTPStatus.FORBIDDEN, json=refusal)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    entries_before = (
        await db_session.execute(select(func.count()).select_from(JournalEntry))
    ).scalar_one()

    with patch("services.vault_praxis_pages.log_ownership_denied") as denied:
        listed = await async_client.get(
            "/vault/praxis", params={"user_id": alice_id}, headers=bob_headers
        )
    opened = await async_client.get(
        "/vault/praxis/praxis-alice", params={"user_id": alice_id}, headers=bob_headers
    )
    dialled_for_his_own = len(dialled)
    beside_hers = await async_client.get(
        "/vault/praxis", params={"entry_id": alice_entry.id}, headers=bob_headers
    )

    assert listed.status_code == HTTPStatus.OK
    assert listed.json()["pages"][0]["sources"] == [
        {"title": stolen["title"], "journal_entry_id": None}
    ]
    denied.assert_called_once_with("journal_entry", alice_entry.id, bob_id)
    assert opened.status_code == HTTPStatus.NOT_FOUND
    assert opened.json()["detail"] == "praxis_not_available"
    assert beside_hers.status_code == HTTPStatus.NOT_FOUND
    assert beside_hers.json()["detail"] == "journal_entry_not_found"
    assert len(dialled) == dialled_for_his_own
    assert set(dialled) == {("v-bob-praxis.vaults.example", f"Bearer {bob_key}")}
    entries_after = (
        await db_session.execute(select(func.count()).select_from(JournalEntry))
    ).scalar_one()
    assert entries_after == entries_before


_ACCESS_LOG_SLICE = Path(__file__).parent.parent / "fixtures" / "creek_access_log_v054"


@pytest.mark.asyncio
async def test_idor_vault_access_log_reads_and_copies_only_the_callers_own_log(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bob's "Who has read your Corpus" is his vault's log, copied into his rows only (#3886).

    ``GET /vault/access-log`` takes no account or vault id; ``before`` and
    ``since`` are positions in the caller's own log. So Bob naming Alice's id,
    or a ``since`` that is a position in Alice's copy, reaches only Bob's vault
    under Bob's key, copies its rows into Bob's account, and answers Bob's rows
    and Bob's chain. Alice's copied rows are neither returned nor changed.
    """
    alice_key = "alice-access-key-0123456789"  # pragma: allowlist secret
    bob_key = "bob-access-key-9876543210"  # pragma: allowlist secret
    _alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_access")
    bob_headers, bob_id = await oauth_flow.signup(async_client, "bob_access")
    await _ready_managed_vault(db_session, alice_id, "alice-access", alice_key)
    await _ready_managed_vault(db_session, bob_id, "bob-access", bob_key)
    alice_destination = await vault_destination_fingerprint(db_session, alice_id)
    assert alice_destination is not None
    db_session.add(
        VaultAccessRow(
            user_id=alice_id,
            destination=alice_destination,
            seq=1,
            at=datetime(2026, 11, 30, 9, tzinfo=UTC),
            consumer="adepthood",
            tool="creek.wheel",
            outcome="admitted",
            returns_content=True,
            on_behalf_of="background",
            prev="0" * 64,
            hash="a" * 64,
        )
    )
    await db_session.commit()
    capabilities = json.loads(
        (_ACCESS_LOG_SLICE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    bobs_log = json.loads(
        (_ACCESS_LOG_SLICE / "examples" / "access-log" / "success.json").read_bytes()
    )
    dialled: list[tuple[str, str | None]] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        dialled.append((request.url.host, request.headers.get("authorization")))
        if request.url.path.endswith("/capabilities"):
            return httpx.Response(HTTPStatus.OK, json=capabilities)
        return httpx.Response(HTTPStatus.OK, json=bobs_log)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)

    response = await async_client.get(
        "/vault/access-log", params={"user_id": alice_id, "since": 1}, headers=bob_headers
    )

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert [row["seq"] for row in body["rows"]] == [4, 1]
    assert body["vault"] != alice_destination
    assert body["check"]["link"]["tool"] == "creek.reflect"
    assert set(dialled) == {("v-bob-access.vaults.example", f"Bearer {bob_key}")}
    owners = await db_session.execute(
        select(VaultAccessRow.user_id, func.count()).group_by(col(VaultAccessRow.user_id))
    )
    assert {(owner, count) for owner, count in owners.all()} == {(alice_id, 1), (bob_id, 4)}
    alice_row = (
        await db_session.execute(
            select(VaultAccessRow)
            .where(col(VaultAccessRow.user_id) == alice_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert alice_row.tool == "creek.wheel"


@pytest.mark.asyncio
async def test_idor_operator_grant_steps_reach_only_the_callers_own_grant(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob cannot approve, decline or stop Alice's operator grant, nor read it (#3887).

    Approve and decline take no id: each acts on the caller's own standing
    grant, so Bob, with none of his own, gets 404 whatever he names in the
    query. Stop names its grant, and Alice's id is the same 404 a missing one
    is, audited. Alice's grant is untouched: no event is written, Bob's list
    does not carry it, and hers is still open.
    """
    alice_headers, alice_id = await oauth_flow.signup(async_client, "alice_grant")
    bob_headers, _bob_id = await oauth_flow.signup(async_client, "bob_grant")
    await store_vault_config(
        db_session,
        alice_id,
        vault_url="https://alice-grant.vaults.example",
        api_key="alice-grant-key-0123456789",  # pragma: allowlist secret
    )
    await db_session.commit()
    given = await async_client.post(
        "/vault/operator-grants", json={"hours": 2}, headers=alice_headers
    )
    grant_id = given.json()["grant_id"]
    events_before = (
        await db_session.execute(select(func.count()).select_from(VaultOperatorGrantEvent))
    ).scalar_one()

    responses = [
        await async_client.post(
            f"/vault/operator-grants/standing/{step}",
            params={"grant_id": grant_id, "user_id": alice_id},
            headers=bob_headers,
        )
        for step in ("approve", "decline")
    ]
    with patch("dependencies.ownership.log_ownership_denied") as denied:
        responses.append(
            await async_client.post(f"/vault/operator-grants/{grant_id}/stop", headers=bob_headers)
        )
    listed = await async_client.get(
        "/vault/operator-grants", params={"user_id": alice_id}, headers=bob_headers
    )

    assert [r.status_code for r in responses] == [HTTPStatus.NOT_FOUND] * 3
    denied.assert_called_once()
    assert listed.json() == []
    events_after = (
        await db_session.execute(select(func.count()).select_from(VaultOperatorGrantEvent))
    ).scalar_one()
    assert events_after == events_before
    alice_list = await async_client.get("/vault/operator-grants", headers=alice_headers)
    assert alice_list.json()[0]["state"] == "open"


# ── Return relaunch: the endpoint takes no ids, so it may only ever move the caller (#3952) ──


_RETURN_RELAUNCH_URL = "/metta-return/arc/relaunch"
_RELAUNCH_STAGE = 6


async def _finished_return(db_session: AsyncSession, user_id: int) -> MettaReturnArc:
    """Put ``user_id`` at stage 6 with a Return arc whose five weeks have closed."""
    progress = StageProgress(
        user_id=user_id,
        current_stage=_RELAUNCH_STAGE,
        completed_stages=list(range(1, _RELAUNCH_STAGE)),
        highest_stage_reached=_RELAUNCH_STAGE,
    )
    arc = MettaReturnArc(user_id=user_id, started_at=datetime.now(UTC) - timedelta(days=40))
    db_session.add_all([progress, arc])
    await db_session.commit()
    await db_session.refresh(arc)
    return arc


@pytest.mark.asyncio
async def test_idor_return_relaunch_moves_only_the_callers_progress(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob's relaunch leaves Alice's stage, cycle and arc exactly where they were.

    ``POST /metta-return/arc/relaunch`` reads no id from the request; both the
    arc and the progress row it rewrites are resolved from the JWT. The
    regression this pins is a lookup that ever drifts off the caller: Alice,
    with her own finished arc, must see nothing move when Bob accepts his.
    """
    _alice_headers, alice_id = await _signup(async_client, "return_relaunch_alice")
    bob_headers, bob_id = await _signup(async_client, "return_relaunch_bob")
    alice_arc_id = (await _finished_return(db_session, alice_id)).id
    await _finished_return(db_session, bob_id)

    resp = await async_client.post(_RETURN_RELAUNCH_URL, headers=bob_headers)

    assert resp.status_code == HTTPStatus.OK
    assert "user_id" not in resp.json()
    db_session.expire_all()
    rows = {
        row.user_id: row
        for row in (
            await db_session.execute(
                select(StageProgress).where(col(StageProgress.user_id).in_([alice_id, bob_id]))
            )
        ).scalars()
    }
    assert rows[bob_id].current_stage == 1
    assert rows[alice_id].current_stage == _RELAUNCH_STAGE
    assert rows[alice_id].completed_stages == list(range(1, _RELAUNCH_STAGE))
    alice_arc = await db_session.get(MettaReturnArc, alice_arc_id)
    assert alice_arc is not None
    assert alice_arc.left_at is None


_RESTART_URL = "/stages/restart"


@pytest.mark.asyncio
async def test_idor_restart_moves_only_the_callers_progress_and_arc(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bob's Restart leaves Alice's stage, cycle and running Return exactly where they were.

    ``POST /stages/restart`` reads no id from the request; the arc it sets down
    and the progress row it rewrites are both resolved from the JWT. Alice, mid
    Return and mid program, must see nothing move when Bob restarts his.
    """
    _alice_headers, alice_id = await _signup(async_client, "restart_alice")
    bob_headers, bob_id = await _signup(async_client, "restart_bob")
    alice_arc_id = (await _finished_return(db_session, alice_id)).id
    bob_arc_id = (await _finished_return(db_session, bob_id)).id

    resp = await async_client.post(_RESTART_URL, headers=bob_headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["user_id"] == bob_id
    db_session.expire_all()
    rows = {
        row.user_id: row
        for row in (
            await db_session.execute(
                select(StageProgress).where(col(StageProgress.user_id).in_([alice_id, bob_id]))
            )
        ).scalars()
    }
    assert rows[bob_id].current_stage == 1
    assert rows[alice_id].current_stage == _RELAUNCH_STAGE
    assert rows[alice_id].completed_stages == list(range(1, _RELAUNCH_STAGE))
    alice_arc = await db_session.get(MettaReturnArc, alice_arc_id)
    bob_arc = await db_session.get(MettaReturnArc, bob_arc_id)
    assert alice_arc is not None
    assert bob_arc is not None
    assert alice_arc.left_at is None
    assert bob_arc.left_at is not None


async def _seed_live_habit(db_session: AsyncSession, user_id: int, name: str) -> int:
    """Insert one unlocked habit for ``user_id``; return its id."""
    habit = Habit(
        name=name,
        icon="🕯️",
        start_date=date(2024, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
        revealed=True,
    )
    db_session.add(habit)
    await db_session.commit()
    await db_session.refresh(habit)
    assert habit.id is not None
    return habit.id


async def _rescore_marks_for_user(
    db_session: AsyncSession, user_id: int
) -> list[MettaReturnHabitRescore]:
    """Return every re-score mark owned by a user, read fresh from the DB."""
    db_session.expire_all()
    result = await db_session.execute(
        select(MettaReturnHabitRescore).where(col(MettaReturnHabitRescore.user_id) == user_id)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
@pytest.mark.parametrize("bucket", ["lock", "let_go", "rescore"])
async def test_idor_return_triage_cannot_reach_another_users_habit(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
    bucket: str,
) -> None:
    """Bob's triage naming Alice's habit in any bucket changes nothing and is audited (#3953).

    The habit ids arrive in the body, so every bucket resolves ownership through
    ``resolve_owned_habits``. Alice's habit stays unlocked and unarchived, no
    release or re-score mark is written for either account, and the
    ``resource_access_denied`` audit row names Bob and Alice's habit.
    """
    _alice_headers, alice_id = await _signup(async_client, f"triage_{bucket}_alice")
    bob_headers, bob_id = await _signup(async_client, f"triage_{bucket}_bob")
    alice_habit_id = await _seed_live_habit(db_session, alice_id, "Sit")
    await _seed_return_arc(db_session, bob_id)

    with caplog.at_level(logging.WARNING):
        resp = await async_client.post(
            _RETURN_TRIAGE_URL, json={bucket: [alice_habit_id]}, headers=bob_headers
        )

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["rescore_habit_ids"] == []
    assert resp.json()["released_habits"] == []
    db_session.expire_all()
    alice_habit = await db_session.get(Habit, alice_habit_id)
    assert alice_habit is not None
    assert (alice_habit.revealed, alice_habit.archived_at) == (True, None)
    for owner in (alice_id, bob_id):
        assert await _releases_for_user(db_session, owner) == []
        assert await _rescore_marks_for_user(db_session, owner) == []

    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "resource_id", None) == alice_habit_id
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_return_rescore_settle_cannot_clear_another_users_mark(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Bob settling Alice's habit leaves her re-score mark pending and is audited (#3953)."""
    alice_headers, alice_id = await _signup(async_client, "settle_alice")
    bob_headers, bob_id = await _signup(async_client, "settle_bob")
    alice_habit_id = await _seed_live_habit(db_session, alice_id, "Sit")
    await _seed_return_arc(db_session, alice_id)
    marked = await async_client.post(
        _RETURN_TRIAGE_URL, json={"rescore": [alice_habit_id]}, headers=alice_headers
    )
    assert marked.status_code == HTTPStatus.OK

    with caplog.at_level(logging.WARNING):
        resp = await async_client.post(
            _RETURN_SETTLE_URL, json={"habit_ids": [alice_habit_id]}, headers=bob_headers
        )

    assert resp.status_code == HTTPStatus.OK
    marks = await _rescore_marks_for_user(db_session, alice_id)
    assert [(mark.habit_id, mark.settled_at) for mark in marks] == [(alice_habit_id, None)]
    assert await _rescore_marks_for_user(db_session, bob_id) == []
    denials = _denial_records(caplog)
    assert len(denials) == 1, "expected exactly one resource_access_denied audit log entry"
    assert getattr(denials[0], "user_id", None) == bob_id


@pytest.mark.asyncio
async def test_idor_workshop_sign_in_opens_only_the_linked_account(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bob finishes his own Workshop sign-in and names Alice wherever he can.

    Unlinked, that opens nothing. Linked to himself, it opens himself.
    """
    alice, alice_id = await oauth_flow.signup(async_client, "alice")
    bob, bob_id = await oauth_flow.signup(async_client, "bob")
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv(clerk_sign_in.CLERK_OAUTH_CLIENT_ID_ENV_VAR, CLIENT_ID)
    verifier, back = "bobs-own-secret-for-this-one-attempt-at-signing-in", "https://app.example/"

    with running_stand_in() as workshop:
        monkeypatch.setenv(clerk_sessions.CLERK_ISSUER_URL_ENV_VAR, workshop.issuer)

        def _bobs_sign_in() -> dict[str, str]:
            code = workshop.code_for("user_bobs", challenge=s256(verifier), redirect_uri=back)
            return {"code": code, "code_verifier": verifier, "redirect_uri": back}

        async def _link(headers: dict[str, str], person: str) -> None:
            proof = {"session_token": workshop.session_token(person)}
            made = await async_client.post("/auth/workshop-link", json=proof, headers=headers)
            assert made.status_code == HTTPStatus.NO_CONTENT

        async def _sign_in() -> Response:
            named = {**_bobs_sign_in(), "user_id": alice_id, "email": "alice@example.com"}
            return await async_client.post(
                "/auth/workshop-sign-in", json=named, params={"user_id": alice_id}, headers=alice
            )

        await _link(alice, "user_alices")
        unlinked = await _sign_in()
        await _link(bob, "user_bobs")
        opened = await _sign_in()

    assert unlinked.status_code == HTTPStatus.CONFLICT
    assert "token" not in unlinked.json()
    assert (opened.status_code, opened.json()["user_id"]) == (HTTPStatus.OK, bob_id)


@pytest.mark.asyncio
async def test_idor_sign_out_everywhere_ends_only_the_callers_sessions(
    async_client: AsyncClient,
) -> None:
    """Bob names Alice wherever a request can carry an id, and signs out only himself."""
    alice, alice_id = await oauth_flow.signup(async_client, "alice")
    bob, _ = await oauth_flow.signup(async_client, "bob")

    answer = await async_client.post(
        "/auth/sign-out-everywhere",
        params={"user_id": alice_id},
        json={"user_id": alice_id},
        headers=bob,
    )

    assert answer.status_code == HTTPStatus.NO_CONTENT
    still_in = await async_client.get("/auth/workshop-link", headers=alice)
    signed_out = await async_client.get("/auth/workshop-link", headers=bob)
    assert still_in.status_code == HTTPStatus.OK
    assert signed_out.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_idor_workshop_link_is_scoped_to_the_caller(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One person cannot take, move or remove another's Workshop link (#4057).

    Bob holds a valid Workshop session for the Clerk user Alice linked, and names
    an account id wherever a request can carry one. Her link stands, he gets none,
    and that Workshop session still opens only her account.
    """
    alice, alice_id = await oauth_flow.signup(async_client, "alice")
    bob, bob_id = await oauth_flow.signup(async_client, "bob")
    monkeypatch.setenv("ENV", "development")

    with running_stand_in() as workshop:
        monkeypatch.setenv(clerk_sessions.CLERK_ISSUER_URL_ENV_VAR, workshop.issuer)
        proof = {"session_token": workshop.session_token("user_alices")}
        linked = await async_client.post("/auth/workshop-link", json=proof, headers=alice)
        assert linked.status_code == HTTPStatus.NO_CONTENT

        taken = await async_client.post("/auth/workshop-link", json=proof, headers=bob)
        moved = await async_client.post(
            "/auth/workshop-link", json={**proof, "user_id": bob_id}, headers=bob
        )
        removed = await async_client.delete(
            "/auth/workshop-link", params={"user_id": alice_id}, headers=bob
        )
        opened = await get_current_user(db_session, f"Bearer {proof['session_token']}")

    assert taken.status_code == moved.status_code == HTTPStatus.CONFLICT
    assert taken.json() == {"detail": "workshop_account_in_use"}
    # Bob has no link of his own, so his removal succeeds and touches nothing.
    assert removed.status_code == HTTPStatus.NO_CONTENT
    rows = await db_session.execute(select(AuthIdentity.user_id, AuthIdentity.subject))
    assert [(row[0], row[1]) for row in rows] == [(alice_id, "user_alices")]
    assert opened == alice_id


@pytest.mark.asyncio
async def test_idor_habit_goblin_reaches_only_the_habits_of_the_person_it_names(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A note for Bob, with Alice's habit id, reads and records nothing of hers (#4184).

    Both linked their Workshop accounts and allowed Habit Goblin, so permission is
    not what stops it. The answer is the 404 of an id that does not exist, because
    the caller is another service, and each probe is audited.
    """
    monkeypatch.setenv("ENV", "development")
    ids: dict[str, int] = {}
    with running_stand_in() as workshop, running_account_service(workshop.issuer) as accounts:
        monkeypatch.setenv(clerk_sessions.CLERK_ISSUER_URL_ENV_VAR, workshop.issuer)
        monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, accounts.issuer)
        for name in ("alice", "bob"):
            headers, ids[name] = await oauth_flow.signup(async_client, name)
            proof = {"session_token": workshop.session_token(f"user_{name}")}
            await async_client.post("/auth/workshop-link", json=proof, headers=headers)
            allowed = await async_client.put("/auth/workshop-link/habits", headers=headers)
            assert allowed.status_code == HTTPStatus.NO_CONTENT
        hers = await _seed_live_habit(db_session, ids["alice"], "Sit")
        bobs = {"Authorization": f"Bearer {accounts.note('user_bob')}"}
        yesterday = (datetime.now(UTC) - timedelta(days=1)).date().isoformat()

        listed = await async_client.get(
            "/agents/habits/today", params={"user_id": ids["alice"]}, headers=bobs
        )
        with caplog.at_level(logging.WARNING):
            read = await async_client.get(
                "/agents/habits/days",
                params={"from": yesterday, "to": yesterday, "habit_id": hers},
                headers=bobs,
            )
            recorded = await async_client.post(
                f"/agents/habits/{hers}/completions",
                json={"occurred_at": datetime.now(UTC).isoformat()},
                headers=bobs | {"Idempotency-Key": "probe"},
            )
        missing = await async_client.get(
            "/agents/habits/days",
            params={"from": yesterday, "to": yesterday, "habit_id": hers + 999},
            headers=bobs,
        )

    assert listed.json()["habits"] == []
    assert read.status_code == recorded.status_code == HTTPStatus.NOT_FOUND
    assert read.json() == recorded.json() == missing.json() == {"detail": "habit_not_found"}
    denials = _denial_records(caplog)
    assert [getattr(row, "user_id", None) for row in denials] == [ids["bob"]] * 2
    assert (await db_session.execute(select(GoalCompletion))).first() is None
