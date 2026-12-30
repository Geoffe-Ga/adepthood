"""The one way to lock a person's running Return arc (#3954).

Every writer that moves a running arc -- the lifecycle routes under
``/metta-return`` and the Settings Restart under ``/stages`` -- takes this lock
BEFORE the ``StageProgress`` row lock, so two of them racing for the same
person queue rather than deadlock.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlmodel import col, select

from models.metta_return_arc import MettaReturnArc

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

__all__ = ["active_arc_for_update"]


async def active_arc_for_update(session: AsyncSession, user_id: int) -> MettaReturnArc | None:
    """Return the caller's active (``left_at IS NULL``) arc under a row lock, or None.

    Selecting by owner *and* active-ness in one ``FOR UPDATE`` query means a
    caller can only ever lock their own arc: another user's arc is invisible
    here, so cross-user lifecycle calls fall through to the same 404 as a
    genuinely missing arc.
    """
    result = await session.execute(
        select(MettaReturnArc)
        .where(
            col(MettaReturnArc.user_id) == user_id,
            col(MettaReturnArc.left_at).is_(None),
        )
        .with_for_update()
    )
    return result.scalars().first()
