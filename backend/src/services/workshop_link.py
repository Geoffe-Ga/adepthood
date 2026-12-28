"""The tie between an Adepthood account and a Workshop (Clerk) user (ADR 0016).

A link is one ``authidentity`` row whose subject is the Clerk user id. This
module is the only reader and writer of those rows; it takes a Clerk user id
that :mod:`services.clerk_sessions` has already proven and never judges one.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final

from sqlalchemy import delete, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.auth_identity import AuthIdentity, AuthProvider
from models.user import User

__all__ = [
    "HabitAccess",
    "LinkOutcome",
    "allow_habits",
    "find_habit_access",
    "find_linked_user_id",
    "forget_workshop_links",
    "habits_allowed",
    "has_workshop_link",
    "link_workshop_account",
    "stop_habits",
    "unlink_workshop_account",
]

# Every bcrypt digest starts with this. An account that has never had a password
# must store something else here: that is what tells ``unlink`` the Workshop is
# its only way in. No route makes such an account yet; the import and Workshop
# sign-up phases of ADR 0016 will.
_BCRYPT_PREFIX: Final = "$2"


class LinkOutcome(enum.Enum):
    """What became of a request to link."""

    LINKED = enum.auto()
    #: Another Adepthood account holds this Clerk user.
    IN_USE = enum.auto()
    #: This account is linked to a different Clerk user.
    ALREADY_LINKED = enum.auto()


async def find_linked_user_id(session: AsyncSession, clerk_user_id: str) -> int | None:
    """Return the account ``clerk_user_id`` is linked to, or ``None``."""
    result = await session.execute(
        select(AuthIdentity.user_id).where(
            AuthIdentity.provider == AuthProvider.CLERK, AuthIdentity.subject == clerk_user_id
        )
    )
    return result.scalar_one_or_none()


async def has_workshop_link(session: AsyncSession, user_id: int) -> bool:
    """Whether this account is linked to any Workshop account."""
    return AuthProvider.CLERK in await _providers(session, user_id)


async def _providers(session: AsyncSession, user_id: int) -> set[str]:
    result = await session.execute(
        select(AuthIdentity.provider).where(AuthIdentity.user_id == user_id)
    )
    return set(result.scalars())


async def link_workshop_account(
    session: AsyncSession, user_id: int, clerk_user_id: str
) -> LinkOutcome:
    """Tie ``clerk_user_id`` to ``user_id`` unless either is already tied elsewhere.

    Linking what is already linked succeeds. The unique rule on
    ``(provider, subject)`` settles a race for one Clerk user; the loser is
    judged again against the row the winner wrote. Nothing in the table says one
    account holds one Clerk user, so the account's own row is locked while that
    is judged and written (#4176).
    """
    email = await _lock_account(session, user_id)
    holder = await find_linked_user_id(session, clerk_user_id)
    if holder is not None:
        return _judge_holder(holder, user_id)
    if await has_workshop_link(session, user_id):
        return LinkOutcome.ALREADY_LINKED
    if await _insert(session, user_id, clerk_user_id, email):
        return LinkOutcome.LINKED
    return _judge_holder(await find_linked_user_id(session, clerk_user_id), user_id)


def _judge_holder(holder: int | None, user_id: int) -> LinkOutcome:
    return LinkOutcome.LINKED if holder == user_id else LinkOutcome.IN_USE


async def _lock_account(session: AsyncSession, user_id: int) -> str:
    """Hold this account until the caller's transaction ends, and return its email."""
    result = await session.execute(select(User.email).where(User.id == user_id).with_for_update())
    return result.scalar_one()


async def _insert(session: AsyncSession, user_id: int, clerk_user_id: str, email: str) -> bool:
    """Write the link; ``False`` when somebody else's insert won.

    A Clerk session token names no email address, so ``email_at_link_time`` is
    the account's own: whose decision the link was, which is what the column is
    there to answer.
    """
    session.add(
        AuthIdentity(
            user_id=user_id,
            provider=AuthProvider.CLERK,
            subject=clerk_user_id,
            email_at_link_time=email,
        )
    )
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return False
    return True


async def unlink_workshop_account(session: AsyncSession, user_id: int) -> bool:
    """Remove this account's link; ``False`` when it is the only way to sign in.

    Removing a link that is not there succeeds, so a retry is harmless.
    """
    providers = await _providers(session, user_id)
    if AuthProvider.CLERK not in providers:
        return True
    if providers == {AuthProvider.CLERK} and not await _has_password(session, user_id):
        return False
    await forget_workshop_links(session, user_id)
    await session.commit()
    return True


async def _has_password(session: AsyncSession, user_id: int) -> bool:
    result = await session.execute(select(User.password_hash).where(User.id == user_id))
    return result.scalar_one().startswith(_BCRYPT_PREFIX)


async def forget_workshop_links(session: AsyncSession, user_id: int) -> None:
    """Delete this account's Workshop links in the caller's transaction."""
    await session.execute(
        delete(AuthIdentity).where(
            col(AuthIdentity.user_id) == user_id,
            col(AuthIdentity.provider) == AuthProvider.CLERK,
        )
    )


# ── What a link lets Habit Goblin do (#4185) ──────────────────────────────────


@dataclass(frozen=True)
class HabitAccess:
    """A linked, active account, and whether its owner lets Habit Goblin use its habits."""

    user_id: int
    allowed: bool


async def find_habit_access(session: AsyncSession, clerk_user_id: str) -> HabitAccess | None:
    """Return the active account ``clerk_user_id`` is linked to, or ``None``.

    Read on every request Habit Goblin makes, so turning the switch off or
    unlinking is felt by the very next one.
    """
    result = await session.execute(
        select(AuthIdentity.user_id, AuthIdentity.habits_allowed_at)
        .join(User, col(User.id) == col(AuthIdentity.user_id))
        .where(
            AuthIdentity.provider == AuthProvider.CLERK,
            AuthIdentity.subject == clerk_user_id,
            col(User.is_active).is_(True),
            col(User.deleted_at).is_(None),
        )
    )
    row = result.one_or_none()
    return None if row is None else HabitAccess(user_id=row[0], allowed=row[1] is not None)


async def habits_allowed(session: AsyncSession, user_id: int) -> bool:
    """Whether this account's owner lets Habit Goblin use its habits."""
    result = await session.execute(
        select(AuthIdentity.id).where(
            AuthIdentity.user_id == user_id,
            AuthIdentity.provider == AuthProvider.CLERK,
            col(AuthIdentity.habits_allowed_at).is_not(None),
        )
    )
    return result.first() is not None


async def allow_habits(session: AsyncSession, user_id: int) -> bool:
    """Record the owner's yes on their link; ``False`` when there is no link.

    A second yes keeps the first one's time.
    """
    if not await has_workshop_link(session, user_id):
        return False
    await _set_habits_allowed(session, user_id, datetime.now(UTC))
    return True


async def stop_habits(session: AsyncSession, user_id: int) -> None:
    """Take the yes back. Taking back what was never given succeeds."""
    await _set_habits_allowed(session, user_id, None)


async def _set_habits_allowed(session: AsyncSession, user_id: int, at: datetime | None) -> None:
    change = (
        update(AuthIdentity)
        .where(
            col(AuthIdentity.user_id) == user_id,
            col(AuthIdentity.provider) == AuthProvider.CLERK,
        )
        .values(habits_allowed_at=at)
    )
    if at is not None:
        change = change.where(col(AuthIdentity.habits_allowed_at).is_(None))
    await session.execute(change)
    await session.commit()
