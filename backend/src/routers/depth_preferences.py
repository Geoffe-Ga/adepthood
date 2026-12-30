"""Depth-preference endpoints for the optional program rings.

A user records which self-chosen depths — habit scaffolding, the practice
ramp, the course reading, and the Digital Sangha — they have enabled, and
(#4017) whether the Journal, Prompts and Map screens are shown. Nothing
is gated; these toggles simply let the user quiet rings they have not chosen.
The caller is resolved from their JWT, so only that user's own row is read or
mutated: no ``user_id`` is ever accepted from the body or path.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from domain.depth_preferences import ensure_depth_preferences, keeps_a_screen
from error_responses import build_router
from errors import unprocessable
from models.user_depth_preferences import UserDepthPreferences
from routers.auth import get_current_user
from schemas.depth_preferences import DepthPreferencesResponse, DepthPreferencesUpdate

router = build_router(prefix="/depth-preferences", tags=["depth-preferences"])

#: The 422 detail for an update that would hide every one of the six screens.
AT_LEAST_ONE_SCREEN_REQUIRED = "at_least_one_screen_required"


def _to_response(preferences: UserDepthPreferences) -> DepthPreferencesResponse:
    """Project a stored row onto the response DTO (never ``user_id``)."""
    return DepthPreferencesResponse(
        enable_habits=preferences.enable_habits,
        enable_practices=preferences.enable_practices,
        enable_course=preferences.enable_course,
        enable_sangha=preferences.enable_sangha,
        enable_journal=preferences.enable_journal,
        enable_prompts=preferences.enable_prompts,
        enable_map=preferences.enable_map,
    )


@router.get("", response_model=DepthPreferencesResponse)
async def get_depth_preferences(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DepthPreferencesResponse:
    """Return the caller's depth preferences, provisioning all-true on first access.

    Idempotent: repeated calls return the same state and never create a
    duplicate row.
    """
    preferences = await ensure_depth_preferences(session, user_id)
    return _to_response(preferences)


@router.patch("", response_model=DepthPreferencesResponse)
async def update_depth_preferences(
    payload: DepthPreferencesUpdate,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DepthPreferencesResponse:
    """Partially update the caller's ring toggles and return the full new state.

    Only the fields present in the request are applied; unspecified rings keep
    their stored value. An empty body is rejected upstream (422) by
    :class:`~schemas.depth_preferences.DepthPreferencesUpdate`. A payload that
    would leave none of the six screens on is refused (422) before anything is
    written, so the user always keeps somewhere to land.
    """
    preferences = await ensure_depth_preferences(session, user_id)
    changes: dict[str, bool] = payload.model_dump(exclude_unset=True)
    if not keeps_a_screen(preferences, changes):
        raise unprocessable(AT_LEAST_ONE_SCREEN_REQUIRED)
    for field, value in changes.items():
        setattr(preferences, field, value)
    session.add(preferences)
    await session.commit()
    await session.refresh(preferences)
    return _to_response(preferences)
