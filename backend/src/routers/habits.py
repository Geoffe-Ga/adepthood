"""Habit CRUD API endpoints backed by the database."""

from __future__ import annotations

import logging
import unicodedata
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, cast

from fastapi import Depends, Response, status
from sqlalchemy import CursorResult, delete, func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from bounds import RowIdPath
from database import get_session
from dependencies.ownership import log_ownership_denied, require_owned_habit
from dependencies.timezone import current_user_timezone
from domain.habit_links import (
    assert_linked_units_allowed,
    assert_units_allowed_if_linked,
    clear_practice_habit_links,
)
from domain.habit_unlock_log import LockChange, record_lock_changes
from domain.pass_rescaffold import settle_pending_pass
from domain.stage_progress import get_user_progress
from domain.ui_flags import clear_writing_habit_links
from error_responses import build_router
from errors import conflict, forbidden, not_found, unprocessable
from load_options import HABIT_WITH_GOALS_AND_COMPLETIONS, habit_with_recent_completions
from models.goal import Goal
from models.goal_completion import GoalCompletion
from models.goal_log_event import GoalLogEvent
from models.habit import Habit
from models.habit_unlock_event import UnlockSource
from routers.auth import get_current_user
from schemas import Page, PaginationParams, build_page
from schemas.goal import Goal as GoalSchema
from schemas.goal import GoalUnitsUpdate
from schemas.habit import HABIT_NAME_MAX_LENGTH, HabitCreate, HabitGoalsCreate, HabitWithGoals
from schemas.habit import Habit as HabitSchema
from schemas.habit_story import HabitStoryResponse
from schemas.pagination import paginate_query
from security import TextTooLongError, sanitize_user_text
from services.checkin import lock_habit_for_completion_mutation
from services.habit_auto_reveal import reconcile_habit_auto_reveals
from services.habit_story import read_habit_story
from services.streaks import (
    compute_habit_streak,
    period_cadence_for_goals,
    subtractive_context_for_goals,
)

logger = logging.getLogger(__name__)

router = build_router(prefix="/habits", tags=["habits"], extra_statuses=(status.HTTP_409_CONFLICT,))

# Per-user cap on habit rows; surfaces as 409 ``habit_quota_exceeded``.
_MAX_HABITS_PER_USER = 100

# Rolling transport window for embedded completions (issue #294).  90 days
# matches the longest stage window in the APTITUDE program; rows older than
# this stay in the DB (and in the Habit Story's all-time aggregates) but
# are trimmed from the habit GETs so payloads stop growing with account age.
# Streaks are NOT bounded by this window — ``_populate_streaks_for`` reads
# the full history via its own slim query.
_COMPLETIONS_WINDOW_DAYS = 90

# Non-control members of Unicode's Default_Ignorable_Code_Point property.
# Most format controls are already covered by the general-category check in
# ``_has_visible_habit_name``. These ranges close the less obvious holes:
# combining joiners and variation selectors, Hangul fillers, musical controls,
# shorthand controls, and the reserved default-ignorable portion of plane 14.
# They are a visibility test only. A variation selector beside a visible emoji
# remains part of the canonical name and is not stripped from user text.
_DEFAULT_IGNORABLE_RANGES = (
    (0x034F, 0x034F),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFFA0, 0xFFA0),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
)
_NON_VISIBLE_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Cn"})


def _is_default_ignorable(character: str) -> bool:
    """Return whether Unicode classifies ``character`` as default-ignorable."""
    codepoint = ord(character)
    return any(start <= codepoint <= end for start, end in _DEFAULT_IGNORABLE_RANGES)


def _is_visible_habit_character(character: str) -> bool:
    """Return whether one character can visibly label a habit."""
    category = unicodedata.category(character)
    return (
        not character.isspace()
        and category not in _NON_VISIBLE_CATEGORIES
        and not _is_default_ignorable(character)
    )


def _has_visible_habit_name(name: str) -> bool:
    """Return whether ``name`` contains a user-visible Unicode character."""
    return any(_is_visible_habit_character(character) for character in name)


def _sanitize_habit_name(name: str) -> str:
    """Return the canonical visible habit name or a stable HTTP 422.

    The request schema deliberately leaves the empty-string decision to this
    domain boundary: whitespace, control characters, and zero-width format
    characters can all make a non-empty wire value empty only after the shared
    sanitizer runs. Keeping create and update on this one path also means the
    value compared for uniqueness is exactly the value persisted and returned.
    """
    try:
        sanitized = sanitize_user_text(name, max_len=HABIT_NAME_MAX_LENGTH)
    except TextTooLongError as exc:
        raise unprocessable("habit_name_too_long") from exc
    if not sanitized or not _has_visible_habit_name(sanitized):
        raise unprocessable("habit_name_empty")
    return sanitized


def _recent_completions_cutoff() -> datetime:
    """The oldest completion timestamp the habit GETs will embed."""
    return datetime.now(UTC) - timedelta(days=_COMPLETIONS_WINDOW_DAYS)


#: What a habit payload carries that is not a column of the habit row.
_NOT_HABIT_COLUMNS = {"goals", "offer_again"}


def _settle_auto_reveal(habit: Habit, payload: HabitCreate) -> None:
    """Give the one-shot auto-reveal back, or consume it, as ``payload`` asks.

    Energy Scaffolding re-locks a habit in order to offer it again on its new
    day (#4079), and says so with ``offer_again``. Every other change of the
    lock is the person's own decision and consumes the invitation.
    """
    if payload.offer_again and not payload.revealed and not payload.is_carryover:
        habit.auto_revealed_at = None
        return
    _consume_auto_reveal_on_manual_change(habit, payload)


def _consume_auto_reveal_on_manual_change(habit: Habit, payload: HabitCreate) -> None:
    """Record a regular habit's explicit lock-state decision exactly once."""
    if payload.revealed == habit.revealed:
        return
    if payload.is_carryover:
        return
    if habit.auto_revealed_at is not None:
        return
    habit.auto_revealed_at = datetime.now(UTC)


# Default goals seeded for every newly-created habit. Three tiers (low / clear
# / stretch) so the habits feature is functional from the moment a habit
# exists -- without these, ``POST /goal_completions`` always 404'd because no
# goal endpoint ever wrote a row, and the editor's PUT /goals/{id} had nothing
# to update. The frontend's onboarding code builds the same shape locally; we
# now mirror it server-side so ids round-trip correctly.
#
# A link flow may send its own tiers instead (#3150); both shapes are a
# :class:`HabitGoalsCreate`, so one builder writes either.
_DEFAULT_GOALS = HabitGoalsCreate(
    target_unit="units",
    frequency=1.0,
    frequency_unit="per_day",
    low=1.0,
    clear=2.0,
    stretch=3.0,
)
_TIER_LABELS: tuple[tuple[str, str], ...] = (
    ("low", "Low"),
    ("clear", "Clear"),
    ("stretch", "Stretch"),
)


def _populate_streak(habit: Habit, completions: list[GoalCompletion], user_timezone: str) -> None:
    """Set ``habit.streak`` from the FULL completion history (issue #294).

    Deliberately not computed from the embedded (transport-windowed)
    rows: the streak is the program's primary motivational KPI, and a
    chain longer than the window would silently clip. Callers fetch the
    history via :func:`_streak_completions_by_habit` — server-side only,
    so the response payload stays bounded.
    """
    subtractive = subtractive_context_for_goals(habit.goals, habit.start_date)
    cadence = period_cadence_for_goals(habit.goals, habit.start_date)
    habit.streak = compute_habit_streak(completions, user_timezone, subtractive, cadence)


async def _populate_streaks_for(
    session: AsyncSession, habits: list[Habit], current_user: int, user_tz: str
) -> None:
    """Set streaks for a page of habits from ONE full-history query (issue #294)."""
    history = await _streak_completions_by_habit(
        session, [h.id for h in habits if h.id is not None], current_user
    )
    for habit in habits:
        _populate_streak(habit, history.get(habit.id or -1, []), user_tz)


async def _streak_completions_by_habit(
    session: AsyncSession, habit_ids: list[int], user_id: int
) -> dict[int, list[GoalCompletion]]:
    """Full-history completions grouped by habit, for streak math only."""
    if not habit_ids:
        return {}
    result = await session.execute(
        select(Goal.habit_id, GoalCompletion)
        .join(Goal, col(GoalCompletion.goal_id) == col(Goal.id))
        .where(col(Goal.habit_id).in_(habit_ids), GoalCompletion.user_id == user_id)
    )
    by_habit: dict[int, list[GoalCompletion]] = {habit_id: [] for habit_id in habit_ids}
    for habit_id, completion in result.all():
        by_habit[habit_id].append(completion)
    return by_habit


def _build_goals(habit_id: int, habit_name: str, spec: HabitGoalsCreate) -> list[Goal]:
    """The three tier goals for a newly-created habit, sharing ``spec``'s unit and cadence."""
    targets = spec.tier_targets()
    return [
        Goal(
            habit_id=habit_id,
            title=f"{label} goal for {habit_name}",
            tier=tier,
            target=targets[tier],
            target_unit=spec.target_unit,
            frequency=spec.frequency,
            frequency_unit=spec.frequency_unit,
            is_additive=True,
        )
        for tier, label in _TIER_LABELS
    ]


async def _ensure_under_quota(session: AsyncSession, current_user: int) -> None:
    """Raise 409 if the caller already owns the per-user habit cap."""
    count = await session.scalar(
        select(func.count()).select_from(Habit).where(Habit.user_id == current_user)
    )
    if (count or 0) >= _MAX_HABITS_PER_USER:
        raise conflict("habit_quota_exceeded")


async def _ensure_unique_name(session: AsyncSession, current_user: int, name: str) -> None:
    """Raise 409 if the caller already owns a live habit with the same normalized name.

    A let-go (archived) habit frees its name (#3953), matching the partial unique
    index underneath.
    """
    candidate_name = name.lower()
    duplicate = await session.scalar(
        select(Habit.id).where(
            Habit.user_id == current_user,
            col(Habit.archived_at).is_(None),
            func.lower(func.trim(Habit.name)) == candidate_name,
        )
    )
    if duplicate is not None:
        raise conflict("duplicate_habit_name")


async def _settle_before_logging(
    session: AsyncSession, user_id: int, user_tz: str, *, will_log: bool
) -> None:
    """Open a pending pass whose day has come, before a write logs a lock change.

    The unlock log tags each event with the live pass, so a write on or after
    the pending day must close the old pass first or its event is stranded in
    a pass that has already ended (issue #3725). Settling commits, so it runs
    before the caller mutates or adds anything. An account with no progress
    row has no pass to settle and is not provisioned one here. A write that
    will log nothing (``will_log`` false) skips even the read.
    """
    if not will_log:
        return
    progress = await get_user_progress(session, user_id)
    if progress is not None:
        await settle_pending_pass(session, progress, tz=user_tz)


async def _persist_habit_with_goals(
    session: AsyncSession, habit: Habit, goals: HabitGoalsCreate, user_tz: str
) -> int:
    """Insert the habit + its three tier goals in a single savepoint.

    A program habit created unlocked logs that unlock in the same savepoint
    (#3724): its creation is its first unlock.
    """
    try:
        async with session.begin_nested():
            session.add(habit)
            await session.flush()  # populate habit.id for the goals' FK
            if habit.id is None:
                msg = "session.flush() did not populate habit.id"
                raise RuntimeError(msg)
            for goal in _build_goals(habit.id, habit.name, goals):
                session.add(goal)
            if habit.revealed:
                await record_lock_changes(
                    session,
                    habit.user_id,
                    [habit],
                    LockChange(UnlockSource.CREATED_UNLOCKED, datetime.now(UTC), user_tz),
                )
            new_id = habit.id
        await session.commit()
    except IntegrityError as exc:
        # A concurrent request for the same (user_id, normalized name)
        # won the race.  The unique index keeps the duplicate out;
        # surface the same 409 the pre-check would have so callers
        # cannot tell the two paths apart.
        raise conflict("duplicate_habit_name") from exc
    return new_id


async def _refetch_with_goals(session: AsyncSession, habit_id: int, current_user: int) -> Habit:
    """Re-load a habit with eager goals to avoid greenlet lazy-load errors."""
    statement = (
        select(Habit)
        .where(Habit.id == habit_id)
        .options(habit_with_recent_completions(_recent_completions_cutoff(), current_user))
        .execution_options(populate_existing=True)
    )
    result = await session.execute(statement)
    refreshed = result.scalars().one_or_none()
    if refreshed is None:
        # Should be unreachable: habit was committed in the same session
        # one statement ago. Surface as a 500 with a stable detail rather
        # than a confusing 200/empty.
        msg = f"habit {habit_id} disappeared between commit and refetch"
        raise RuntimeError(msg)
    return refreshed


def _goals_for_create(payload: HabitCreate) -> HabitGoalsCreate:
    """The tiers a new habit is created with: the link flow's, or the defaults.

    A goals block exists only for a habit a timer will log to, so it must
    already count in a unit the timer measures.
    """
    if payload.goals is None:
        return _DEFAULT_GOALS
    assert_linked_units_allowed(payload.goals.target_unit, payload.goals.frequency_unit)
    return payload.goals


def _new_habit(payload: HabitCreate, current_user: int) -> Habit:
    """Build the unsaved habit row for ``payload``.

    A link flow that creates its habit unlocked has made the lock-state
    decision itself, so the program's one-shot auto-reveal invitation is
    consumed at birth -- exactly as a manual unlock would consume it -- and a
    later manual re-lock stays a real choice.
    """
    habit = Habit(user_id=current_user, **payload.model_dump(exclude=_NOT_HABIT_COLUMNS))
    if payload.goals is not None and payload.revealed and not payload.is_carryover:
        habit.auto_revealed_at = datetime.now(UTC)
    return habit


@router.post("/", response_model=HabitWithGoals)
async def create_habit(
    payload: HabitCreate,
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> Habit:
    """Create a habit + its goal tiers; 422 invisible name or non-timer goals, 409 quota/duplicate.

    ``payload.goals`` is the link flows' block (#3150): the habit a timer will
    log to is created with its minutes-or-sessions tiers in the same request,
    so the first timed session lands on the right unit. Without it the habit
    gets the 1 / 2 / 3 ``units`` per day defaults.
    """
    canonical_payload = payload.model_copy(update={"name": _sanitize_habit_name(payload.name)})
    goals = _goals_for_create(canonical_payload)
    await _settle_before_logging(
        session, current_user, user_tz, will_log=canonical_payload.revealed
    )
    await _ensure_under_quota(session, current_user)
    await _ensure_unique_name(session, current_user, canonical_payload.name)
    habit = _new_habit(canonical_payload, current_user)
    new_id = await _persist_habit_with_goals(session, habit, goals, user_tz)
    refreshed = await _refetch_with_goals(session, new_id, current_user)
    # Recompute the streak like the list/detail paths so POST mirrors GET instead
    # of returning the model default (0); a subtractive habit can already have a
    # non-zero abstention streak from its start_date with no completions (#768).
    await _populate_streaks_for(session, [refreshed], current_user, user_tz)
    logger.info("habit_created", extra={"user_id": current_user, "habit_id": refreshed.id})
    return refreshed


@router.get("/", response_model=None)
async def list_habits(
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    pagination: Annotated[PaginationParams, Depends()],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> Page[HabitWithGoals] | list[HabitWithGoals]:
    """Return habits sorted by ``sort_order``; paginated when ``?paginate=true``.

    Unnumbered legacy rows come first: they predate slots, so they are the
    habits the user onboarded with, and a later numbered add belongs after
    them -- PostgreSQL's default ``ASC`` would put them last. Then ascending
    slot, ties broken by ``id``. That ``id`` key is not decoration: slots are
    partition-scoped by ``is_carryover``, so two rows may legitimately hold
    the same slot, and an untiebroken key would leave LIMIT/OFFSET paging free
    to repeat or drop rows inside a tie group. It is supplied by
    ``paginate_query``, which appends the entity's primary key to every page it
    serves (issue #2718); stating it here as well would emit the same sort key
    twice.
    """
    # This runs before pagination so eligible rows outside the requested page
    # do not remain stale merely because the client has not fetched them yet.
    await reconcile_habit_auto_reveals(session, current_user, user_tz)
    # Eager-load goals + completions; dropping this triggers MissingGreenlet downstream.
    query = (
        select(Habit)
        # A let-go habit (#3953) is archived: kept for Stats, gone from the list.
        .where(Habit.user_id == current_user, col(Habit.archived_at).is_(None))
        .options(habit_with_recent_completions(_recent_completions_cutoff(), current_user))
        # See _get_habit_with_completions: keep the windowed view authoritative
        # even when an unwindowed loader ran earlier on this session.
        .execution_options(populate_existing=True)
        .order_by(col(Habit.sort_order).asc().nulls_first())
    )
    items, total = await paginate_query(session, query, pagination)
    await _populate_streaks_for(session, items, current_user, user_tz)
    serialized = [HabitWithGoals.model_validate(h, from_attributes=True) for h in items]
    if pagination.paginate:
        return build_page(serialized, total, pagination)
    return serialized


@router.get("/{habit_id}", response_model=HabitWithGoals)
async def get_habit(
    habit_id: RowIdPath,
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> Habit:
    """Return a single habit (with eager-loaded goals + completions) for the caller."""
    # The Habits screen and progression flow consume the collection endpoint,
    # which reconciles every invitation before pagination. This point read
    # intentionally preserves its existing non-mutating contract.
    habit = await _get_habit_with_completions(habit_id, current_user, session)
    await _populate_streaks_for(session, [habit], current_user, user_tz)
    return habit


@router.put("/{habit_id}", response_model=HabitSchema)
async def update_habit(
    payload: HabitCreate,
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    habit: Annotated[Habit, Depends(require_owned_habit)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> Habit:
    """Replace a habit; 422 invisible name or a goals block, 409 on rename collision.

    A change of ``revealed`` on a program habit appends to the unlock log (#3724).
    A locked program habit sent with ``offer_again`` opens by itself on its new
    day even if it was unlocked before (#4079); any other lock holds.
    """
    if payload.goals is not None:
        # Goals are create-only; silently dropping them would read as success.
        raise unprocessable("habit_goals_create_only")
    canonical_payload = payload.model_copy(update={"name": _sanitize_habit_name(payload.name)})
    lock_changed = canonical_payload.revealed != habit.revealed
    await _settle_before_logging(session, current_user, user_tz, will_log=lock_changed)
    # A manual accept or decline consumes the same one-shot invitation. Without
    # this, an early unlock followed by a re-lock would reopen at eligibility.
    # A habit laid again by scaffolding is the exception: its invitation returns.
    _settle_auto_reveal(habit, canonical_payload)
    for key, value in canonical_payload.model_dump(exclude=_NOT_HABIT_COLUMNS).items():
        setattr(habit, key, value)
    session.add(habit)
    try:
        if lock_changed:
            # Every flip is logged (#3724), in this commit, at the habit's
            # program number after this request's own move.
            await record_lock_changes(
                session,
                current_user,
                [habit],
                LockChange(UnlockSource.MANUAL, datetime.now(UTC), user_tz),
            )
        await session.commit()
    except IntegrityError as exc:
        # The unique index on (user_id, lower(trim(name))) catches a
        # rename that collides with another habit the user already owns.
        await session.rollback()
        raise conflict("duplicate_habit_name") from exc
    await session.refresh(habit)
    logger.info("habit_updated", extra={"user_id": current_user, "habit_id": habit.id})
    return habit


@router.delete("/{habit_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_habit(
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    habit: Annotated[Habit, Depends(require_owned_habit)],
) -> Response:
    """Delete a habit, and with it every goal, completion and release it owns."""
    habit_id = habit.id
    # One ``DELETE FROM habit`` leaves here and four ``ON DELETE CASCADE``
    # constraints do the rest -- goals, their completions, their completion
    # suggestions, any Return releases. The ORM fetches none of them, because
    # ``Habit.goals`` is mapped ``passive_deletes``; without that, SQLAlchemy
    # loaded each goal's completions and de-associated them instead, writing
    # NULL into a NOT NULL column and failing the request for any habit that
    # had ever been checked in (#2763).
    #
    # A writing timer (#2861) or practice (#3151) linked to this habit is
    # unlinked first. The columns' ``ON DELETE SET NULL`` would do it on
    # Postgres; doing it here keeps the rule true wherever foreign keys are
    # not enforced.
    await clear_writing_habit_links(session, cast("int", habit_id))
    await clear_practice_habit_links(session, cast("int", habit_id))
    await session.delete(habit)
    await session.commit()
    logger.info(
        "habit_deleted",
        extra={
            "user_id": current_user,
            "habit_id": habit_id,
        },
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/{habit_id}/completions", status_code=status.HTTP_204_NO_CONTENT)
async def clear_habit_completions(
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    habit: Annotated[Habit, Depends(require_owned_habit)],
) -> Response:
    """Clear aggregate and event history for the owned habit's goals.

    Resets the habit's completion history in one transaction so a start-date
    reset (or any other "start fresh" flow) leaves no stale rows behind for a
    later refetch to embed. Ownership is enforced by ``require_owned_habit``,
    yielding the same 404 (missing) / 403 (cross-user) split as
    :func:`delete_habit`. A defense-in-depth ``user_id`` filter guarantees only
    the caller's own rows are removed even if a foreign row is somehow parented
    to one of the habit's goals.
    """
    await lock_habit_for_completion_mutation(session, cast("int", habit.id))
    # ``execute`` is typed ``Result``; a DELETE yields a ``CursorResult`` whose
    # ``rowcount`` is the number of rows removed.
    result = cast(
        "CursorResult[Any]",
        await session.execute(
            delete(GoalCompletion).where(
                col(GoalCompletion.goal_id).in_(
                    select(col(Goal.id)).where(Goal.habit_id == habit.id)
                ),
                col(GoalCompletion.user_id) == current_user,
            )
        ),
    )
    await session.execute(
        delete(GoalLogEvent).where(
            col(GoalLogEvent.goal_id).in_(select(col(Goal.id)).where(Goal.habit_id == habit.id)),
            col(GoalLogEvent.user_id) == current_user,
        )
    )
    await session.commit()
    deleted = int(result.rowcount)
    if deleted < 0:
        # The driver doesn't report rowcount; surface it rather than logging a
        # misleading zero, mirroring the bulk-delete in ``services/energy.py``.
        logger.warning("habit completions cleared but the driver did not report a row count")
        deleted = 0
    logger.info(
        "habit_completions_cleared",
        extra={
            "user_id": current_user,
            "habit_id": habit.id,
            "deleted_count": deleted,
        },
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


async def _get_habit_with_completions(
    habit_id: int, current_user: int, session: AsyncSession, *, windowed: bool = True
) -> Habit:
    """Eager-load a habit with goals + completions enforcing the 404 / 403 split.

    ``windowed=True`` (the habit GETs) trims embedded completions to the
    rolling transport window (issue #294); ``windowed=False`` keeps the
    full history for all-time consumers like the Habit Story.
    """
    loader = (
        habit_with_recent_completions(_recent_completions_cutoff(), current_user)
        if windowed
        else HABIT_WITH_GOALS_AND_COMPLETIONS
    )
    # ``populate_existing``: the windowed and full loaders disagree about
    # what ``goal.completions`` holds, and SQLAlchemy will not re-populate
    # an already-loaded collection on the same session.  Without this, the
    # first loader to run would silently win for every later call sharing
    # the session (issue #294).
    statement = (
        select(Habit)
        .where(Habit.id == habit_id)
        .options(loader)
        .execution_options(populate_existing=True)
    )
    result = await session.execute(statement)
    habit = result.scalars().first()
    if habit is None:
        raise not_found("habit")
    if habit.user_id != current_user:
        log_ownership_denied("habit", habit_id, current_user)
        raise forbidden("forbidden")
    return habit


@router.put("/{habit_id}/goals/units", response_model=list[GoalSchema])
async def update_goal_units(
    payload: GoalUnitsUpdate,
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    habit: Annotated[Habit, Depends(require_owned_habit)],
) -> list[Goal]:
    """Update the shared unit fields on every goal of the habit atomically.

    Issue #289: the GoalUnitEditor previously fanned out one
    ``PUT /goals/{id}`` per tier, so a mid-sequence failure left tiers
    with mismatched units server-side.  A single transaction here makes
    the all-tiers invariant atomic: either every goal moves to the new
    unit fields or none do.  Tier identity and per-tier targets are
    deliberately untouched.

    A habit a timer logs to stays on ``minutes``/``sessions``, per day or per
    week (#3150); anything else is a 422 that writes nothing.
    """
    await assert_units_allowed_if_linked(
        session,
        user_id=current_user,
        habit_id=cast("int", habit.id),
        target_unit=payload.target_unit,
        frequency_unit=payload.frequency_unit,
    )
    result = await session.execute(select(Goal).where(Goal.habit_id == habit.id))
    goals = list(result.scalars().all())
    for goal in goals:
        goal.target_unit = payload.target_unit
        goal.frequency = payload.frequency
        goal.frequency_unit = payload.frequency_unit
        session.add(goal)
    await session.commit()
    for goal in goals:
        await session.refresh(goal)
    logger.info(
        "goal_units_updated",
        extra={"user_id": current_user, "habit_id": habit.id, "goal_count": len(goals)},
    )
    return goals


@router.get("/{habit_id}/story", response_model=HabitStoryResponse)
async def get_habit_story(
    habit_id: RowIdPath,
    response: Response,
    current_user: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    user_tz: Annotated[str, Depends(current_user_timezone)],
) -> HabitStoryResponse:
    """Return owned lifetime habit history with explicit cadence and timing coverage."""
    habit = await _get_habit_with_completions(habit_id, current_user, session, windowed=False)
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"
    return await read_habit_story(session, habit, current_user, user_tz)
