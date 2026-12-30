"""Tests for the Return habit triage (#3953): lock, let go, re-score on resume.

Entering the Return asks once what each unlocked habit should do. ``lock``
rests a habit through the existing release path, ``let_go`` soft-archives it
(history kept, never back on a relaunch), and ``rescore`` marks it for the
energy re-score when the Return ends. A habit named in no bucket is kept as is.
The answer, or a "not now", is stored on the arc so no device asks again.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from http import HTTPStatus

import pytest
from httpx import AsyncClient
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.goal_completion import GoalCompletion
from models.habit import Habit
from models.metta_return_habit_release import MettaReturnHabitRelease
from models.metta_return_habit_rescore import MettaReturnHabitRescore
from schemas.metta_return import MAX_RELEASE_BATCH
from tests.routers.test_metta_return import _get_user, _seed_active_arc, _seed_progress, _signup
from tests.routers.test_metta_return_habit_release import _seed_habit, _seed_habit_with_history

_BASE_URL = "/metta-return"
_TRIAGE_URL = f"{_BASE_URL}/arc/triage"
_DEFER_URL = f"{_BASE_URL}/arc/triage/defer"
_SETTLE_URL = f"{_BASE_URL}/rescore/settle"
_LEAVE_URL = f"{_BASE_URL}/arc/leave"
_ELIGIBLE_STAGE = 5


async def _arc_user(
    client: AsyncClient,
    session: AsyncSession,
    username: str,
) -> tuple[dict[str, str], int]:
    """Sign up an eligible user with a running arc; return headers and user id."""
    headers = await _signup(client, username)
    user = await _get_user(session, f"{username}@example.com")
    assert user.id is not None
    await _seed_progress(session, user.id, current_stage=_ELIGIBLE_STAGE)
    await _seed_active_arc(session, user.id, started_at=datetime.now(UTC) - timedelta(days=1))
    return headers, user.id


async def _fresh(session: AsyncSession, habit_id: int) -> Habit:
    """Re-read a habit from storage, past the identity map."""
    session.expire_all()
    result = await session.execute(select(Habit).where(col(Habit.id) == habit_id))
    return result.scalars().one()


def _id(habit: Habit) -> int:
    """A persisted habit's id."""
    assert habit.id is not None
    return habit.id


# ---------------------------------------------------------------------------
# Auth and arc gating
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("url", [_TRIAGE_URL, _DEFER_URL, _SETTLE_URL])
async def test_triage_routes_require_auth(async_client: AsyncClient, url: str) -> None:
    """Every triage route refuses an anonymous caller."""
    resp = await async_client.post(url, json={})
    assert resp.status_code == HTTPStatus.UNAUTHORIZED


@pytest.mark.asyncio
@pytest.mark.parametrize("url", [_TRIAGE_URL, _DEFER_URL])
async def test_triage_without_an_arc_is_404(async_client: AsyncClient, url: str) -> None:
    """Triage belongs to a running arc: with none there is nothing to answer."""
    headers = await _signup(async_client, f"tri_noarc_{url.rsplit('/', 1)[-1]}")
    resp = await async_client.post(url, headers=headers, json={})
    assert resp.status_code == HTTPStatus.NOT_FOUND


# ---------------------------------------------------------------------------
# The three buckets, and keep
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_lock_rests_the_habit_through_the_release_path(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Lock flips ``revealed`` off and records a release the Return can offer back."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_lock")
    habit = await _seed_habit(db_session, user_id)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={"lock": [_id(habit)]})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert (await _fresh(db_session, _id(habit))).revealed is False
    released = resp.json()["released_habits"]
    assert [(row["habit_id"], row["recommitted"]) for row in released] == [(_id(habit), False)]


@pytest.mark.asyncio
async def test_let_go_archives_the_habit_and_keeps_its_history(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Let go stamps ``archived_at`` and locks the habit; its completions stay."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_letgo")
    habit, _goal, rows = await _seed_habit_with_history(db_session, user_id)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(habit)]})

    assert resp.status_code == HTTPStatus.OK, resp.text
    stored = await _fresh(db_session, _id(habit))
    assert stored.archived_at is not None
    assert stored.revealed is False
    kept = await db_session.execute(
        select(func.count())
        .select_from(GoalCompletion)
        .where(col(GoalCompletion.user_id) == user_id)
    )
    assert kept.scalar_one() == len(rows)


@pytest.mark.asyncio
async def test_let_go_habit_leaves_the_habit_list(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A let-go habit no longer appears on the Habits list; a kept one does."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_letgo_list")
    gone = await _seed_habit(db_session, user_id, name="Cold showers")
    kept = await _seed_habit(db_session, user_id, name="Pages")

    await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(gone)]})
    listed = await async_client.get("/habits/", headers=headers)

    assert listed.status_code == HTTPStatus.OK
    assert [row["id"] for row in listed.json()] == [_id(kept)]


@pytest.mark.asyncio
async def test_let_go_habit_is_never_revealed_again_by_the_schedule(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """The schedule's auto-reveal skips an archived habit, so a relaunch never brings it back."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_letgo_reveal")
    habit = await _seed_habit(db_session, user_id, revealed=False)
    habit.stage = "1"
    db_session.add(habit)
    await db_session.commit()

    await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(habit)]})
    await async_client.get("/habits/", headers=headers)

    stored = await _fresh(db_session, _id(habit))
    assert stored.revealed is False
    assert stored.auto_revealed_at is None


@pytest.mark.asyncio
async def test_let_go_frees_the_name_for_a_new_habit(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A let-go habit's name is free again: it no longer counts as a duplicate."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_letgo_name")
    habit = await _seed_habit(db_session, user_id, name="Meditate")
    await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(habit)]})

    resp = await async_client.post(
        "/habits/",
        headers=headers,
        json={
            "name": "Meditate",
            "icon": "seedling",
            "start_date": "2025-01-01",
            "energy_cost": 1,
            "energy_return": 2,
        },
    )

    assert resp.status_code == HTTPStatus.OK, resp.text


@pytest.mark.asyncio
async def test_let_go_drops_the_habit_from_the_released_list(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A rested habit then let go is no longer offered back as resting."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_letgo_released")
    habit = await _seed_habit(db_session, user_id)
    await async_client.post(
        f"{_BASE_URL}/arc/release", headers=headers, json={"habit_ids": [_id(habit)]}
    )

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(habit)]})

    assert resp.json()["released_habits"] == []
    assert (await _fresh(db_session, _id(habit))).archived_at is not None


@pytest.mark.asyncio
async def test_rescore_marks_the_habit_for_the_end_of_the_return(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Re-score leaves the habit as it is and lists it for the re-score on resume."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_rescore")
    habit = await _seed_habit(db_session, user_id)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={"rescore": [_id(habit)]})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["rescore_habit_ids"] == [_id(habit)]
    stored = await _fresh(db_session, _id(habit))
    assert stored.revealed is True
    assert stored.archived_at is None


@pytest.mark.asyncio
async def test_a_habit_named_in_no_bucket_is_kept_as_is(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Keep is the default: an unnamed habit is untouched and the answer still records."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_keep")
    habit = await _seed_habit(db_session, user_id)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["arc"]["triage"] == "answered"
    stored = await _fresh(db_session, _id(habit))
    assert (stored.revealed, stored.archived_at) == (True, None)
    assert resp.json()["rescore_habit_ids"] == []


# ---------------------------------------------------------------------------
# The answer is stored on the arc
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_fresh_arc_has_triage_pending(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Before any answer the arc reads ``pending``, which is what opens the sheet."""
    headers, _ = await _arc_user(async_client, db_session, "tri_pending")
    state = await async_client.get(_BASE_URL, headers=headers)
    assert state.json()["arc"]["triage"] == "pending"


@pytest.mark.asyncio
async def test_not_now_defers_without_touching_a_habit(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Not now reads ``deferred`` on every device and changes no habit."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_defer")
    habit = await _seed_habit(db_session, user_id)

    resp = await async_client.post(_DEFER_URL, headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["arc"]["triage"] == "deferred"
    again = await async_client.get(_BASE_URL, headers=headers)
    assert again.json()["arc"]["triage"] == "deferred"
    assert (await _fresh(db_session, _id(habit))).revealed is True


@pytest.mark.asyncio
async def test_answering_after_not_now_reads_answered(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A deferred triage can still be answered from the quiet entry later."""
    headers, _ = await _arc_user(async_client, db_session, "tri_defer_answer")
    await async_client.post(_DEFER_URL, headers=headers)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={})

    assert resp.json()["arc"]["triage"] == "answered"


@pytest.mark.asyncio
async def test_deferring_an_answered_triage_keeps_it_answered(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """A late "not now" from a stale second device cannot unanswer the triage."""
    headers, _ = await _arc_user(async_client, db_session, "tri_answer_defer")
    await async_client.post(_TRIAGE_URL, headers=headers, json={})

    resp = await async_client.post(_DEFER_URL, headers=headers)

    assert resp.json()["arc"]["triage"] == "answered"


@pytest.mark.asyncio
async def test_a_new_arc_asks_again(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """The answer is per arc: leaving and starting a fresh Return asks again."""
    headers, _ = await _arc_user(async_client, db_session, "tri_new_arc")
    await async_client.post(_TRIAGE_URL, headers=headers, json={})
    await async_client.post(_LEAVE_URL, headers=headers)

    started = await async_client.post(f"{_BASE_URL}/arc", headers=headers)

    assert started.status_code == HTTPStatus.CREATED, started.text
    state = await async_client.get(_BASE_URL, headers=headers)
    assert state.json()["arc"]["triage"] == "pending"


# ---------------------------------------------------------------------------
# Validation and ownership
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_habit_in_two_buckets_is_refused(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """One habit cannot be both locked and let go: 422 and nothing changes."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_overlap")
    habit = await _seed_habit(db_session, user_id)

    resp = await async_client.post(
        _TRIAGE_URL,
        headers=headers,
        json={"lock": [_id(habit)], "let_go": [_id(habit)]},
    )

    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    stored = await _fresh(db_session, _id(habit))
    assert (stored.revealed, stored.archived_at) == (True, None)


@pytest.mark.asyncio
async def test_a_bucket_over_the_batch_limit_is_refused(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Each bucket is bounded like a release batch."""
    headers, _ = await _arc_user(async_client, db_session, "tri_batch")
    resp = await async_client.post(
        _TRIAGE_URL,
        headers=headers,
        json={"rescore": list(range(1, MAX_RELEASE_BATCH + 2))},
    )
    assert resp.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_unknown_ids_are_skipped_like_unowned_ones(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """An id that names no habit is skipped silently, exactly like a stranger's."""
    headers, _ = await _arc_user(async_client, db_session, "tri_unknown")
    resp = await async_client.post(
        _TRIAGE_URL,
        headers=headers,
        json={"lock": [999_991], "let_go": [999_992], "rescore": [999_993]},
    )
    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["rescore_habit_ids"] == []
    assert resp.json()["released_habits"] == []


# ---------------------------------------------------------------------------
# Re-score on resume
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_rescore_marks_outlive_the_arc(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """The marks wait for the end of the Return, so they survive the arc closing."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_rescore_outlive")
    habit = await _seed_habit(db_session, user_id)
    await async_client.post(_TRIAGE_URL, headers=headers, json={"rescore": [_id(habit)]})

    await async_client.post(_LEAVE_URL, headers=headers)
    state = await async_client.get(_BASE_URL, headers=headers)

    assert state.json()["arc"] is None
    assert state.json()["rescore_habit_ids"] == [_id(habit)]


@pytest.mark.asyncio
async def test_settle_clears_only_the_named_marks(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Settling after the re-score clears the habits it covered and no others."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_settle")
    first = await _seed_habit(db_session, user_id, name="Pages")
    second = await _seed_habit(db_session, user_id, name="Walk")
    await async_client.post(
        _TRIAGE_URL, headers=headers, json={"rescore": [_id(first), _id(second)]}
    )

    resp = await async_client.post(_SETTLE_URL, headers=headers, json={"habit_ids": [_id(first)]})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["rescore_habit_ids"] == [_id(second)]
    rows = await db_session.execute(
        select(MettaReturnHabitRescore).where(col(MettaReturnHabitRescore.user_id) == user_id)
    )
    settled = {row.habit_id: row.settled_at is not None for row in rows.scalars().all()}
    assert settled == {_id(first): True, _id(second): False}


@pytest.mark.asyncio
async def test_settle_works_with_no_arc(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """The re-score runs after the Return ends, when there is no arc to lock."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_settle_noarc")
    habit = await _seed_habit(db_session, user_id)
    await async_client.post(_TRIAGE_URL, headers=headers, json={"rescore": [_id(habit)]})
    await async_client.post(_LEAVE_URL, headers=headers)

    resp = await async_client.post(_SETTLE_URL, headers=headers, json={"habit_ids": [_id(habit)]})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["rescore_habit_ids"] == []


@pytest.mark.asyncio
async def test_rescore_twice_in_one_arc_keeps_one_mark(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Answering again in the same arc never duplicates a mark."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_rescore_twice")
    habit = await _seed_habit(db_session, user_id)
    body = {"rescore": [_id(habit)]}
    await async_client.post(_TRIAGE_URL, headers=headers, json=body)

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json=body)

    assert resp.json()["rescore_habit_ids"] == [_id(habit)]
    count = await db_session.execute(
        select(func.count())
        .select_from(MettaReturnHabitRescore)
        .where(col(MettaReturnHabitRescore.user_id) == user_id)
    )
    assert count.scalar_one() == 1


@pytest.mark.asyncio
async def test_a_let_go_habit_is_never_listed_for_rescore(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Marked for re-score, then let go on a second answer: the archive wins."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_rescore_letgo")
    habit = await _seed_habit(db_session, user_id)
    await async_client.post(_TRIAGE_URL, headers=headers, json={"rescore": [_id(habit)]})

    resp = await async_client.post(_TRIAGE_URL, headers=headers, json={"let_go": [_id(habit)]})

    assert resp.json()["rescore_habit_ids"] == []


@pytest.mark.asyncio
async def test_lock_logs_its_release_row_for_this_arc(
    async_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Lock writes exactly the release row ``/arc/release`` would have."""
    headers, user_id = await _arc_user(async_client, db_session, "tri_lock_row")
    habit = await _seed_habit(db_session, user_id)

    await async_client.post(_TRIAGE_URL, headers=headers, json={"lock": [_id(habit)]})

    rows = await db_session.execute(
        select(MettaReturnHabitRelease).where(col(MettaReturnHabitRelease.user_id) == user_id)
    )
    assert [row.habit_id for row in rows.scalars().all()] == [_id(habit)]


def test_archived_at_defaults_to_none() -> None:
    """A new habit is live: nothing is archived until a person lets it go."""
    habit = Habit(
        name="Walk",
        icon="x",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=1,
        user_id=1,
    )
    assert habit.archived_at is None
