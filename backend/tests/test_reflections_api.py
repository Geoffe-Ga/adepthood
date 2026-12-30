"""Tests for the hierarchical-reflection API: /reflections/due, /current and /sources.

These pin the contract for routers that do not exist yet
(``routers/reflections.py``). Every request below either 404s (route missing)
or the assertion on the (currently absent) response shape fails -- both are
the correct RED state for Gate 1. Underlying domain math
(``domain.reflection_hierarchy``) is already implemented and tested
elsewhere; it is used here only as an oracle to compute expected values, not
under test itself.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime, time, timedelta
from http import HTTPStatus
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain import dates
from domain.constants import STAGE_DURATIONS_DAYS, TOTAL_PROGRAM_DAYS
from domain.cycle_calendar import CycleAnchorStatus, CycleWindow
from domain.reflection_hierarchy import due_reflection, scope_weeks
from models.course_stage import CourseStage
from models.journal_entry import EntryStatus, JournalEntry, JournalTag
from models.promoted_quote import PromotedQuote
from models.stage_content import StageContent
from models.stage_progress import StageProgress
from models.user import User
from tests.support.lineage_canaries import (
    CHAPTER_TITLE,
    LETTER_LINE,
    LINEAGE_SENTINEL,
    seed_course_quote,
    seed_folded_lineage,
    seed_letter_note,
    seed_letter_quote,
)

_DAYS_PER_WEEK = 7

# The one instant the current test and the reflections router both read.
_FROZEN: list[datetime] = []


def _now() -> datetime:
    """Return the instant :func:`_one_clock` froze for the current test."""
    return _FROZEN[-1]


@pytest.fixture(autouse=True)
def _one_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give each test and ``routers.reflections`` the same frozen "now".

    A test seeds an anchor from the current time, then the router asks which
    day of the program week it is from its own read of the clock. When the two
    reads fall either side of midnight, the day count moves by one: on a run
    that crossed 00:00 UTC, ``test_due_is_unchanged_by_per_cycle_anchors``
    found nothing due on what it had set up as day 7. One instant per test
    removes that race for every test in this module.
    """
    frozen = datetime.now(UTC)
    _FROZEN.append(frozen)

    def _frozen_in_tz(user_or_tz: str | None) -> datetime:
        return frozen.astimezone(dates.now_in_tz(user_or_tz).tzinfo)

    monkeypatch.setattr("routers.reflections.now_in_tz", _frozen_in_tz)


async def _signup(
    client: AsyncClient, db_session: AsyncSession, username: str = "alice"
) -> tuple[dict[str, str], int]:
    """Create a user, return its auth headers and DB id."""
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    token = resp.json()["token"]
    user = (
        await db_session.execute(select(User).where(col(User.email) == f"{username}@example.com"))
    ).scalar_one()
    assert user.id is not None
    return {"Authorization": f"Bearer {token}"}, user.id


async def _seed_progress(
    db_session: AsyncSession,
    user_id: int,
    *,
    anchor: datetime,
    cycle_number: int = 1,
    current_stage: int = 1,
) -> StageProgress:
    """Plant a StageProgress row anchored at ``anchor``."""
    progress = StageProgress(
        user_id=user_id,
        current_stage=current_stage,
        completed_stages=[],
        stage_started_at=anchor,
        program_started_at=anchor,
        cycle_number=cycle_number,
    )
    db_session.add(progress)
    await db_session.commit()
    await db_session.refresh(progress)
    return progress


async def _seed_looped_progress(
    db_session: AsyncSession,
    user_id: int,
    *,
    anchor: datetime,
    cycle_number: int,
    past_cycle_anchors: list[str | None],
) -> StageProgress:
    """Plant a row that has ALREADY looped, carrying the anchors it retained.

    ``anchor`` is the CURRENT cycle's ``program_started_at``;
    ``past_cycle_anchors`` is what ``begin-again`` kept of the earlier ones
    (issue #2894): element ``i`` is cycle ``i + 1``'s program start as ISO-8601,
    and ``None`` at an index is an anchor destroyed before that fix shipped and
    not recoverable. Separate from :func:`_seed_progress` so the ordinary
    single-cycle seeding stays a four-keyword call.
    """
    progress = await _seed_progress(db_session, user_id, anchor=anchor, cycle_number=cycle_number)
    progress.past_cycle_anchors = past_cycle_anchors
    db_session.add(progress)
    await db_session.commit()
    await db_session.refresh(progress)
    return progress


async def _seed_entry(
    db_session: AsyncSession, user_id: int, message: str, **overrides: object
) -> JournalEntry:
    """Create and persist a JournalEntry, defaulting to a finished user entry."""
    defaults: dict[str, object] = {"sender": "user", "status": EntryStatus.FINISHED}
    defaults.update(overrides)
    entry = JournalEntry(user_id=user_id, message=message, **defaults)
    db_session.add(entry)
    await db_session.commit()
    await db_session.refresh(entry)
    return entry


def _aware(actual_iso: str) -> datetime:
    """Parse a window bound off the wire as a tz-aware instant."""
    actual = datetime.fromisoformat(actual_iso)
    return actual if actual.tzinfo is not None else actual.replace(tzinfo=UTC)


# ── GET /reflections/due ─────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_due_requires_auth(async_client: AsyncClient) -> None:
    """Unauthenticated callers get 401."""
    resp = await async_client.get("/reflections/due")
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_due_with_no_stage_progress_returns_null(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A user with no StageProgress row has nothing due."""
    headers, _user_id = await _signup(async_client, db_session)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["due"] is None


@pytest.mark.asyncio
async def test_due_not_on_due_day_returns_null(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Three days into week 1 (not day 7) has nothing due."""
    now = _now()
    anchor = now - timedelta(days=3)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["due"] is None


@pytest.mark.asyncio
async def test_due_on_week_boundary_returns_week_scope(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Day 7 of week 1 is due at the WEEK layer, with the correct window."""
    now = _now()
    anchor = now - timedelta(days=6)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None

    expected = due_reflection(anchor, now=now)
    assert expected is not None
    assert due["level"] == expected.level.value
    assert due["scope_key"] == expected.key
    assert due["existing_entry_id"] is None

    # The window is a CALENDAR span, not an offset from the signup clock: it opens
    # at midnight of the anchor's own day in the caller's zone (UTC here) and runs
    # exactly seven days per program week, end-exclusive. Asserted as a semantic
    # rather than by replaying the router's arithmetic, so a window computed from
    # the wrong clock cannot satisfy it.
    weeks = scope_weeks(expected.level, expected.key)
    window_start = _aware(due["window_start"])
    window_end = _aware(due["window_end"])
    assert window_start == datetime.combine(anchor.date(), time.min, tzinfo=UTC)
    assert window_end - window_start == timedelta(days=_DAYS_PER_WEEK * len(weeks))


@pytest.mark.asyncio
async def test_due_on_stage_boundary_returns_stage_scope(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Week 3 closes stage 1, so the due layer widens to STAGE, not WEEK."""
    now = _now()
    anchor = now - timedelta(days=20)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None
    assert due["level"] == "stage"
    assert due["scope_key"] == "c1:s1"


@pytest.mark.asyncio
async def test_due_on_the_day_before_a_stage_closes_returns_the_weekly_scope(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Program day 20 keys stage 1's final week, and declares that week's window.

    The declared window runs to the END of week 3 -- one day PAST the day the
    invitation is offered on. That is deliberate and asserted on both halves:
    ``_due_window`` promises the period is byte-for-byte the period
    ``GET /reflections/sources`` filters on, so clamping the label without
    clamping the filter would let an entry fall between the two (the defect
    class #2886 closed).
    """
    now = _now()
    anchor = now - timedelta(days=19)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)

    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None
    assert due["level"] == "week"
    assert due["scope_key"] == "c1:w3"

    window_start = _aware(due["window_start"])
    window_end = _aware(due["window_end"])
    assert window_start == datetime.combine(
        (anchor + timedelta(days=2 * _DAYS_PER_WEEK)).date(), time.min, tzinfo=UTC
    )
    assert window_end - window_start == timedelta(days=_DAYS_PER_WEEK)
    # One day into the future: the review is offered on day 20, and its window
    # closes at the start of day 22 -- the day AFTER week 3's last day.
    assert window_end > now


@pytest.mark.asyncio
async def test_due_on_an_even_stages_close_returns_that_stages_own_review(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 2's closing day now offers ``c1:s2`` -- unreachable under the old cadence."""
    now = _now()
    anchor = now - timedelta(days=41)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, current_stage=2)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None
    assert (due["level"], due["scope_key"]) == ("stage", "c1:s2")


@pytest.mark.asyncio
async def test_a_migrated_even_stage_review_is_offered_as_a_resume_not_a_duplicate(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A user sitting on stage 2's last day when the migration lands resumes their row.

    Their old ``c1:p1`` component review was rewritten to ``c1:s2`` -- the very
    key day 42 now makes due -- so ``existing_entry_id`` points at it and the
    band reopens that entry instead of offering a second, empty one. This is
    the property the injective same-closing-day mapping table buys: a widening
    map would have keyed it ``c1:x1`` and left day 42 offering a blank page.
    """
    now = _now()
    anchor = now - timedelta(days=41)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, current_stage=2)
    migrated = await _seed_entry(
        db_session,
        user_id,
        "What stage two asked of me.",
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        reflection_level="stage",
        reflection_scope_key="c1:s2",
    )

    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None
    assert due["scope_key"] == "c1:s2"
    assert due["existing_entry_id"] == migrated.id


@pytest.mark.asyncio
async def test_due_existing_entry_id_toggles_with_soft_delete(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A live hierarchical reflection for the due scope surfaces as existing_entry_id.

    Soft-deleting that entry clears ``existing_entry_id`` back to null.
    """
    now = _now()
    anchor = now - timedelta(days=6)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    entry = await _seed_entry(
        db_session,
        user_id,
        "Week one, in review.",
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        reflection_level="week",
        reflection_scope_key="c1:w1",
    )

    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["due"]["existing_entry_id"] == entry.id

    entry.deleted_at = _now()
    db_session.add(entry)
    await db_session.commit()

    resp_after_delete = await async_client.get("/reflections/due", headers=headers)
    assert resp_after_delete.status_code == HTTPStatus.OK
    assert resp_after_delete.json()["due"]["existing_entry_id"] is None


@pytest.mark.asyncio
async def test_due_scope_key_carries_cycle_prefix(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A second-cycle user's due scope key is prefixed ``c2:``, not ``c1:``."""
    now = _now()
    anchor = now - timedelta(days=6)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, cycle_number=2)
    resp = await async_client.get("/reflections/due", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    due = resp.json()["due"]
    assert due is not None
    assert due["scope_key"] == "c2:w1"


# ── GET /reflections/current ─────────────────────────────────────────────

# Program day 9: the second week of the first stage, inside the first section.
_DAY_NINE_ELAPSED = 8
_DAY_NINE_SCOPES = [
    ("week", "c1:w2"),
    ("stage", "c1:s1"),
    ("section", "c1:x1"),
    ("course", "c1:course"),
]


async def _current(client: AsyncClient, headers: dict[str, str]) -> list[dict[str, object]]:
    """GET /reflections/current, asserting a 200, and return its scope list."""
    resp = await client.get("/reflections/current", headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text
    body = resp.json()
    assert set(body) == {"scopes"}
    scopes = body["scopes"]
    assert isinstance(scopes, list)
    return scopes


def _pairs(scopes: list[dict[str, object]]) -> list[tuple[object, object]]:
    """The (level, scope_key) pairs of a /current payload, in order."""
    return [(scope["level"], scope["scope_key"]) for scope in scopes]


@pytest.mark.asyncio
async def test_current_requires_auth(async_client: AsyncClient) -> None:
    """Unauthenticated callers get 401, exactly as ``/due`` does."""
    resp = await async_client.get("/reflections/current")
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_current_with_no_stage_progress_returns_no_scopes(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A user who has not started the program has nothing in progress."""
    headers, _user_id = await _signup(async_client, db_session)
    resp = await async_client.get("/reflections/current", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    assert resp.json() == {"scopes": []}


@pytest.mark.asyncio
async def test_current_on_an_early_week_day_returns_every_in_progress_scope(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Day 9 has a week, a stage, a section and the course open -- each windowed like /sources.

    The windows are compared as raw strings: the picker and the composer must
    name one period, not two derivations that happen to agree.
    """
    anchor = _now() - timedelta(days=_DAY_NINE_ELAPSED)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)

    scopes = await _current(async_client, headers)

    assert _pairs(scopes) == _DAY_NINE_SCOPES
    for scope in scopes:
        assert scope["existing_entry_id"] is None
        assert "user_id" not in scope
        sources = await async_client.get(
            "/reflections/sources",
            params={"level": str(scope["level"]), "scope_key": str(scope["scope_key"])},
            headers=headers,
        )
        assert sources.status_code == HTTPStatus.OK, sources.text
        assert scope["window_start"] == sources.json()["window_start"]
        assert scope["window_end"] == sources.json()["window_end"]


@pytest.mark.asyncio
async def test_current_in_stage_ten_names_no_section(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Clear Light belongs to no section, so the list carries none while it runs."""
    first_day_of_stage_ten = sum(STAGE_DURATIONS_DAYS[:-1])
    anchor = _now() - timedelta(days=first_day_of_stage_ten)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, current_stage=10)

    scopes = await _current(async_client, headers)

    assert [scope["level"] for scope in scopes] == ["week", "stage", "course"]
    assert scopes[1]["scope_key"] == "c1:s10"


@pytest.mark.asyncio
async def test_current_in_stage_five_names_the_second_section(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 5 is the middle stage of section 2."""
    first_day_of_stage_five = sum(STAGE_DURATIONS_DAYS[:4])
    anchor = _now() - timedelta(days=first_day_of_stage_five)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, current_stage=5)

    pairs = dict(_pairs(await _current(async_client, headers)))

    assert pairs["stage"] == "c1:s5"
    assert pairs["section"] == "c1:x2"


@pytest.mark.asyncio
async def test_current_past_the_program_end_leaves_only_the_course(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """After day 252 only the course is still open, so a late Course Review stays writable."""
    anchor = _now() - timedelta(days=TOTAL_PROGRAM_DAYS)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, current_stage=10)

    scopes = await _current(async_client, headers)

    assert _pairs(scopes) == [("course", "c1:course")]


@pytest.mark.asyncio
async def test_current_scope_keys_carry_the_cycle_prefix(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A second-cycle user's in-progress scopes are ``c2:`` keys."""
    anchor = _now() - timedelta(days=_DAY_NINE_ELAPSED)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor, cycle_number=2)

    scopes = await _current(async_client, headers)

    assert _pairs(scopes) == [
        (level, key.replace("c1:", "c2:", 1)) for level, key in _DAY_NINE_SCOPES
    ]


@pytest.mark.asyncio
async def test_current_existing_entry_id_tracks_a_live_review_until_soft_delete(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A draft review claims its scope, so does a finished one, and deleting it frees it."""
    anchor = _now() - timedelta(days=_DAY_NINE_ELAPSED)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    review = await _seed_entry(
        db_session,
        user_id,
        "Week two, begun early.",
        status=EntryStatus.DRAFT,
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        reflection_level="week",
        reflection_scope_key="c1:w2",
    )

    def _ids(scopes: list[dict[str, object]]) -> dict[object, object]:
        return {scope["scope_key"]: scope["existing_entry_id"] for scope in scopes}

    draft = _ids(await _current(async_client, headers))
    assert draft == {"c1:w2": review.id, "c1:s1": None, "c1:x1": None, "c1:course": None}

    review.status = EntryStatus.FINISHED
    db_session.add(review)
    await db_session.commit()
    assert _ids(await _current(async_client, headers))["c1:w2"] == review.id

    review.deleted_at = _now()
    db_session.add(review)
    await db_session.commit()
    assert _ids(await _current(async_client, headers))["c1:w2"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize(("level", "scope_key"), [("week", "c1:w2"), ("section", "c1:x1")])
async def test_sources_serves_a_scope_that_is_still_in_progress(
    async_client: AsyncClient, db_session: AsyncSession, level: str, scope_key: str
) -> None:
    """An early review reads the entries written so far -- never a 404 or 403.

    Verify-only for #2867: a scope that has begun but not closed passes the
    unlock guard, and its feed is simply what exists so far.
    """
    now = _now()
    anchor = now - timedelta(days=_DAY_NINE_ELAPSED)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    await _seed_entry(db_session, user_id, "Today, mid-week.", timestamp=now)

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": level, "scope_key": scope_key},
        headers=headers,
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert [item["body"] for item in resp.json()["items"]] == ["Today, mid-week."]


# ── GET /reflections/sources ─────────────────────────────────────────────


@pytest.mark.asyncio
async def test_sources_requires_auth(async_client: AsyncClient) -> None:
    """Unauthenticated callers get 401."""
    resp = await async_client.get(
        "/reflections/sources", params={"level": "week", "scope_key": "c1:w1"}
    )
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
async def test_sources_malformed_scope_key_returns_422(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A scope key that fails the ``c{cycle}:{token}`` grammar is 422."""
    headers, _user_id = await _signup(async_client, db_session)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "garbage"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_sources_level_key_mismatch_returns_422(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A stage-level request against a week-token key is rejected."""
    headers, _user_id = await _signup(async_client, db_session)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c1:w5"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_sources_out_of_range_index_returns_422(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 11 doesn't exist (curriculum has 10 stages), so it's 422."""
    headers, _user_id = await _signup(async_client, db_session)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c1:s11"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_sources_locked_future_scope_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Stage 2 (weeks 4-6) is locked for a user still in week 1."""
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=now)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c1:s2"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert resp.json()["detail"] == "scope_locked"


@pytest.mark.asyncio
async def test_sources_locked_future_cycle_scope_returns_403(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A cycle the caller has not reached stays locked exactly as it always was.

    Retaining past-cycle anchors (#2894) relaxes the unlock guard for cycles the
    user has COMPLETED. The relaxation must not leak the other way: ``c2:s2``
    for a cycle-1 user in week 1 is still a scope nobody has lived through, and
    silently turning a 403 into a 200 on an access-control surface would be a
    behaviour change nothing asked for.
    """
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=now, cycle_number=1)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c2:s2"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert resp.json()["detail"] == "scope_locked"


def _recorded_window_stub(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Replace the router's data layer with one that serves ANY cycle, and record calls.

    The stub answers every cycle with a RECORDED, open-ended window, so a
    scope the guard lets through would be served material. A 403 under this
    stub can therefore only come from the unlock guard itself, never from
    ``resolve_cycle_window``'s ``UNSTARTED`` / ``NO_PROGRAM`` fallbacks
    (issue #2907). Returns the list of cycles the data layer was asked for.
    """
    calls: list[int] = []

    def _stub(
        progress: StageProgress | None, cycle: int
    ) -> tuple[CycleWindow | None, CycleAnchorStatus]:
        del progress
        calls.append(cycle)
        window = CycleWindow(cycle_number=cycle, started_at=_now(), ended_at=None)
        return window, CycleAnchorStatus.RECORDED

    monkeypatch.setattr("routers.reflections.resolve_cycle_window", _stub)
    return calls


@pytest.mark.asyncio
async def test_sources_future_cycle_low_week_scope_is_refused_by_the_guard(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``c2:w1`` for a cycle-1 user in week 1 is refused before the data layer runs.

    Its first week (1) is one the caller's calendar HAS reached, so only a
    cycle check can refuse it. The data layer is stubbed to serve any cycle,
    proving the refusal does not lean on it (issue #2907).
    """
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=now, cycle_number=1)
    calls = _recorded_window_stub(monkeypatch)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c2:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert resp.json()["detail"] == "scope_locked"
    assert calls == []


@pytest.mark.asyncio
async def test_sources_future_cycle_scope_without_progress_is_refused_by_the_guard(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A user with no StageProgress row has entered only cycle 1, so ``c2:w1`` is locked.

    Without a row the week gate sits at week 1, which ``c2:w1`` satisfies; the
    cycle check must refuse it rather than the ``NO_PROGRAM`` fallback.
    """
    headers, _ = await _signup(async_client, db_session)
    calls = _recorded_window_stub(monkeypatch)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c2:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.FORBIDDEN
    assert resp.json()["detail"] == "scope_locked"
    assert calls == []


@pytest.mark.asyncio
async def test_sources_first_cycle_scope_without_progress_serves_no_program(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The cycle check must not over-refuse: ``c1:w1`` with no progress row is still served.

    Cycle 1 is the one cycle an unstarted user has entered, so the scope passes
    the guard and the data layer explains the empty feed as ``no_program``.
    """
    headers, _ = await _signup(async_client, db_session)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["anchor_status"] == "no_program"


@pytest.mark.asyncio
async def test_sources_current_cycle_scope_still_reaches_the_data_layer(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The caller's own cycle passes the guard and reaches the (stubbed) data layer.

    This is both the over-refusal control for the cycle check and the proof
    that :func:`_recorded_window_stub` patches the binding the router really
    calls -- without it, the ``calls == []`` assertions above could pass
    vacuously against a dead patch target.
    """
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=now, cycle_number=1)
    calls = _recorded_window_stub(monkeypatch)
    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["anchor_status"] == "recorded"
    assert calls == [1]


@pytest.mark.asyncio
async def test_due_is_unchanged_by_per_cycle_anchors(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``GET /reflections/due`` still asks only where the user is NOW.

    What comes due is a question about the CURRENT cycle, whose anchor #2894
    leaves untouched. Seeding retained anchors for earlier cycles must therefore
    change the payload in no way at all — asserted on the whole payload, so a
    later refactor that resolved a past cycle's anchor here would be caught.
    """
    # Day 7 of a program week is when a reflection comes due.
    anchor = _now() - timedelta(days=_DAYS_PER_WEEK - 1)
    cycle_one_anchor = anchor - timedelta(days=400)
    bare_headers, bare_id = await _signup(async_client, db_session, "due_bare")
    await _seed_progress(db_session, bare_id, anchor=anchor, cycle_number=2)
    rich_headers, rich_id = await _signup(async_client, db_session, "due_rich")
    await _seed_looped_progress(
        db_session,
        rich_id,
        anchor=anchor,
        cycle_number=2,
        past_cycle_anchors=[cycle_one_anchor.isoformat()],
    )

    bare = await async_client.get("/reflections/due", headers=bare_headers)
    rich = await async_client.get("/reflections/due", headers=rich_headers)

    assert bare.status_code == HTTPStatus.OK
    assert rich.status_code == HTTPStatus.OK
    assert rich.json() == bare.json()
    # And the seeding was not vacuous: something really was due for both.
    assert bare.json()["due"] is not None


@pytest.mark.asyncio
async def test_sources_week_scope_returns_daily_entries_chronologically(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A week's sources are that week's finished daily entries, oldest first."""
    now = _now()
    anchor = now - timedelta(days=8)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    await _seed_entry(
        db_session, user_id, "Second day's thoughts", timestamp=anchor + timedelta(days=2)
    )
    await _seed_entry(
        db_session, user_id, "First day's thoughts", timestamp=anchor + timedelta(days=1)
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    items = resp.json()["items"]
    assert [item["body"] for item in items] == ["First day's thoughts", "Second day's thoughts"]
    assert all(item["kind"] == "entry" for item in items)
    assert all(item["reflection_level"] is None for item in items)


@pytest.mark.asyncio
async def test_sources_excludes_bot_deleted_foreign_and_out_of_window_entries(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bot, soft-deleted, foreign, and out-of-window entries never appear.

    Each exclusion is paired with a control the feed MUST keep, at the same
    instant where that matters: an assertion that the feed is empty passes for
    any reason at all, including a query that returns nothing, which is how the
    window predicates went unguarded for so long.
    """
    now = _now()
    anchor = now - timedelta(days=8)
    headers, user_id = await _signup(async_client, db_session)
    _other_headers, other_id = await _signup(async_client, db_session, username="bob")
    await _seed_progress(db_session, user_id, anchor=anchor)

    await _seed_entry(
        db_session, user_id, "Kept body", timestamp=anchor + timedelta(days=1, hours=1)
    )
    await _seed_entry(
        db_session, user_id, "Bot reply", sender="bot", timestamp=anchor + timedelta(days=1)
    )
    deleted = await _seed_entry(
        db_session, user_id, "Deleted body", timestamp=anchor + timedelta(days=1)
    )
    deleted.deleted_at = _now()
    db_session.add(deleted)
    await db_session.commit()
    await _seed_entry(
        db_session, other_id, "Someone else's body", timestamp=anchor + timedelta(days=1)
    )
    await _seed_entry(
        db_session, user_id, "Outside the window", timestamp=anchor + timedelta(days=30)
    )
    await _seed_entry(
        db_session, user_id, "Before the program began", timestamp=anchor - timedelta(days=2)
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert [item["body"] for item in resp.json()["items"]] == ["Kept body"]


@pytest.mark.asyncio
async def test_sources_excludes_draft_status_entries(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A draft (unfinished) entry inside the window is not yet a source.

    Paired with a finished control at the same hour so "excluded" can never be
    satisfied by "the query returned nothing".
    """
    now = _now()
    anchor = now - timedelta(days=8)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    await _seed_entry(
        db_session,
        user_id,
        "Still drafting",
        status=EntryStatus.DRAFT,
        timestamp=anchor + timedelta(days=1),
    )
    await _seed_entry(
        db_session, user_id, "Finished alongside it", timestamp=anchor + timedelta(days=1)
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    assert [item["body"] for item in resp.json()["items"]] == ["Finished alongside it"]


@pytest.mark.asyncio
async def test_sources_stage_scope_decomposes_with_week_reflection_standing_in(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A completed week-1 reflection stands in for week 1 within a stage scope.

    Weeks 2 and 3 (no reflection yet) decompose to their raw daily entries.
    """
    now = _now()
    anchor = now - timedelta(days=30)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    await _seed_entry(
        db_session,
        user_id,
        "Week one summary",
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        reflection_level="week",
        reflection_scope_key="c1:w1",
        timestamp=anchor + timedelta(days=6),
    )
    await _seed_entry(db_session, user_id, "Week two daily", timestamp=anchor + timedelta(days=8))
    await _seed_entry(
        db_session, user_id, "Week three daily", timestamp=anchor + timedelta(days=15)
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c1:s1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    items = resp.json()["items"]
    assert len(items) == 3
    assert items[0]["kind"] == "reflection"
    assert items[0]["reflection_level"] == "week"
    assert items[0]["body"] == "Week one summary"
    assert items[1]["kind"] == "entry"
    assert items[1]["body"] == "Week two daily"
    assert items[2]["kind"] == "entry"
    assert items[2]["body"] == "Week three daily"


@pytest.mark.asyncio
async def test_sources_composing_reflection_excluded_from_its_own_sources(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A reflection whose scope equals the requested scope never stands in for itself."""
    now = _now()
    anchor = now - timedelta(days=30)
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=anchor)
    self_reflection = await _seed_entry(
        db_session,
        user_id,
        "This is the stage-1 reflection itself",
        tag=JournalTag.HIERARCHICAL_REFLECTION,
        reflection_level="stage",
        reflection_scope_key="c1:s1",
        timestamp=anchor + timedelta(days=20),
    )
    await _seed_entry(db_session, user_id, "Week one daily", timestamp=anchor + timedelta(days=1))
    await _seed_entry(db_session, user_id, "Week two daily", timestamp=anchor + timedelta(days=8))
    await _seed_entry(
        db_session, user_id, "Week three daily", timestamp=anchor + timedelta(days=15)
    )

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "stage", "scope_key": "c1:s1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    items = resp.json()["items"]
    ids = {item["id"] for item in items}
    assert self_reflection.id not in ids
    assert [item["body"] for item in items] == [
        "Week one daily",
        "Week two daily",
        "Week three daily",
    ]
    assert all(item["kind"] == "entry" for item in items)


@pytest.mark.asyncio
async def test_sources_include_promoted_quotes_ordered_with_pending_flag(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A source entry's promoted_quotes are ordered by anchor_start with correct pending flags.

    Another user's quote on the same source entry id must never leak in.
    """
    now = _now()
    anchor = now - timedelta(days=8)
    headers, user_id = await _signup(async_client, db_session)
    _other_headers, other_id = await _signup(async_client, db_session, username="bob")
    await _seed_progress(db_session, user_id, anchor=anchor)
    entry = await _seed_entry(
        db_session,
        user_id,
        "Grateful for today and for tomorrow",
        timestamp=anchor + timedelta(days=1),
    )
    target = await _seed_entry(
        db_session, user_id, "Target entry for inclusion", timestamp=anchor + timedelta(days=1)
    )

    pending_quote = PromotedQuote(
        user_id=user_id,
        source_entry_id=entry.id,
        anchor_start=10,
        anchor_end=18,
        anchor_text=entry.message[10:18],
        included_in_entry_id=None,
    )
    included_quote = PromotedQuote(
        user_id=user_id,
        source_entry_id=entry.id,
        anchor_start=0,
        anchor_end=9,
        anchor_text=entry.message[0:9],
        included_in_entry_id=target.id,
    )
    foreign_quote = PromotedQuote(
        user_id=other_id,
        source_entry_id=entry.id,
        anchor_start=20,
        anchor_end=27,
        anchor_text=entry.message[20:27],
        included_in_entry_id=None,
    )
    db_session.add_all([pending_quote, included_quote, foreign_quote])
    await db_session.commit()

    resp = await async_client.get(
        "/reflections/sources",
        params={"level": "week", "scope_key": "c1:w1"},
        headers=headers,
    )
    assert resp.status_code == HTTPStatus.OK
    items = resp.json()["items"]
    assert len(items) == 1
    quotes = items[0]["promoted_quotes"]
    assert len(quotes) == 2
    assert quotes[0]["anchor_start"] == 0
    assert quotes[0]["anchor_text"] == entry.message[0:9]
    assert quotes[0]["pending"] is False
    assert quotes[1]["anchor_start"] == 10
    assert quotes[1]["anchor_text"] == entry.message[10:18]
    assert quotes[1]["pending"] is True
    assert foreign_quote.id not in {q["id"] for q in quotes}


@pytest.mark.asyncio
async def test_sources_never_offers_a_quote_of_intimate_text(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The composer is offered no quote of an Intimate source to fold (#3059, owner decision R5-2).

    The Personal entry beside it shows the same feed does offer a quote when it may.
    The Intimate entry is still the writer's own reading: only its quote is held back.
    """
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    await _seed_progress(db_session, user_id, anchor=now - timedelta(days=_DAY_NINE_ELAPSED))
    intimate = await _seed_entry(
        db_session, user_id, "Kept close.", timestamp=now, classification="intimate"
    )
    personal = await _seed_entry(db_session, user_id, "Said aloud.", timestamp=now)
    for entry in (intimate, personal):
        db_session.add(
            PromotedQuote(
                user_id=user_id,
                source_entry_id=entry.id,
                anchor_start=0,
                anchor_end=4,
                anchor_text=entry.message[:4],
            )
        )
    await db_session.commit()

    resp = await async_client.get(
        "/reflections/sources", params={"level": "week", "scope_key": "c1:w2"}, headers=headers
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    offered = {item["id"]: item["promoted_quotes"] for item in resp.json()["items"]}
    assert offered[intimate.id] == []
    assert [quote["anchor_text"] for quote in offered[personal.id]] == ["Said"]


# ── GET /reflections/sources: Course and letter quotes (#3657) ──────────


async def _sources(
    client: AsyncClient, headers: dict[str, str], scope_key: str = "c1:w1"
) -> dict[str, Any]:
    resp = await client.get(
        "/reflections/sources", params={"level": "week", "scope_key": scope_key}, headers=headers
    )
    assert resp.status_code == HTTPStatus.OK, resp.text
    body: dict[str, Any] = resp.json()
    return body


async def _seed_chapter(db_session: AsyncSession, title: str) -> StageContent:
    """A published Course chapter, so a Course quote can name its live title."""
    stage = CourseStage(
        title="Red",
        subtitle="Self-Love",
        stage_number=3,
        overview_url="https://example.com/red",
        category="test",
        aspect="test-aspect",
        spiral_dynamics_color="red",
        growing_up_stage="magic",
        divine_gender_polarity="masculine",
        relationship_to_free_will="active",
        free_will_description="Self-Love",
    )
    db_session.add(stage)
    await db_session.commit()
    chapter = StageContent(
        course_stage_id=int(stage.id or 0),
        title=title,
        content_type="chapter",
        release_day=0,
        url="content://red-1",
    )
    db_session.add(chapter)
    await db_session.commit()
    await db_session.refresh(chapter)
    return chapter


@pytest.mark.asyncio
async def test_sources_offers_course_and_letter_quotes_promoted_inside_the_window(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """A reading quote waits in the review whose half-open window holds its ``created_at``.

    Each edge has its control: promoted at ``window_start`` is in, a microsecond
    earlier is out; a microsecond before ``window_end`` is in, at it is out. An
    entry quote still rides inside its own source item, and another writer's
    quote is never offered.
    """
    now = _now()
    anchor = now - timedelta(days=8)
    headers, user_id = await _signup(async_client, db_session)
    _, other_id = await _signup(async_client, db_session, username="bob")
    await _seed_progress(db_session, user_id, anchor=anchor)
    window = await _sources(async_client, headers)
    start, end = _aware(window["window_start"]), _aware(window["window_end"])
    tick = timedelta(microseconds=1)
    chapter = await _seed_chapter(db_session, "The Red chapter")
    answered = await _seed_entry(
        db_session, user_id, "A page the letter answered.", title="Answered", timestamp=start
    )
    note = await seed_letter_note(db_session, user_id=user_id, entry=answered)
    review = await _seed_entry(db_session, user_id, "A review elsewhere.", timestamp=end)
    at_start = await seed_course_quote(
        db_session, user_id=user_id, text="first light", created_at=start
    )
    lettered = await seed_letter_quote(
        db_session, user_id=user_id, note=note, created_at=start + timedelta(days=2)
    )
    folded = await seed_course_quote(
        db_session,
        user_id=user_id,
        text="last light",
        source_content_id=chapter.id,
        included_in_entry_id=review.id,
        created_at=end - tick,
    )
    await seed_course_quote(db_session, user_id=user_id, created_at=start - tick)
    await seed_course_quote(db_session, user_id=user_id, created_at=end)
    await seed_course_quote(db_session, user_id=other_id, created_at=start + timedelta(days=1))
    db_session.add(
        PromotedQuote(
            user_id=user_id,
            source_entry_id=answered.id,
            anchor_start=0,
            anchor_end=6,
            anchor_text="A page",
            created_at=start + timedelta(days=1),
        )
    )
    await db_session.commit()

    # Only this call's records: the window probe above may have logged too.
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="routers.reflections"):
        body = await _sources(async_client, headers)

    reading = body["reading_quotes"]
    assert [quote["id"] for quote in reading] == [at_start.id, lettered.id, folded.id]
    resolved = [r for r in caplog.records if r.getMessage() == "sources_resolved"]
    assert [getattr(r, "reading_quote_count", None) for r in resolved] == [len(reading)]
    assert LETTER_LINE not in "\n".join(str(r.__dict__) for r in caplog.records)
    assert reading[0] == {
        "id": at_start.id,
        "source_kind": "course",
        "source_title": CHAPTER_TITLE,
        "anchor_start": 0,
        "anchor_end": len("first light"),
        "anchor_text": "first light",
        "pending": True,
        "created_at": reading[0]["created_at"],
    }
    assert _aware(reading[0]["created_at"]) == start
    assert reading[1]["source_kind"] == "letter"
    assert reading[1]["source_title"] == "Answered"
    assert reading[1]["anchor_text"] == LETTER_LINE
    assert reading[2]["source_title"] == "The Red chapter"
    assert reading[2]["pending"] is False
    assert [len(item["promoted_quotes"]) for item in body["items"]] == [1]


@pytest.mark.asyncio
async def test_sources_never_offers_a_letter_quote_its_entry_does_not_vouch_for(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A letter is offered only as the entry it answered allows (#3059, owner decision R5-2).

    Intimate, deleted, and another account's entries each hold their letter's
    quote back, as does a quote of a letter line that its entry holds from a
    restricted fold. The Personal entry beside them is the control.
    """
    now = _now()
    headers, user_id = await _signup(async_client, db_session)
    _, other_id = await _signup(async_client, db_session, username="bob")
    await _seed_progress(db_session, user_id, anchor=now - timedelta(days=_DAY_NINE_ELAPSED))
    personal = await _seed_entry(db_session, user_id, "Said aloud.", timestamp=now)
    intimate = await _seed_entry(
        db_session, user_id, "Kept close.", timestamp=now, classification="intimate"
    )
    deleted = await _seed_entry(db_session, user_id, "Taken back.", timestamp=now)
    foreign = await _seed_entry(db_session, other_id, "Not mine.", timestamp=now)
    chain = await seed_folded_lineage(db_session, user_id=user_id)
    holder = await db_session.get(JournalEntry, chain.review_id)
    assert holder is not None
    offered = []
    for entry in (personal, intimate, deleted, foreign, holder):
        note = await seed_letter_note(db_session, user_id=user_id, entry=entry)
        offered.append(await seed_letter_quote(db_session, user_id=user_id, note=note))
    carrying = await seed_letter_quote(
        db_session, user_id=user_id, note=note, text=f"you wrote {LINEAGE_SENTINEL}"
    )
    deleted.deleted_at = _now()
    db_session.add(deleted)
    await db_session.commit()

    body = await _sources(async_client, headers, "c1:w2")

    ids = [quote["id"] for quote in body["reading_quotes"]]
    assert ids == [offered[0].id, offered[4].id]
    assert carrying.id not in ids


@pytest.mark.asyncio
async def test_sources_offers_no_reading_quotes_without_a_window(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """With no window drawn there is no week a quote could wait in, so none is offered."""
    headers, user_id = await _signup(async_client, db_session)
    await seed_course_quote(db_session, user_id=user_id)

    body = await _sources(async_client, headers)

    assert body["anchor_status"] == "no_program"
    assert body["window_start"] is None
    assert body["reading_quotes"] == []
