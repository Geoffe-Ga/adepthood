"""Tests for the practice sessions API — DB-backed with authentication."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, time, timedelta
from http import HTTPStatus
from typing import cast
from zoneinfo import ZoneInfo

import pytest
from httpx import AsyncClient
from pydantic import ValidationError
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.constants import TOTAL_STAGES
from main import app
from models.practice import Practice
from models.practice_session import PracticeSession
from models.stage_progress import StageProgress
from models.user import User
from models.user_practice import UserPractice
from schemas.practice import WeekCountResponse

_DEFAULT_DURATION = 5.0
_EXPECTED_SESSION_COUNT = 2


def _iso_window(duration_minutes: float = _DEFAULT_DURATION) -> tuple[str, str]:
    """Return (started_at, ended_at) ISO strings spanning ``duration_minutes``.

    BUG-PRACTICE-006: clients must send ISO timestamps; the server derives
    ``duration_minutes``.  This helper encodes the canonical "just now"
    window so individual tests don't have to.
    """
    ended = datetime.now(UTC)
    started = ended - timedelta(minutes=duration_minutes)
    return started.isoformat(), ended.isoformat()


async def _signup(
    client: AsyncClient, username: str = "practitioner"
) -> tuple[dict[str, str], int]:
    """Create a user and return (auth headers, user_id)."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return {"Authorization": f"Bearer {data['token']}"}, data["user_id"]


async def _create_user_practice(
    async_client: AsyncClient,
    db_session: AsyncSession,
    headers: dict[str, str],
    *,
    stage_number: int = 1,
) -> int:
    """Seed a practice and select it, returning the user_practice id."""
    practice = Practice(
        stage_number=stage_number,
        name="Meditation",
        description="Sit quietly",
        instructions="Close your eyes and breathe",
        default_duration_minutes=10,
        approved=True,
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)

    resp = await async_client.post(
        "/user-practices/",
        json={"practice_id": practice.id, "stage_number": stage_number},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.CREATED
    result: int = resp.json()["id"]
    return result


def _session_payload(
    user_practice_id: int,
    *,
    duration_minutes: float = _DEFAULT_DURATION,
    **overrides: object,
) -> dict[str, object]:
    """Return a valid practice session creation payload.

    Builds a fresh ``started_at`` / ``ended_at`` pair so each test exercises
    the server-derived duration path (BUG-PRACTICE-006).  ``duration_minutes``
    is a test-only knob used to size the window — it is *not* sent to the
    API.
    """
    started_at, ended_at = _iso_window(duration_minutes)
    payload: dict[str, object] = {
        "user_practice_id": user_practice_id,
        "started_at": started_at,
        "ended_at": ended_at,
    }
    payload.update(overrides)
    return payload


# -- Unauthenticated access -------------------------------------------------


@pytest.mark.asyncio
async def test_create_session_requires_auth(async_client: AsyncClient) -> None:
    resp = await async_client.post("/practice-sessions/", json=_session_payload(1))
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_week_count_requires_auth(async_client: AsyncClient) -> None:
    resp = await async_client.get("/practice-sessions/week-count")
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


# -- Create session ----------------------------------------------------------


@pytest.mark.asyncio
async def test_create_session(async_client: AsyncClient, db_session: AsyncSession) -> None:
    headers, _user_id = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    payload = _session_payload(up_id, reflection="felt calm")
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    # BUG-PRACTICE-008: ``create_session`` now returns 201 to match the rest
    # of the POST contract; tests that asserted 200 captured the prior bug.
    assert resp.status_code == HTTPStatus.CREATED
    data = resp.json()
    assert data["reflection"] == "felt calm"
    assert data["user_practice_id"] == up_id
    assert data["duration_minutes"] == _DEFAULT_DURATION
    assert data["id"] is not None
    # BUG-T7: response no longer echoes user_id (caller already knows from JWT).
    assert "user_id" not in data


@pytest.mark.asyncio
async def test_create_session_without_reflection(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _user_id = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert resp.status_code == HTTPStatus.CREATED
    assert resp.json()["reflection"] is None


@pytest.mark.asyncio
async def test_create_session_invalid_user_practice(
    async_client: AsyncClient,
) -> None:
    headers, _ = await _signup(async_client)
    resp = await async_client.post(
        "/practice-sessions/",
        json=_session_payload(999),
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert resp.json()["detail"] == "user_practice_not_found"


@pytest.mark.asyncio
async def test_create_session_other_users_practice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    alice_headers, _alice_id = await _signup(async_client, "alice")
    bob_headers, _ = await _signup(async_client, "bob")
    up_id = await _create_user_practice(async_client, db_session, alice_headers)

    resp = await async_client.post(
        "/practice-sessions/",
        json=_session_payload(up_id),
        headers=bob_headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN


# -- Server-derived duration / timestamp validation -------------------------
# BUG-PRACTICE-006, BUG-SCHEMA-008: clients send timestamps; the server
# computes duration and rejects out-of-range / legacy payloads with 422.


@pytest.mark.asyncio
async def test_create_session_rejects_legacy_duration_minutes(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A stale client that still sends ``duration_minutes`` is rejected loudly.

    Silent ignore would let the bug resurface invisibly on old builds, so the
    schema sets ``extra="forbid"``.
    """
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    payload = _session_payload(up_id, duration_minutes=10.0)
    payload["duration_minutes"] = 10.0

    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_requires_tz_aware_timestamps(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    naive_ended = datetime.now(UTC).replace(tzinfo=None)
    naive_started = naive_ended - timedelta(minutes=_DEFAULT_DURATION)
    resp = await async_client.post(
        "/practice-sessions/",
        json={
            "user_practice_id": up_id,
            "started_at": naive_started.isoformat(),
            "ended_at": naive_ended.isoformat(),
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_inverted_window(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    started, ended = _iso_window()
    resp = await async_client.post(
        "/practice-sessions/",
        json={"user_practice_id": up_id, "started_at": ended, "ended_at": started},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_future_ended_at(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    ended = datetime.now(UTC) + timedelta(minutes=5)
    started = ended - timedelta(minutes=_DEFAULT_DURATION)
    resp = await async_client.post(
        "/practice-sessions/",
        json={
            "user_practice_id": up_id,
            "started_at": started.isoformat(),
            "ended_at": ended.isoformat(),
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_backdated_started_at(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    started = datetime.now(UTC) - timedelta(hours=25)
    ended = started + timedelta(minutes=_DEFAULT_DURATION)
    resp = await async_client.post(
        "/practice-sessions/",
        json={
            "user_practice_id": up_id,
            "started_at": started.isoformat(),
            "ended_at": ended.isoformat(),
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_unrealistic_duration(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    ended = datetime.now(UTC)
    started = ended - timedelta(hours=9)
    resp = await async_client.post(
        "/practice-sessions/",
        json={
            "user_practice_id": up_id,
            "started_at": started.isoformat(),
            "ended_at": ended.isoformat(),
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_records_server_derived_duration(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Round-trip: client sends a 7-minute window, server stores ``7.0`` minutes."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    expected_minutes = 7.0
    started_at, ended_at = _iso_window(expected_minutes)
    resp = await async_client.post(
        "/practice-sessions/",
        json={
            "user_practice_id": up_id,
            "started_at": started_at,
            "ended_at": ended_at,
        },
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.CREATED
    assert resp.json()["duration_minutes"] == pytest.approx(expected_minutes)
    # ``timestamp`` is set to ``ended_at`` so week-count math anchors to when
    # the session actually finished.
    assert resp.json()["timestamp"].startswith(ended_at[:19])


# -- List sessions -----------------------------------------------------------


@pytest.mark.asyncio
async def test_list_sessions_by_user_practice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _user_id = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    await async_client.post("/practice-sessions/", json=_session_payload(up_id), headers=headers)
    await async_client.post(
        "/practice-sessions/",
        json=_session_payload(up_id, duration_minutes=10.0),
        headers=headers,
    )

    resp = await async_client.get(
        "/practice-sessions/", params={"user_practice_id": up_id}, headers=headers
    )
    assert resp.status_code == HTTPStatus.OK
    assert len(resp.json()) == _EXPECTED_SESSION_COUNT


# -- Week count --------------------------------------------------------------


@pytest.mark.asyncio
async def test_week_count_returns_zero_when_empty(async_client: AsyncClient) -> None:
    headers, _ = await _signup(async_client)
    resp = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["count"] == 0


@pytest.mark.asyncio
async def test_week_count_counts_current_week(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, _user_id = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    await async_client.post("/practice-sessions/", json=_session_payload(up_id), headers=headers)
    await async_client.post("/practice-sessions/", json=_session_payload(up_id), headers=headers)

    resp = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["count"] == _EXPECTED_SESSION_COUNT


@pytest.mark.asyncio
async def test_week_count_typed_contract_and_openapi(async_client: AsyncClient) -> None:
    """week-count is typed: shape stays {count}, a stray key is rejected, schema in OpenAPI."""
    headers, _ = await _signup(async_client)
    resp = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert resp.status_code == HTTPStatus.OK

    body = resp.json()
    assert set(body) == {"count"}  # wire shape unchanged
    assert WeekCountResponse.model_validate(body).count == 0
    # ``extra="forbid"`` rejects a drifting extra key.
    with pytest.raises(ValidationError):
        WeekCountResponse.model_validate({"count": 0, "stray": 1})
    # The typed contract is exposed in OpenAPI (it wasn't, as a raw dict).
    assert "WeekCountResponse" in app.openapi()["components"]["schemas"]


@pytest.mark.asyncio
async def test_week_count_ignores_old_sessions(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    headers, user_id = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    # Insert an old session directly into DB (8 days ago)
    old_session = PracticeSession(
        user_id=user_id,
        user_practice_id=up_id,
        duration_minutes=_DEFAULT_DURATION,
        timestamp=datetime.now(UTC) - timedelta(days=8),
    )
    db_session.add(old_session)
    await db_session.commit()

    resp = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["count"] == 0


# -- User isolation ----------------------------------------------------------


@pytest.mark.asyncio
async def test_week_count_scoped_to_user(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    alice_headers, _alice_id = await _signup(async_client, "alice")
    bob_headers, _ = await _signup(async_client, "bob")
    up_id = await _create_user_practice(async_client, db_session, alice_headers)

    await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=alice_headers
    )

    resp = await async_client.get("/practice-sessions/week-count", headers=bob_headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["count"] == 0


# -- ritual-04: mode-aware metadata + insights ------------------------------


async def _create_typed_user_practice(
    async_client: AsyncClient,
    db_session: AsyncSession,
    headers: dict[str, str],
    *,
    mode: str = "rep_counter",
    stage_number: int = 1,
) -> tuple[int, Practice]:
    """Seed a non-default-mode practice and return ``(user_practice_id, practice)``."""
    mode_configs: dict[str, dict[str, object]] = {
        "rep_counter": {
            "mode": "rep_counter",
            "target_reps": 108,
            "unit_label": "breath cycles",
        },
        "metronome": {
            "mode": "metronome",
            "bpm": 72,
            "timer": {
                "mode": "meditation_timer",
                "duration_minutes": 10,
                "start_bell": True,
                "halfway_bell": False,
                "end_bell": True,
            },
        },
        "interval_bell": {
            "mode": "interval_bell",
            "duration_minutes": 20,
            "interval_minutes": 5,
            "bell_tone": "tibetan_bell",
        },
        "sense_grounding": {
            "mode": "sense_grounding",
            "prompts": [{"sense": "sight", "label": "Name 5 things you can see"}],
        },
        "tallied_grounding": {
            "mode": "tallied_grounding",
            "rounds": 3,
            "categories": [
                {"key": "shapes", "label": "Find shapes", "target_count": 5},
                {"key": "colors", "label": "Find colors", "target_count": 4},
            ],
        },
        "mindful_anchor_required": {
            "mode": "mindful_anchor",
            "instruction": "Pick a surface and stand there until you feel settled.",
            "min_duration_seconds": 30,
            "options": [
                {"key": "grass", "label": "Grass"},
                {"key": "stone", "label": "Stone"},
            ],
            "require_option_choice": True,
        },
        "mindful_anchor_optional": {
            "mode": "mindful_anchor",
            "instruction": "Pick a surface (optional) and stand there until you feel settled.",
            "min_duration_seconds": 0,
            "options": [
                {"key": "grass", "label": "Grass"},
            ],
            "require_option_choice": False,
        },
        "card_meditation_bundled": {
            "mode": "card_meditation",
            "deck_id": "rws",
            "per_card_minutes": 7,
            "shuffle": True,
            "reveal_after_meditation": False,
            "hide_timer_during_meditation": True,
            "cards": None,
        },
        "card_meditation_custom": {
            "mode": "card_meditation",
            "deck_id": "custom",
            "per_card_minutes": 5,
            "shuffle": True,
            "reveal_after_meditation": True,
            "hide_timer_during_meditation": True,
            "cards": [
                {
                    "name": "Mountain",
                    "image_uri": "file:///var/mobile/IMG_0123.jpg",
                    "symbolism": "Stillness.",
                },
                {
                    "name": "River",
                    "image_uri": "file:///var/mobile/IMG_0124.jpg",
                    "symbolism": "Flow.",
                },
            ],
        },
    }
    catalog_mode = mode_configs[mode]["mode"]
    assert isinstance(catalog_mode, str)
    practice = Practice(
        stage_number=stage_number,
        name=f"{mode} practice",
        description="Test fixture",
        instructions="Test fixture",
        default_duration_minutes=10,
        approved=True,
        mode=catalog_mode,
        mode_config=mode_configs[mode],
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)

    resp = await async_client.post(
        "/user-practices/",
        json={"practice_id": practice.id, "stage_number": stage_number},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"]), practice


@pytest.mark.asyncio
async def test_create_session_persists_mode_metadata(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Rep-counter session round-trips its ``mode_metadata`` payload."""
    headers, _ = await _signup(async_client)
    up_id, _practice = await _create_typed_user_practice(async_client, db_session, headers)

    expected_rep_count = 42
    payload = _session_payload(
        up_id,
        mode_metadata={"mode": "rep_counter", "rep_count": expected_rep_count},
        insight="counted faster than yesterday",
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    body = resp.json()
    assert body["mode"] == "rep_counter"
    assert body["mode_metadata"] == {"mode": "rep_counter", "rep_count": expected_rep_count}
    assert body["insight"] == "counted faster than yesterday"
    assert body["completed"] is True


@pytest.mark.asyncio
async def test_create_session_records_partial_completion(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``completed=false`` with positive duration counts toward weekly totals."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    payload = _session_payload(up_id, completed=False)
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    assert resp.json()["completed"] is False

    wk = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert wk.status_code == HTTPStatus.OK
    assert wk.json()["count"] == 1


@pytest.mark.asyncio
async def test_create_session_rejects_mismatched_mode_metadata(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Sending ``rep_counter`` metadata against a meditation-timer practice → 400."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    payload = _session_payload(
        up_id,
        mode_metadata={"mode": "rep_counter", "rep_count": 10},
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "mode_metadata_mismatch"


@pytest.mark.asyncio
async def test_create_session_persists_interval_bell_metadata(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """IntervalBell metadata round-trips through POST and the cross-field invariant fires.

    Closes the end-to-end coverage gap flagged in the PR #311 review: the
    cross-field validator was schema-tested but not exercised over HTTP.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="interval_bell"
    )

    valid = _session_payload(
        up_id,
        mode_metadata={"mode": "interval_bell", "intervals_struck": 4, "total_intervals": 6},
    )
    resp = await async_client.post("/practice-sessions/", json=valid, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    expected_struck = 4
    expected_total = 6
    assert resp.json()["mode_metadata"] == {
        "mode": "interval_bell",
        "intervals_struck": expected_struck,
        "total_intervals": expected_total,
    }

    # Cross-field invariant: striking more bells than scheduled → 422.
    bad = _session_payload(
        up_id,
        mode_metadata={"mode": "interval_bell", "intervals_struck": 10, "total_intervals": 4},
    )
    resp_bad = await async_client.post("/practice-sessions/", json=bad, headers=headers)
    assert resp_bad.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_invalid_metadata_payload(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A malformed metadata payload (BPM out of range) is rejected at 422."""
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="metronome"
    )
    payload = _session_payload(
        up_id,
        mode_metadata={"mode": "metronome", "bpm_used": 0},
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_tallied_metadata_on_sense_grounding_practice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Posting a ``tallied_grounding`` session to a ``sense_grounding`` practice → 400.

    The Pydantic union deserialises the metadata cleanly, but the resolved
    practice's mode disagrees with the metadata's discriminator — the same
    contract enforced for every cross-mode mismatch.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="sense_grounding"
    )
    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "tallied_grounding",
            "rounds_completed": 1,
            "total_rounds": 3,
            "items_completed": 5,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "mode_metadata_mismatch"


@pytest.mark.asyncio
async def test_create_session_persists_tallied_grounding_metadata(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A ``tallied_grounding`` session round-trips its metadata through POST.

    Mirrors :func:`test_create_session_persists_interval_bell_metadata` so
    the new mode gets the same end-to-end coverage: schema dispatch +
    cross-field validator firing over HTTP.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="tallied_grounding"
    )

    valid = _session_payload(
        up_id,
        mode_metadata={
            "mode": "tallied_grounding",
            "rounds_completed": 2,
            "total_rounds": 3,
            "items_completed": 18,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=valid, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    assert resp.json()["mode_metadata"] == {
        "mode": "tallied_grounding",
        "rounds_completed": 2,
        "total_rounds": 3,
        "items_completed": 18,
    }

    # Cross-field invariant: completing more rounds than total → 422.
    bad = _session_payload(
        up_id,
        mode_metadata={
            "mode": "tallied_grounding",
            "rounds_completed": 5,
            "total_rounds": 3,
            "items_completed": 18,
        },
    )
    resp_bad = await async_client.post("/practice-sessions/", json=bad, headers=headers)
    assert resp_bad.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_rejects_missing_chosen_key_when_required(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``require_option_choice=True`` ⇒ ``chosen_option_key`` must be set.

    The metadata schema alone can't see the catalog config, so the
    server enforces this cross-field invariant at the router layer when
    creating a session.
    """
    headers, _ = await _signup(async_client)
    up_id, _practice = await _create_typed_user_practice(
        async_client, db_session, headers, mode="mindful_anchor_required"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "mindful_anchor",
            "duration_seconds": 45,
            "met_min_duration": True,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "chosen_option_key_required"


@pytest.mark.asyncio
async def test_create_session_accepts_chosen_key_when_required(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A ``mindful_anchor`` session with the chosen key set round-trips cleanly."""
    headers, _ = await _signup(async_client)
    up_id, _practice = await _create_typed_user_practice(
        async_client, db_session, headers, mode="mindful_anchor_required"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "mindful_anchor",
            "chosen_option_key": "grass",
            "duration_seconds": 45,
            "met_min_duration": True,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    body = resp.json()
    assert body["mode"] == "mindful_anchor"
    assert body["mode_metadata"]["chosen_option_key"] == "grass"


@pytest.mark.asyncio
async def test_create_session_rejects_chosen_key_not_in_catalog(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A submitted ``chosen_option_key`` must exist in the catalog's option list.

    Without this check, a client can persist phantom keys like
    ``"mud"`` against a catalog of ``["grass", "stone"]``; analytics
    rollups that ``GROUP BY chosen_option_key`` would then surface
    fabricated categories.
    """
    headers, _ = await _signup(async_client)
    up_id, _practice = await _create_typed_user_practice(
        async_client, db_session, headers, mode="mindful_anchor_required"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "mindful_anchor",
            "chosen_option_key": "mud",
            "duration_seconds": 45,
            "met_min_duration": True,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "chosen_option_key_not_in_catalog"


@pytest.mark.asyncio
async def test_create_session_allows_missing_chosen_key_when_optional(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """When ``require_option_choice=False`` the chooser is optional."""
    headers, _ = await _signup(async_client)
    up_id, _practice = await _create_typed_user_practice(
        async_client, db_session, headers, mode="mindful_anchor_optional"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "mindful_anchor",
            "duration_seconds": 10,
            "met_min_duration": False,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    assert resp.json()["mode_metadata"]["chosen_option_key"] is None


@pytest.mark.asyncio
async def test_create_session_persists_card_meditation_metadata_bundled_deck(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A bundled-deck ``card_meditation`` session round-trips its metadata.

    Mirrors :func:`test_create_session_persists_tallied_grounding_metadata`
    so the new mode gets the same end-to-end coverage: schema dispatch
    plus JSON-column round-trip over HTTP. ``card_drawn_index`` is the
    optional field whose round-trip would otherwise be untested.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="card_meditation_bundled"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "card_meditation",
            "deck_id": "rws",
            "card_drawn_name": "The Fool",
            "card_drawn_index": 0,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    body = resp.json()
    assert body["mode"] == "card_meditation"
    assert body["mode_metadata"] == {
        "mode": "card_meditation",
        "deck_id": "rws",
        "card_drawn_name": "The Fool",
        "card_drawn_index": 0,
    }


@pytest.mark.asyncio
async def test_create_session_persists_card_meditation_metadata_custom_deck(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A custom-deck ``card_meditation`` session round-trips without ``card_drawn_index``.

    Custom decks often shuffle on the client without echoing positions
    back, so the optional-index path must round-trip as ``None``.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="card_meditation_custom"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "card_meditation",
            "deck_id": "custom",
            "card_drawn_name": "Mountain",
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    body = resp.json()
    assert body["mode_metadata"]["card_drawn_name"] == "Mountain"
    assert body["mode_metadata"]["card_drawn_index"] is None


@pytest.mark.asyncio
async def test_create_session_rejects_card_meditation_metadata_on_tarot_practice(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Posting ``card_meditation`` metadata against a ``tarot`` practice → 400.

    The Pydantic union deserialises the metadata cleanly, but the
    resolved practice's mode disagrees with the metadata's
    discriminator — exercising the ``mode_metadata_mismatch`` branch of
    ``_validate_session_metadata`` for the new mode.
    """
    headers, _ = await _signup(async_client)
    # Seed a tarot practice directly so the resolved mode is ``tarot``.
    practice = Practice(
        stage_number=1,
        name="tarot practice",
        description="Test fixture",
        instructions="Test fixture",
        default_duration_minutes=10,
        approved=True,
        mode="tarot",
        mode_config={"mode": "tarot", "deck": "major_arcana", "per_card_minutes": 5},
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)
    resp_up = await async_client.post(
        "/user-practices/",
        json={"practice_id": practice.id, "stage_number": 1},
        headers=headers,
    )
    assert resp_up.status_code == HTTPStatus.CREATED
    up_id = int(resp_up.json()["id"])

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "card_meditation",
            "deck_id": "rws",
            "card_drawn_name": "The Fool",
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.BAD_REQUEST
    assert resp.json()["detail"] == "mode_metadata_mismatch"


@pytest.mark.asyncio
async def test_create_session_rejects_card_meditation_index_past_cap(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``card_drawn_index`` past the schema ceiling fails Pydantic validation → 422."""
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(
        async_client, db_session, headers, mode="card_meditation_bundled"
    )

    payload = _session_payload(
        up_id,
        mode_metadata={
            "mode": "card_meditation",
            "deck_id": "rws",
            "card_drawn_name": "Phantom",
            "card_drawn_index": 1_000_000,
        },
    )
    resp = await async_client.post("/practice-sessions/", json=payload, headers=headers)
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_create_session_without_metadata_defaults_to_meditation_timer_mode(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Existing clients (no metadata) still get the resolved practice mode echoed."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert resp.status_code == HTTPStatus.CREATED
    body = resp.json()
    assert body["mode"] == "meditation_timer"
    assert body["mode_metadata"] is None
    assert body["insight"] is None
    assert body["completed"] is True


# -- ritual-04: insights endpoint -------------------------------------------


@pytest.mark.asyncio
async def test_insights_requires_auth(async_client: AsyncClient) -> None:
    resp = await async_client.get("/practice-sessions/insights")
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_insights_empty_user_returns_empty_rollup(async_client: AsyncClient) -> None:
    """A user with no sessions still gets the full shape (8 zero buckets)."""
    headers, _ = await _signup(async_client)
    resp = await async_client.get("/practice-sessions/insights", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    expected_history_weeks = 8
    assert len(body["weekly_counts"]) == expected_history_weeks
    assert all(b["count"] == 0 for b in body["weekly_counts"])
    assert body["streak_weeks"] == 0
    assert body["total_minutes_30d"] == 0.0
    assert body["avg_duration_minutes_30d"] is None
    assert body["per_mode_counts"] == {}
    assert body["last_insight"] is None
    # Cache-Control forbids a stored copy: the rollup changes the moment its
    # own owner logs a session (see the read-after-write test below).
    assert resp.headers["cache-control"] == "private, no-store"
    # Vary: Authorization is defense-in-depth against a proxy that ignores ``private``.
    # Membership, not equality: CORSMiddleware appends ``Origin`` to ``Vary``
    # (Starlette >= 1.7 does so even without an ``Origin`` request header), and
    # the property that matters is that the cache is keyed per credential.
    vary_fields = {f.strip().lower() for f in resp.headers["vary"].split(",")}
    assert "authorization" in vary_fields


@pytest.mark.asyncio
async def test_insights_never_licenses_a_client_to_reuse_a_stale_rollup(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The rollup must never be served from a client cache after a write.

    Issue #2654: the endpoint advertised ``max-age=60``, and the one
    client that reads it is also the client that *writes* the rows it counts.
    A browser honours that freshness lifetime literally -- the authoritative
    refetch the app fires straight after ``POST /practice-sessions/`` is
    answered out of the HTTP cache, so the weekly bar snaps back to the
    pre-save number and stays there until the lifetime expires.  A ``max-age``
    on a resource whose own reader can invalidate it is a promise the server
    cannot keep, and there is no revalidator (no ``ETag``) that would let the
    client find out cheaply.

    The assertion is on the directive, not merely the string: any positive
    freshness lifetime re-opens the bug.
    """
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(async_client, db_session, headers)

    before = await async_client.get("/practice-sessions/insights", headers=headers)
    assert before.status_code == HTTPStatus.OK
    assert before.json()["weekly_counts"][-1]["count"] == 0

    created = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert created.status_code == HTTPStatus.CREATED

    after = await async_client.get("/practice-sessions/insights", headers=headers)
    assert after.json()["weekly_counts"][-1]["count"] == 1

    directives = {d.strip().lower() for d in after.headers["cache-control"].split(",")}
    assert "no-store" in directives
    assert not any(d.startswith(("max-age", "s-maxage")) for d in directives)


@pytest.mark.asyncio
async def test_insights_aggregates_recent_sessions(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A POST-driven smoke test: two rep-counter sessions land in the rollup."""
    headers, _ = await _signup(async_client)
    up_id, _ = await _create_typed_user_practice(async_client, db_session, headers)
    for reps in (10, 20):
        await async_client.post(
            "/practice-sessions/",
            json=_session_payload(
                up_id,
                mode_metadata={"mode": "rep_counter", "rep_count": reps},
                insight=f"reps={reps}",
            ),
            headers=headers,
        )

    resp = await async_client.get("/practice-sessions/insights", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    expected_session_count = 2
    assert body["per_mode_counts"] == {"rep_counter": expected_session_count}
    assert body["weekly_counts"][-1]["count"] == expected_session_count
    assert body["last_insight"] == "reps=20"


@pytest.mark.asyncio
async def test_insights_scoped_to_user(async_client: AsyncClient, db_session: AsyncSession) -> None:
    """Bob's insights must never see Alice's sessions."""
    alice_headers, _ = await _signup(async_client, "alice")
    bob_headers, _ = await _signup(async_client, "bob")
    up_id = await _create_user_practice(async_client, db_session, alice_headers)
    await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=alice_headers
    )

    resp = await async_client.get("/practice-sessions/insights", headers=bob_headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["per_mode_counts"] == {}
    assert body["last_insight"] is None


# -- BUG-PRACTICE-007: idempotency key on session creation ------------------


@pytest.mark.asyncio
async def test_duplicate_idempotency_key_returns_same_session(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """POSTing with the same Idempotency-Key twice returns the first session (BUG-PRACTICE-007).

    A mobile client that retries after a network blip must not create two
    sessions with the same idempotency key -- the second response must echo the
    first row without incrementing the week count.
    """
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    idem_headers = {**headers, "Idempotency-Key": "test-idem-key-001"}

    resp1 = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=idem_headers
    )
    assert resp1.status_code == HTTPStatus.CREATED
    first_id = resp1.json()["id"]

    resp2 = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=idem_headers
    )
    # Second POST with same idempotency key must return the cached row (200 or 201).
    assert resp2.status_code in (HTTPStatus.OK, HTTPStatus.CREATED)
    # Must be the SAME session row -- no duplicate created.
    assert resp2.json()["id"] == first_id

    # Exactly one session in the DB.
    wk = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert wk.json()["count"] == 1


@pytest.mark.asyncio
async def test_idempotency_survives_simulated_process_restart(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The dedup is durable: a replay after dropping in-memory state still echoes the row.

    The old in-process dict lost its mapping on restart, so a retry after a deploy
    or crash created a duplicate. With the DB-backed store, expunging the ORM
    identity map (a stand-in for a fresh process with empty caches) and replaying
    the key still resolves the recorded session — no second row.
    """
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)
    idem_headers = {**headers, "Idempotency-Key": "restart-key-001"}

    resp1 = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=idem_headers
    )
    assert resp1.status_code == HTTPStatus.CREATED
    first_id = resp1.json()["id"]

    # Simulate a process restart: nothing is cached in memory anymore.
    db_session.expunge_all()

    resp2 = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=idem_headers
    )
    assert resp2.status_code in (HTTPStatus.OK, HTTPStatus.CREATED)
    assert resp2.json()["id"] == first_id

    wk = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert wk.json()["count"] == 1


@pytest.mark.asyncio
async def test_different_idempotency_keys_create_separate_sessions(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Different idempotency keys are independent -- each creates a new session."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    resp1 = await async_client.post(
        "/practice-sessions/",
        json=_session_payload(up_id),
        headers={**headers, "Idempotency-Key": "key-a"},
    )
    resp2 = await async_client.post(
        "/practice-sessions/",
        json=_session_payload(up_id),
        headers={**headers, "Idempotency-Key": "key-b"},
    )
    assert resp1.status_code == HTTPStatus.CREATED
    assert resp2.status_code == HTTPStatus.CREATED
    assert resp1.json()["id"] != resp2.json()["id"]

    wk = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert wk.json()["count"] == 2


@pytest.mark.asyncio
async def test_no_idempotency_key_still_works(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """When the header is absent sessions are created normally (header is optional)."""
    headers, _ = await _signup(async_client)
    up_id = await _create_user_practice(async_client, db_session, headers)

    resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert resp.status_code == HTTPStatus.CREATED


@pytest.mark.asyncio
async def test_concurrent_idempotency_key_creates_one_session(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """The DB UNIQUE(user_id, idem_key) — not a process lock — serialises the race.

    Runs against the file-backed concurrent DB where each request gets its OWN
    session (the real multi-worker shape, which a process-local lock cannot
    cover). Several same-key requests race through the check-then-insert; the
    constraint guarantees the durable invariant — exactly one PracticeSession,
    every successful response describing that one row. A request that lost the
    insert and re-read the winner replays it (2xx); one that raced ahead of the
    winner's commit may surface 409 — both are fine, what must never happen is a
    duplicate session or an unhandled 500.
    """
    _password = "securepassword123"  # pragma: allowlist secret
    signup = await concurrent_async_client.post(
        "/auth/signup",
        json={"email": "race@example.com", "password": _password},
    )
    headers = {"Authorization": f"Bearer {signup.json()['token']}"}

    async with concurrent_session_factory() as session:
        practice = Practice(
            stage_number=1,
            name="Race",
            description="x",
            instructions="y",
            default_duration_minutes=5,
            approved=True,
        )
        session.add(practice)
        await session.commit()
        await session.refresh(practice)
        practice_id = practice.id

    up = await concurrent_async_client.post(
        "/user-practices/",
        json={"practice_id": practice_id, "stage_number": 1},
        headers=headers,
    )
    assert up.status_code == HTTPStatus.CREATED
    body = _session_payload(up.json()["id"])
    idem_headers = {**headers, "Idempotency-Key": "race-key-001"}

    responses = await asyncio.gather(
        *[
            concurrent_async_client.post("/practice-sessions/", json=body, headers=idem_headers)
            for _ in range(4)
        ]
    )

    codes = [r.status_code for r in responses]
    successes = [r for r in responses if r.status_code in (HTTPStatus.OK, HTTPStatus.CREATED)]
    conflicts = [c for c in codes if c == HTTPStatus.CONFLICT]
    assert len(successes) >= 1, f"expected at least one success, got {codes}"
    assert len(successes) + len(conflicts) == len(responses), f"every response 2xx or 409: {codes}"
    # Every successful response describes the SAME row — idempotent replay.
    assert len({r.json()["id"] for r in successes}) == 1

    # Durable invariant: exactly one PracticeSession landed in the DB.
    async with concurrent_session_factory() as session:
        rows = (await session.execute(select(PracticeSession))).scalars().all()
    assert len(rows) == 1


# -- BUG-PRACTICE-009: week_count uses user's local timezone ----------------


@pytest.mark.asyncio
async def test_week_count_uses_user_timezone_sunday_evening(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A session logged on UTC-Sunday evening lands in the *previous* local week.

    BUG-PRACTICE-009: the old implementation used UTC Monday midnight as the
    week boundary regardless of the user's timezone.  A user in UTC-8 on
    Sunday at 20:00 local (= 04:00 UTC Monday) would see their Sunday session
    counted in the "new" week.  The fix keyed the boundary on the user's
    ``timezone`` column via ``ZoneInfo``.

    This test sets the user's timezone to ``America/Los_Angeles`` (UTC-8 in
    winter, UTC-7 in summer) and injects a session whose UTC timestamp falls
    in the old approach's "current week" but should appear in the "previous
    week" from the user's perspective.
    """
    headers, user_id = await _signup(async_client)

    # Set user timezone to America/Los_Angeles (UTC-8 standard / UTC-7 DST).
    await db_session.execute(
        update(User).where(col(User.id) == user_id).values(timezone="America/Los_Angeles")
    )
    await db_session.commit()

    # Manufacture a timestamp that is in the "current" UTC week but in the
    # "previous" Los Angeles local week.
    # Use a known fixed point: find the UTC Monday of the current week, then
    # subtract 1 hour so the session is in "last week" LA-time on that
    # boundary.  We fake the session directly in the DB to avoid the
    # backdate-cap constraint on the API.
    la_tz = ZoneInfo("America/Los_Angeles")
    now_la = datetime.now(la_tz)
    # Monday of the current local week (00:00 LA time).
    local_monday = now_la - timedelta(days=now_la.weekday())
    local_monday = local_monday.replace(hour=0, minute=0, second=0, microsecond=0)
    # A timestamp 30 minutes BEFORE the local Monday boundary is in last week
    # from the user's perspective, even if it may be in the current UTC week.
    session_ts = local_monday - timedelta(minutes=30)

    up_id = await _create_user_practice(async_client, db_session, headers)
    old_session = PracticeSession(
        user_id=user_id,
        user_practice_id=up_id,
        duration_minutes=5.0,
        timestamp=session_ts,
    )
    db_session.add(old_session)
    await db_session.commit()

    resp = await async_client.get("/practice-sessions/week-count", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    # The session is BEFORE this week's start in LA time, so it must NOT count.
    assert resp.json()["count"] == 0


# -- stage-lock gate on session creation -------------------------------------


async def _insert_stage_two_user_practice(db_session: AsyncSession, user_id: int) -> int:
    """Insert a stage-2 UserPractice row directly and return its id.

    Bypasses the selection endpoint's own gate so these tests exercise only
    the session-creation stage-lock check, not the (separately tested)
    selection gate.
    """
    practice = Practice(
        stage_number=2,
        name="LockedStagePractice",
        description="Sit quietly",
        instructions="Close your eyes and breathe",
        default_duration_minutes=10,
        approved=True,
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)

    user_practice = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=2,
        start_date=datetime.now(UTC).date(),
    )
    db_session.add(user_practice)
    await db_session.commit()
    await db_session.refresh(user_practice)
    return cast("int", user_practice.id)


@pytest.mark.asyncio
async def test_cross_tenant_session_probe_emits_audit_log(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A cross-tenant probe is denied *and* leaves an audit row.

    The rejection has always worked; the audit row has not. Without it nothing
    distinguishes someone enumerating other users' ``user_practice`` ids from
    ordinary 403s, so the one signal that would reveal an active probe never
    reached the logs. A test that only asserted the 403 passed the whole time
    this was missing, which is why this one asserts the log.
    """
    _alice_headers, alice_id = await _signup(async_client, "alice_probe")
    bob_headers, _bob_id = await _signup(async_client, "bob_probe")
    alice_practice_id = await _create_user_practice(async_client, db_session, _alice_headers)

    with caplog.at_level(logging.WARNING, logger="dependencies.ownership"):
        resp = await async_client.post(
            "/practice-sessions/",
            json=_session_payload(alice_practice_id),
            headers=bob_headers,
        )

    assert resp.status_code == HTTPStatus.FORBIDDEN
    deny_logs = [r for r in caplog.records if r.message == "resource_access_denied"]
    assert deny_logs, "expected a resource_access_denied audit log entry"
    assert getattr(deny_logs[0], "resource", None) == "user_practice"
    assert getattr(deny_logs[0], "resource_id", None) == alice_practice_id
    assert getattr(deny_logs[0], "user_id", None) != alice_id


@pytest.mark.asyncio
async def test_log_session_for_locked_stage_is_forbidden(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A fresh user with no StageProgress cannot log a session against a stage-2 pick."""
    headers, user_id = await _signup(async_client, "lockedsession")
    up_id = await _insert_stage_two_user_practice(db_session, user_id)

    resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert resp.json()["detail"] == "stage_locked"


@pytest.mark.asyncio
async def test_log_session_for_future_stage_succeeds_once_unlocked(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The session gate reads the caller's timezone: it 403s while locked, 201s once open.

    The first Pacific calendar day of stage 2 opens the gate, mirroring the
    selection-endpoint calendar unlock -- proving the gate is evaluated in
    the caller's local time, not UTC.
    """
    resp = await async_client.post(
        "/auth/signup",
        json={
            "email": "pacificsession@example.com",
            "password": "securepassword123",  # pragma: allowlist secret
            "timezone": "America/Los_Angeles",
        },
    )
    assert resp.status_code == HTTPStatus.OK
    headers = {"Authorization": f"Bearer {resp.json()['token']}"}
    user_id = resp.json()["user_id"]
    up_id = await _insert_stage_two_user_practice(db_session, user_id)

    locked_resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert locked_resp.status_code == HTTPStatus.FORBIDDEN
    assert locked_resp.json()["detail"] == "stage_locked"

    la = ZoneInfo("America/Los_Angeles")
    start_date = datetime.now(la).date() - timedelta(days=21)
    anchor_local = datetime.combine(start_date, time(23, 59), tzinfo=la)
    anchor = anchor_local.astimezone(UTC).replace(tzinfo=None)
    db_session.add(
        StageProgress(
            user_id=user_id,
            current_stage=1,
            completed_stages=[],
            program_started_at=anchor,
        )
    )
    await db_session.commit()

    unlocked_resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )
    assert unlocked_resp.status_code == HTTPStatus.CREATED


@pytest.mark.asyncio
async def test_locked_stage_session_with_idempotency_key_burns_no_spend(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A rejected locked-stage attempt must not burn its Idempotency-Key.

    A retry with the same key, after the stage unlocks, must still create a
    session -- the earlier 403 must not have recorded a spend row.
    """
    headers, user_id = await _signup(async_client, "lockedidem")
    up_id = await _insert_stage_two_user_practice(db_session, user_id)
    idem_headers = {**headers, "Idempotency-Key": "locked-stage-key-001"}
    payload = _session_payload(up_id)

    locked_resp = await async_client.post("/practice-sessions/", json=payload, headers=idem_headers)
    assert locked_resp.status_code == HTTPStatus.FORBIDDEN
    assert locked_resp.json()["detail"] == "stage_locked"

    db_session.add(StageProgress(user_id=user_id, current_stage=2, completed_stages=[1]))
    await db_session.commit()

    unlocked_resp = await async_client.post(
        "/practice-sessions/", json=payload, headers=idem_headers
    )
    assert unlocked_resp.status_code == HTTPStatus.CREATED


@pytest.mark.asyncio
async def test_a_stage_reached_before_begin_again_stays_loggable(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The session gate shares the Course mark: a reset never revokes a practice (#3752)."""
    headers, user_id = await _signup(async_client, "sessionafterreset")
    up_id = await _insert_stage_two_user_practice(db_session, user_id)
    db_session.add(
        StageProgress(
            user_id=user_id,
            current_stage=TOTAL_STAGES,
            completed_stages=list(range(1, TOTAL_STAGES)),
            highest_stage_reached=TOTAL_STAGES,
        )
    )
    await db_session.commit()
    looped = await async_client.post("/stages/begin-again", headers=headers)
    assert looped.status_code == HTTPStatus.OK
    assert looped.json()["current_stage"] == 1

    resp = await async_client.post(
        "/practice-sessions/", json=_session_payload(up_id), headers=headers
    )

    assert resp.status_code == HTTPStatus.CREATED
