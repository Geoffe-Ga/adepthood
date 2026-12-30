"""Integration tests for :mod:`services.invitations` — invitation-signal generation.

These tests FAIL until both ``backend/src/services/invitations.py`` and
``backend/src/domain/invitations.py`` exist.  That is the correct RED state.

Pinned service contract:
  generate_invitation_signals(session, user_id, user_timezone="UTC", vault_client=None, *, enabled)
      -> list[InvitationSignal]

The function gathers readiness aggregates, calls the pure domain fn, deduplicates
against ALL existing InvitationSignal rows (dismissed or live), inserts survivors,
and returns only the newly inserted rows.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from conftest import test_engine
from domain.constants import TOTAL_STAGES
from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapability,
    HandshakeResult,
    VaultClassification,
    VaultIngestRequest,
    VaultIngestResult,
    VaultReflection,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
    VaultWheelAspect,
    VaultWheelBalance,
)
from domain.dates import now_in_tz, to_user_date_bucket
from domain.depth_preferences import ALL_RINGS, DepthRing
from domain.invitations import HIGH_ENGAGEMENT_ACTIVE_DAYS, SUSTAINED_PRACTICE_WEEKS
from domain.practice_insights import PracticeInsights
from domain.practice_insights import build_insights as _real_build_insights
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.invitation_signal import InvitationSignal
from models.journal_entry import JournalEntry
from models.practice import Practice
from models.practice_session import PracticeSession
from models.user import User
from models.user_practice import UserPractice
from services.invitations import _gather_aggregates, generate_invitation_signals
from tests.vault_client_doubles import NoPipelineVaultDouble

# ---------------------------------------------------------------------------
# Shared fixture helpers
# ---------------------------------------------------------------------------

# The readiness gather issues a fixed SELECT budget, independent of habit count:
# one for habit streaks, one for practice sessions, and four for the
# cross-feature active-days window (goal completions, practice sessions,
# journal entries, the Return's metta sits).  A per-habit N+1 would push this
# to 6 + N.
_EXPECTED_GATHER_SELECTS = 6

_SUSTAINED_STREAK = 21  # mirrors SUSTAINED_HABIT_STREAK_DAYS
_SUSTAINED_WEEKS = 4  # mirrors SUSTAINED_PRACTICE_WEEKS
_ENGAGEMENT_WINDOW_DAYS = 30  # mirrors ENGAGEMENT_WINDOW_DAYS
_HIGH_ENGAGEMENT_DAYS = HIGH_ENGAGEMENT_ACTIVE_DAYS
_SESSIONS_PER_SUSTAINED_WEEK = 4  # the practice cadence target per week
_LA_TZ = "America/Los_Angeles"


async def _make_user(session: AsyncSession, email: str = "inv@example.com") -> int:
    """Insert a User row and return its id."""
    user = User(email=email, password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.commit()
    await session.refresh(user)
    assert user.id is not None
    return user.id


async def _make_habit_with_streak(
    session: AsyncSession,
    user_id: int,
    streak_days: int,
    *,
    name: str = "Meditate",
) -> int:
    """Seed a Habit with ``streak`` field set and the matching GoalCompletion rows.

    Also sets ``Habit.streak`` directly so any service path that reads the
    denormalized counter sees the right value.
    """
    habit = Habit(
        name=name,
        icon="flame",
        start_date=datetime.now(UTC).date() - timedelta(days=streak_days),
        stage="1",
        streak=streak_days,
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    assert habit.id is not None

    goal = Goal(
        habit_id=habit.id,
        title="Daily sit",
        tier="clear",
        target=1.0,
        target_unit="minutes",
        frequency=1.0,
        frequency_unit="per_day",
    )
    session.add(goal)
    await session.commit()
    await session.refresh(goal)
    assert goal.id is not None

    now = datetime.now(UTC)
    for days_ago in range(streak_days):
        session.add(
            GoalCompletion(
                goal_id=goal.id,
                user_id=user_id,
                completed_units=goal.target,
                timestamp=now - timedelta(days=days_ago),
            )
        )
    await session.commit()
    return habit.id


async def _make_practice_with_sessions(
    session: AsyncSession,
    user_id: int,
    *,
    weeks: int,
    name: str = "Morning sit",
) -> int:
    """Seed Practice + UserPractice + PracticeSession rows sufficient for ``weeks`` weeks."""
    practice = Practice(
        stage_number=1,
        name=name,
        description="x",
        instructions="x",
        default_duration_minutes=10.0,
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": 10},
    )
    session.add(practice)
    await session.commit()
    await session.refresh(practice)
    assert practice.id is not None

    start = datetime.now(UTC).date() - timedelta(weeks=weeks)
    up = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=1,
        start_date=start,
    )
    session.add(up)
    await session.commit()
    await session.refresh(up)
    assert up.id is not None

    # Four sessions per week spread evenly to satisfy any "active per week" check.
    now = datetime.now(UTC)
    for week in range(weeks):
        for day_offset in (0, 2, 4, 6):
            session.add(
                PracticeSession(
                    user_id=user_id,
                    user_practice_id=up.id,
                    duration_minutes=10.0,
                    timestamp=now - timedelta(weeks=week, days=day_offset),
                )
            )
    await session.commit()
    return practice.id


# ---------------------------------------------------------------------------
# SELECT-count helper (mirrors test_completion_candidates.py pattern)
# ---------------------------------------------------------------------------


@contextmanager
def _count_selects() -> Iterator[list[str]]:
    """Count SELECT statements run against the shared test engine."""
    counter: list[str] = []

    def _before(
        _conn: object,
        _cursor: object,
        statement: str,
        _params: object,
        _context: object,
        _executemany: bool,
    ) -> None:
        if statement.lstrip().upper().startswith("SELECT"):
            counter.append(statement)

    sync_engine = test_engine.sync_engine
    event.listen(sync_engine, "before_cursor_execute", _before)
    try:
        yield counter
    finally:
        event.remove(sync_engine, "before_cursor_execute", _before)


# ---------------------------------------------------------------------------
# Helpers for asserting persisted rows
# ---------------------------------------------------------------------------


async def _signals_for(session: AsyncSession, user_id: int) -> list[InvitationSignal]:
    """Return all InvitationSignal rows for user_id (dismissed or live)."""
    result = await session.execute(
        select(InvitationSignal).where(col(InvitationSignal.user_id) == user_id)
    )
    return list(result.scalars().all())


# ---------------------------------------------------------------------------
# 8. Persists new row when signal is triggered
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_generates_and_persists_habit_consistency_signal(
    db_session: AsyncSession,
) -> None:
    """A habit streak at threshold causes one InvitationSignal row to be inserted."""
    user_id = await _make_user(db_session)
    habit_id = await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)

    returned = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    assert len(returned) == 1
    assert returned[0].target_type == "habit"
    assert returned[0].target_id == habit_id
    assert returned[0].kind == "consistency"

    # Row must be persisted — verify via an independent query using col().
    persisted = await _signals_for(db_session, user_id)
    assert len(persisted) == 1
    assert persisted[0].id is not None
    assert persisted[0].target_type == "habit"
    assert persisted[0].target_id == habit_id
    assert persisted[0].kind == "consistency"
    assert persisted[0].dismissed_at is None


# ---------------------------------------------------------------------------
# 9. Idempotent: second run inserts nothing, returns empty
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_second_call_is_idempotent_and_returns_empty(
    db_session: AsyncSession,
) -> None:
    """Running generate_invitation_signals twice inserts the row exactly once."""
    user_id = await _make_user(db_session)
    await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)

    first = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)
    second = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    assert len(first) == 1
    assert second == []

    # Still exactly one row in the DB after two calls.
    persisted = await _signals_for(db_session, user_id)
    assert len(persisted) == 1


# ---------------------------------------------------------------------------
# 10. Dismissed row blocks regeneration (core acceptance criterion)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dismissed_signal_is_never_regenerated(
    db_session: AsyncSession,
) -> None:
    """A dismissed row blocks re-creation — the dedup covers live AND dismissed rows."""
    user_id = await _make_user(db_session)
    habit_id = await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)

    # First call creates the row.
    first_batch = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)
    assert len(first_batch) == 1
    row = first_batch[0]
    assert row.id is not None

    # Dismiss the row (simulate user declining).
    row.dismissed_at = datetime.now(UTC)
    db_session.add(row)
    await db_session.commit()

    # Verify it is dismissed via col() query.
    dismissed_rows = await db_session.execute(
        select(InvitationSignal).where(
            col(InvitationSignal.user_id) == user_id,
            col(InvitationSignal.target_id) == habit_id,
            col(InvitationSignal.kind) == "consistency",
        )
    )
    dismissed_signal = dismissed_rows.scalars().one()
    assert dismissed_signal.dismissed_at is not None

    # Second call must return nothing and must not create a duplicate.
    second_batch = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)
    assert second_batch == []

    all_rows = await _signals_for(db_session, user_id)
    assert len(all_rows) == 1  # the dismissed row, not a new one
    assert all_rows[0].id == row.id


# ---------------------------------------------------------------------------
# 11. Null-target dedup: embodied_community not duplicated across runs
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_null_target_embodied_community_not_duplicated(
    db_session: AsyncSession,
) -> None:
    """The null-target partial index dedups embodied_community across runs."""
    # Seed a pre-existing row directly so we can test the dedup path in isolation.
    user_id = await _make_user(db_session)
    existing = InvitationSignal(
        user_id=user_id,
        target_type="embodied_community",
        target_id=None,
        kind="readiness",
    )
    db_session.add(existing)
    await db_session.commit()
    await db_session.refresh(existing)
    assert existing.id is not None

    # Now seed data that would normally generate the same signal.
    now = datetime.now(UTC)
    for day_offset in range(25):
        db_session.add(
            JournalEntry(
                message=f"Entry {day_offset}",
                sender="user",
                user_id=user_id,
                timestamp=now - timedelta(days=day_offset),
            )
        )
    await db_session.commit()

    result = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    # Dedup must block a second embodied_community row.
    assert not any(r.target_type == "embodied_community" for r in result)

    all_rows = await _signals_for(db_session, user_id)
    community_rows = [r for r in all_rows if r.target_type == "embodied_community"]
    assert len(community_rows) == 1
    assert community_rows[0].id == existing.id


# ---------------------------------------------------------------------------
# 12. Below-threshold user → no rows inserted
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_below_threshold_user_produces_no_signals(
    db_session: AsyncSession,
) -> None:
    """A user with a streak of 1 generates no signals (silence-by-default)."""
    user_id = await _make_user(db_session)
    await _make_habit_with_streak(db_session, user_id, streak_days=1)

    result = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    assert result == []
    persisted = await _signals_for(db_session, user_id)
    assert persisted == []


# ---------------------------------------------------------------------------
# 13. Bounded query count — no N+1 over habits
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_gather_does_not_produce_n_plus_one_queries(
    db_session: AsyncSession,
) -> None:
    """The readiness gather issues a fixed SELECT count regardless of habit count.

    Pins the exact query budget (:data:`_EXPECTED_GATHER_SELECTS`) for both a
    one-habit and a five-habit user.  The gather is measured directly (rather
    than through the full ``generate_invitation_signals`` path, whose insert
    phase legitimately scales with the number of *candidates*) so the assertion
    isolates the read side: a per-habit ``SELECT`` reintroduced anywhere in the
    gather pushes the five-habit count to ``5 + N`` and fails the equality,
    where the old ``<= +2`` tolerance silently swallowed it.
    """
    one_habit_user = await _make_user(db_session)
    await _make_habit_with_streak(
        db_session, one_habit_user, streak_days=_SUSTAINED_STREAK, name="Solo"
    )
    with _count_selects() as one_habit_selects:
        await _gather_aggregates(db_session, one_habit_user, "UTC")

    many_habit_user = await _make_user(db_session, "inv2@example.com")
    for name in ("A", "B", "C", "D", "E"):
        await _make_habit_with_streak(
            db_session, many_habit_user, streak_days=_SUSTAINED_STREAK, name=name
        )
    with _count_selects() as many_habit_selects:
        await _gather_aggregates(db_session, many_habit_user, "UTC")

    assert len(one_habit_selects) == _EXPECTED_GATHER_SELECTS, (
        f"gather query budget drifted: one-habit run used {len(one_habit_selects)} "
        f"SELECTs, expected {_EXPECTED_GATHER_SELECTS}"
    )
    assert len(many_habit_selects) == _EXPECTED_GATHER_SELECTS, (
        f"N+1 over habits: five-habit run used {len(many_habit_selects)} SELECTs, "
        f"expected the same {_EXPECTED_GATHER_SELECTS} as the one-habit run"
    )


# ---------------------------------------------------------------------------
# 14. Non-UTC timezone: the active-days window boundary must be a true instant
# ---------------------------------------------------------------------------


async def _seed_journal_days(
    session: AsyncSession, user_id: int, timestamps: list[datetime]
) -> None:
    """Seed one JournalEntry per supplied timestamp (a cross-feature activity row)."""
    for index, ts in enumerate(timestamps):
        session.add(
            JournalEntry(
                message=f"Entry {index}",
                sender="user",
                user_id=user_id,
                timestamp=ts,
            )
        )
    await session.commit()


@pytest.mark.asyncio
async def test_active_days_window_boundary_uses_utc_instant_under_non_utc_tz(
    db_session: AsyncSession,
) -> None:
    """The 30-day window boundary must compare instants, not the user's wall-clock offset.

    ``America/Los_Angeles`` runs at ``-07:00``/``-08:00``.  SQLite stores the
    activity timestamps as ``+00:00`` ISO strings and compares them *lexically*,
    blind to the offset suffix, so a boundary carrying the user's offset skews the
    window edge by that offset.  Here we seed exactly 24 distinct in-window local
    days (below the 25-day threshold) plus one activity that is genuinely *outside*
    the true UTC 30-day window but sits within one LA offset of the edge.  A
    user-offset boundary wrongly pulls that stale row in — lifting the distinct-day
    count to 25 and fabricating an ``embodied_community`` candidate.  The
    UTC-normalized boundary excludes it, so the count stays 24 and no signal is
    emitted.
    """
    user_id = await _make_user(db_session)
    now_la = now_in_tz(_LA_TZ)

    # 24 distinct in-window local days: comfortably inside the true UTC window
    # (each anchored at local noon so day-bucketing is unambiguous).
    in_window: list[datetime] = []
    for days_ago in range(1, 25):
        local_day = (now_la - timedelta(days=days_ago)).replace(
            hour=12, minute=0, second=0, microsecond=0
        )
        in_window.append(local_day.astimezone(UTC))

    # One activity 3 hours older than the true 30-day cutoff: excluded by a UTC
    # instant boundary, but wrongly included by the LA-offset (buggy) boundary,
    # which is over-inclusive at the trailing edge by the zone offset.
    stale = now_la - timedelta(days=_ENGAGEMENT_WINDOW_DAYS, hours=3)
    stale_utc = stale.astimezone(UTC)

    await _seed_journal_days(db_session, user_id, [*in_window, stale_utc])

    # The 24 in-window rows must bucket to 24 distinct LA days, and the stale row
    # must fall on a distinct 25th LA day — otherwise the boundary flip can't move
    # the count across the threshold and the guard would not exercise the bug.
    in_window_days = {to_user_date_bucket(ts, _LA_TZ) for ts in in_window}
    assert len(in_window_days) == 24
    assert to_user_date_bucket(stale_utc, _LA_TZ) not in in_window_days

    result = await generate_invitation_signals(
        db_session, user_id, user_timezone=_LA_TZ, enabled=ALL_RINGS
    )

    # True UTC-instant window counts 24 active days (< 25) → no community signal.
    assert not any(r.target_type == "embodied_community" for r in result)
    persisted = await _signals_for(db_session, user_id)
    assert not any(r.target_type == "embodied_community" for r in persisted)


# ---------------------------------------------------------------------------
# 15. Pinning: an exact-threshold streak still yields the mastery candidate
#     once the practice-session gather is bounded to a lower time window.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_practice_streak_at_exact_threshold_yields_mastery_candidate(
    db_session: AsyncSession,
) -> None:
    """A practice held for exactly SUSTAINED_PRACTICE_WEEKS weeks yields a mastery signal.

    Pins the happy path so a bounded fetch of the practice-session gather
    cannot regress the ordinary case while it is being narrowed to a window.
    Sessions are anchored to calendar (Monday-start) weeks so each of the four
    required weeks reliably clears the cadence target regardless of the weekday
    the suite runs on.
    """
    user_id = await _make_user(db_session)
    practice = Practice(
        stage_number=1,
        name="Threshold sit",
        description="x",
        instructions="x",
        default_duration_minutes=10.0,
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": 10},
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)
    assert practice.id is not None

    now = datetime.now(UTC)
    current_monday = (now - timedelta(days=now.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    up = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=1,
        start_date=(current_monday - timedelta(weeks=_SUSTAINED_WEEKS - 1)).date(),
    )
    db_session.add(up)
    await db_session.commit()
    await db_session.refresh(up)
    assert up.id is not None

    for week in range(_SUSTAINED_WEEKS):
        week_monday = current_monday - timedelta(weeks=week)
        for day_offset in (0, 1, 2, 3):
            db_session.add(
                PracticeSession(
                    user_id=user_id,
                    user_practice_id=up.id,
                    duration_minutes=10.0,
                    timestamp=week_monday + timedelta(days=day_offset),
                )
            )
    await db_session.commit()

    result = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    mastery = [r for r in result if r.target_type == "practice"]
    assert len(mastery) == 1
    assert mastery[0].target_id == practice.id
    assert mastery[0].kind == "mastery"

    persisted = await _signals_for(db_session, user_id)
    persisted_mastery = [r for r in persisted if r.target_type == "practice"]
    assert len(persisted_mastery) == 1
    assert persisted_mastery[0].target_id == practice.id
    assert persisted_mastery[0].kind == "mastery"


# ---------------------------------------------------------------------------
# 16. Boundary no-undercount: the oldest of the four required weeks sits at
#     local Monday 00:00 under a non-UTC user timezone and must still count.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_practice_streak_oldest_week_at_local_midnight_still_counted_under_non_utc_tz(
    db_session: AsyncSession,
) -> None:
    """A 4-week practice streak survives a bounded fetch under a non-UTC user timezone.

    The oldest of the four required weeks is anchored at that week's local
    Monday 00:00 -- the earliest instant a bounded fetch must still include.
    A boundary derived from the user's wall-clock offset rather than the
    UTC-normalized instant (mirroring ``_gather_active_days``) risks shaving
    that week off the fetch and undercounting the streak.
    """
    user_id = await _make_user(db_session)
    practice = Practice(
        stage_number=1,
        name="Boundary sit",
        description="x",
        instructions="x",
        default_duration_minutes=10.0,
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": 10},
    )
    db_session.add(practice)
    await db_session.commit()
    await db_session.refresh(practice)
    assert practice.id is not None

    now_la = now_in_tz(_LA_TZ)
    current_monday_la = (now_la - timedelta(days=now_la.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0
    )

    up = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=1,
        start_date=(current_monday_la - timedelta(weeks=3)).date(),
    )
    db_session.add(up)
    await db_session.commit()
    await db_session.refresh(up)
    assert up.id is not None

    # Four sessions per week for the current week plus the three prior weeks;
    # the oldest week's sessions start exactly at its local Monday 00:00.
    for week in range(_SUSTAINED_WEEKS):
        week_monday_la = current_monday_la - timedelta(weeks=week)
        for day_offset in (0, 1, 2, 3):
            ts_la = week_monday_la + timedelta(days=day_offset)
            db_session.add(
                PracticeSession(
                    user_id=user_id,
                    user_practice_id=up.id,
                    duration_minutes=10.0,
                    timestamp=ts_la.astimezone(UTC),
                )
            )
    await db_session.commit()

    result = await generate_invitation_signals(
        db_session, user_id, user_timezone=_LA_TZ, enabled=ALL_RINGS
    )

    mastery = [r for r in result if r.target_type == "practice" and r.kind == "mastery"]
    assert len(mastery) == 1
    assert mastery[0].target_id == practice.id

    persisted = await _signals_for(db_session, user_id)
    persisted_mastery = [
        r for r in persisted if r.target_type == "practice" and r.kind == "mastery"
    ]
    assert len(persisted_mastery) == 1
    assert persisted_mastery[0].target_id == practice.id


# ---------------------------------------------------------------------------
# 17. Bound is applied: sessions older than the sustained-practice window are
#     not fetched by _gather_practice_signals at all -- this is the actual
#     behavior the bound must add over the current unbounded query.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_practice_gather_excludes_sessions_older_than_the_sustained_window(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The practice-session gather must not fetch rows outside its window.

    A stale session placed comfortably beyond ``SUSTAINED_PRACTICE_WEEKS + 1``
    weeks ago must never reach ``build_insights`` -- a spy wrapping the real
    implementation records exactly how many session rows were handed to it.
    Against the current unbounded gather the stale row is still fetched, so
    this fails until the fetch carries a lower time bound.
    """
    user_id = await _make_user(db_session)
    practice_id = await _make_practice_with_sessions(db_session, user_id, weeks=1)

    up_result = await db_session.execute(
        select(UserPractice.id).where(col(UserPractice.practice_id) == practice_id)
    )
    user_practice_id = up_result.scalar_one()

    window_weeks = SUSTAINED_PRACTICE_WEEKS + 1
    stale_offset_weeks = window_weeks + 5
    now = datetime.now(UTC)
    db_session.add(
        PracticeSession(
            user_id=user_id,
            user_practice_id=user_practice_id,
            duration_minutes=10.0,
            timestamp=now - timedelta(weeks=stale_offset_weeks),
        )
    )
    await db_session.commit()

    fetched_counts: list[int] = []

    def _spy(sessions: Iterable[PracticeSession], *, tz: str | None) -> PracticeInsights:
        materialized = list(sessions)
        fetched_counts.append(len(materialized))
        return _real_build_insights(materialized, tz=tz)

    monkeypatch.setattr("services.invitations.build_insights", _spy)

    await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    # _make_practice_with_sessions(weeks=1) seeds 4 rows in the current week;
    # the stale row placed far outside the window must not be among them.
    assert fetched_counts == [4]


# ---------------------------------------------------------------------------
# 18. Creek Vault corpus-theme source: an optional trailing vault_client param
# ---------------------------------------------------------------------------


class _ThemeVaultClient(NoPipelineVaultDouble):
    """A minimal fake CreekVaultClient exposing only the wheel path."""

    def __init__(
        self,
        *,
        available: bool = True,
        capabilities: frozenset[CreekCapability] = frozenset({CreekCapability.WHEEL}),
        wheel_result: VaultWheelBalance | None = None,
    ) -> None:
        """Store the scripted handshake outcome and wheel result."""
        self.wheel_calls = 0
        self._available = available
        self._capabilities = capabilities
        self._wheel_result = wheel_result

    async def handshake(self) -> HandshakeResult:
        """Return the scripted availability/capabilities."""
        return HandshakeResult(
            available=self._available,
            contract_version=CONTRACT_VERSION,
            ontology_version="1.0.0",
            capabilities=self._capabilities,
            attestation=None,
        )

    def is_available(self) -> bool:
        """Return the scripted availability."""
        return self._available

    def supports(self, capability: CreekCapability, /) -> bool:
        """Return whether ``capability`` is in the scripted capability set."""
        return capability in self._capabilities

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Unused on the wheel path; raises if a test calls it by mistake."""
        raise NotImplementedError(request)

    async def upload(self, request: VaultUploadRequest, /) -> VaultUploadResult:
        """Unused on this path; raises if a test calls it by mistake."""
        raise NotImplementedError(request)

    async def classify(self, body: str, tier_ceiling: VaultTierCeiling, /) -> VaultClassification:
        """Unused on the wheel path; raises if a test calls it by mistake."""
        raise NotImplementedError((body, tier_ceiling))

    async def reflect(
        self, body: str, tier_ceiling: VaultTierCeiling, /, *, entry_id: int | None = None
    ) -> VaultReflection:
        """Unused on the wheel path; raises if a test calls it by mistake."""
        raise NotImplementedError((body, tier_ceiling))

    async def wheel(self) -> VaultWheelBalance:
        """Record the call and return the scripted balance."""
        self.wheel_calls += 1
        assert self._wheel_result is not None
        return self._wheel_result


def _valid_vault_wheel(theme_stage: int, theme_fullness: float) -> VaultWheelBalance:
    """Ten valid VaultWheelAspect rows with one stage carrying the given fullness."""
    aspects = tuple(
        VaultWheelAspect(
            stage_number=n,
            aspect=f"Aspect-{n}",
            fullness=theme_fullness if n == theme_stage else 0.1,
        )
        for n in range(1, TOTAL_STAGES + 1)
    )
    return VaultWheelBalance(aspects=aspects)


@pytest.mark.asyncio
async def test_valid_vault_wheel_persists_course_readiness_row(
    db_session: AsyncSession,
) -> None:
    """A vault-classified corpus theme above threshold persists a COURSE/readiness row."""
    user_id = await _make_user(db_session)
    theme_stage = 8
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(theme_stage, 0.9))

    result = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=ALL_RINGS
    )

    course_rows = [r for r in result if r.target_type == "course"]
    assert len(course_rows) == 1
    assert course_rows[0].target_id == theme_stage
    assert course_rows[0].kind == "readiness"

    persisted = await _signals_for(db_session, user_id)
    persisted_course = [r for r in persisted if r.target_type == "course"]
    assert len(persisted_course) == 1
    assert persisted_course[0].target_id == theme_stage


@pytest.mark.asyncio
async def test_no_vault_client_yields_behavioral_only(db_session: AsyncSession) -> None:
    """vault_client=None -> no course candidate is ever considered."""
    user_id = await _make_user(db_session)
    await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)

    result = await generate_invitation_signals(
        db_session, user_id, vault_client=None, enabled=ALL_RINGS
    )

    assert not any(r.target_type == "course" for r in result)
    assert any(r.target_type == "habit" for r in result)


@pytest.mark.asyncio
async def test_degraded_vault_yields_behavioral_only(db_session: AsyncSession) -> None:
    """A vault whose wheel read fails degrades to behavioral-only candidates."""
    user_id = await _make_user(db_session)
    await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)
    client = _ThemeVaultClient(available=False, wheel_result=_valid_vault_wheel(3, 0.95))

    result = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=ALL_RINGS
    )

    assert not any(r.target_type == "course" for r in result)
    assert any(r.target_type == "habit" for r in result)


@pytest.mark.asyncio
async def test_vault_failure_after_snapshot_leaves_no_partial_signal_state(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pre-vault commit contains reads only; a crash cannot strand a partial signal."""
    user_id = await _make_user(db_session, "inv_vault_boundary@example.com")
    await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(3, 0.95))
    observed: list[tuple[bool, bool, bool, bool]] = []

    async def _stop_after_snapshot(_client: object) -> None:
        observed.append(
            (
                db_session.in_transaction(),
                bool(db_session.new),
                bool(db_session.dirty),
                bool(db_session.deleted),
            )
        )
        raise RuntimeError("simulated process stop after the snapshot commit")

    monkeypatch.setattr("services.invitations.fetch_vault_wheel", _stop_after_snapshot)

    with pytest.raises(RuntimeError, match="simulated process stop"):
        await generate_invitation_signals(
            db_session, user_id, vault_client=client, enabled=ALL_RINGS
        )

    assert observed, "the vault boundary was not observed"
    assert observed == [(False, False, False, False)]
    result = await db_session.execute(
        select(InvitationSignal).where(col(InvitationSignal.user_id) == user_id)
    )
    assert list(result.scalars()) == []


@pytest.mark.asyncio
async def test_dismissed_course_readiness_row_blocks_regeneration(
    db_session: AsyncSession,
) -> None:
    """A dismissed COURSE/readiness row is never regenerated even if the theme persists."""
    user_id = await _make_user(db_session)
    theme_stage = 5
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(theme_stage, 0.9))

    first_batch = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=ALL_RINGS
    )
    course_rows = [r for r in first_batch if r.target_type == "course"]
    assert len(course_rows) == 1
    row = course_rows[0]
    row.dismissed_at = datetime.now(UTC)
    db_session.add(row)
    await db_session.commit()

    second_batch = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=ALL_RINGS
    )

    assert not any(r.target_type == "course" for r in second_batch)
    persisted = await _signals_for(db_session, user_id)
    course_persisted = [r for r in persisted if r.target_type == "course"]
    assert len(course_persisted) == 1
    assert course_persisted[0].dismissed_at is not None


@pytest.mark.asyncio
async def test_behavioral_candidates_identical_with_and_without_vault(
    db_session: AsyncSession,
) -> None:
    """The same shape of habit/practice/community candidates appear with or without a vault."""
    user_a = await _make_user(db_session, "inv_vault_a@example.com")
    user_b = await _make_user(db_session, "inv_vault_b@example.com")
    await _make_habit_with_streak(db_session, user_a, streak_days=_SUSTAINED_STREAK)
    await _make_habit_with_streak(db_session, user_b, streak_days=_SUSTAINED_STREAK)
    # Below-threshold theme: no course candidate should leak into the comparison.
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(2, 0.1))

    without_vault = await generate_invitation_signals(
        db_session, user_a, vault_client=None, enabled=ALL_RINGS
    )
    with_vault = await generate_invitation_signals(
        db_session, user_b, vault_client=client, enabled=ALL_RINGS
    )

    without_shapes = {(r.target_type, r.kind) for r in without_vault}
    with_shapes = {(r.target_type, r.kind) for r in with_vault}
    assert without_shapes == with_shapes == {("habit", "consistency")}


# ---------------------------------------------------------------------------
# 19. Declined depth rings are never offered (#3073)
# ---------------------------------------------------------------------------


async def _seed_high_engagement(session: AsyncSession, user_id: int) -> None:
    """Seed journal entries on enough distinct days to clear the community threshold."""
    now = datetime.now(UTC)
    for day_offset in range(_HIGH_ENGAGEMENT_DAYS):
        session.add(
            JournalEntry(
                message=f"Entry {day_offset}",
                sender="user",
                user_id=user_id,
                timestamp=now - timedelta(days=day_offset),
            )
        )
    await session.commit()


async def _seed_sustained_practice(session: AsyncSession, user_id: int) -> None:
    """Seed a practice whose last SUSTAINED_PRACTICE_WEEKS calendar weeks each met cadence.

    Anchored to Monday-start weeks (as in the exact-threshold test above) so
    every required week clears the cadence target whatever weekday the suite
    runs on; ``_make_practice_with_sessions`` counts back from *now* and can
    split a week.
    """
    practice = Practice(
        stage_number=1,
        name="Depth-gate sit",
        description="x",
        instructions="x",
        default_duration_minutes=10.0,
        mode="meditation_timer",
        mode_config={"mode": "meditation_timer", "duration_minutes": 10},
    )
    session.add(practice)
    await session.commit()
    await session.refresh(practice)
    assert practice.id is not None
    now = datetime.now(UTC)
    current_monday = (now - timedelta(days=now.weekday())).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    user_practice = UserPractice(
        user_id=user_id,
        practice_id=practice.id,
        stage_number=1,
        start_date=(current_monday - timedelta(weeks=_SUSTAINED_WEEKS - 1)).date(),
    )
    session.add(user_practice)
    await session.commit()
    await session.refresh(user_practice)
    assert user_practice.id is not None
    for week in range(_SUSTAINED_WEEKS):
        week_monday = current_monday - timedelta(weeks=week)
        for day_offset in range(_SESSIONS_PER_SUSTAINED_WEEK):
            session.add(
                PracticeSession(
                    user_id=user_id,
                    user_practice_id=user_practice.id,
                    duration_minutes=10.0,
                    timestamp=week_monday + timedelta(days=day_offset),
                )
            )
    await session.commit()


async def _seed_every_behavioral_signal(session: AsyncSession, user_id: int) -> None:
    """Seed a sustained habit, a sustained practice and high engagement for one user."""
    await _make_habit_with_streak(session, user_id, streak_days=_SUSTAINED_STREAK)
    await _seed_sustained_practice(session, user_id)
    await _seed_high_engagement(session, user_id)


@pytest.mark.asyncio
async def test_course_off_generates_no_course_invitation_and_never_dials_wheel(
    db_session: AsyncSession,
) -> None:
    """With the course ring declined the vault wheel is never read and no course row exists."""
    user_id = await _make_user(db_session, "inv_course_off@example.com")
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(3, 0.9))

    result = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=ALL_RINGS - {DepthRing.COURSE}
    )

    assert client.wheel_calls == 0
    assert not any(r.target_type == "course" for r in result)
    assert not any(r.target_type == "course" for r in await _signals_for(db_session, user_id))


@pytest.mark.parametrize(
    ("declined", "suppressed_type"),
    [
        (DepthRing.HABITS, "habit"),
        (DepthRing.PRACTICES, "practice"),
        (DepthRing.SANGHA, "embodied_community"),
    ],
)
@pytest.mark.asyncio
async def test_disabled_ring_candidate_never_persisted(
    db_session: AsyncSession, declined: DepthRing, suppressed_type: str
) -> None:
    """A declined ring's candidate is neither returned nor stored; other rings still are."""
    user_id = await _make_user(db_session, f"inv_off_{declined.value}@example.com")
    await _seed_every_behavioral_signal(db_session, user_id)

    result = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS - {declined})

    every_behavioral = {"habit", "practice", "embodied_community"}
    assert {r.target_type for r in result} == every_behavioral - {suppressed_type}
    persisted = {r.target_type for r in await _signals_for(db_session, user_id)}
    assert persisted == every_behavioral - {suppressed_type}


@pytest.mark.asyncio
async def test_all_rings_off_generates_nothing(db_session: AsyncSession) -> None:
    """With every ring declined, even a fully engaged user gets no invitation row."""
    user_id = await _make_user(db_session, "inv_all_off@example.com")
    await _seed_every_behavioral_signal(db_session, user_id)
    client = _ThemeVaultClient(wheel_result=_valid_vault_wheel(3, 0.9))

    result = await generate_invitation_signals(
        db_session, user_id, vault_client=client, enabled=frozenset()
    )

    assert result == []
    assert await _signals_for(db_session, user_id) == []
    assert client.wheel_calls == 0


@pytest.mark.asyncio
async def test_reenabling_ring_generates_previously_suppressed_invitation(
    db_session: AsyncSession,
) -> None:
    """A suppressed candidate was never stored, so re-enabling the ring offers it fresh."""
    user_id = await _make_user(db_session, "inv_reenable@example.com")
    habit_id = await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)

    off = await generate_invitation_signals(
        db_session, user_id, enabled=ALL_RINGS - {DepthRing.HABITS}
    )
    on = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    assert off == []
    assert [(r.target_type, r.target_id) for r in on] == [("habit", habit_id)]


@pytest.mark.asyncio
async def test_dismissed_row_still_blocks_after_toggle_cycle(db_session: AsyncSession) -> None:
    """Toggling a ring off and back on never resurrects an invitation the user declined."""
    user_id = await _make_user(db_session, "inv_toggle_dismissed@example.com")
    await _make_habit_with_streak(db_session, user_id, streak_days=_SUSTAINED_STREAK)
    (row,) = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)
    row.dismissed_at = datetime.now(UTC)
    db_session.add(row)
    await db_session.commit()

    await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS - {DepthRing.HABITS})
    again = await generate_invitation_signals(db_session, user_id, enabled=ALL_RINGS)

    assert again == []
    persisted = await _signals_for(db_session, user_id)
    assert [(r.id, r.dismissed_at is not None) for r in persisted] == [(row.id, True)]
