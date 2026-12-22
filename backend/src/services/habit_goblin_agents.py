"""Who may connect Habit Goblin to their Adepthood habits, and what holds them there (ADR 0015).

Habit Goblin's Adepthood-facing MCP address is a second kind of address this
authorization server signs tokens for (:func:`services.oauth_authorization.
habit_goblin_resource`). A person's vault is theirs because a row says so; the
Habit Goblin address is one shared address, so *which accounts* may name it is
a deployment decision, made here.

**Off until listed.** ``HABIT_GOBLIN_AGENT_PILOT_USER_IDS`` is a short
comma-separated list of account ids. An account not on it cannot approve Habit
Goblin, cannot exchange a code for it, cannot refresh, and is refused by the
habit API, so nobody's behaviour changes until they are added (ADR 0015 D10).
A list that cannot be read admits nobody: a typo closes the door.

**The same list at every step.** Removing an account from the list ends its
access at its next request, without waiting for a token to expire, because the
habit API asks :func:`account_in_pilot` on every call.
"""

from __future__ import annotations

import os
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession

from services.oauth_authorization import account_vault_resource, habit_goblin_resource

#: The accounts that may connect Habit Goblin, as comma-separated account ids.
PILOT_USER_IDS_ENV_VAR: Final = "HABIT_GOBLIN_AGENT_PILOT_USER_IDS"

#: Past this many accounts the list is a rollout, which is a separate decision.
MAX_PILOT_ACCOUNTS: Final = 100


def _bounded(ids: frozenset[int]) -> bool:
    """Every id names a real account, and the list is small enough to be a pilot."""
    return len(ids) <= MAX_PILOT_ACCOUNTS and all(value > 0 for value in ids)


def pilot_user_ids() -> frozenset[int]:
    """The accounts on the list, or nobody when it is unset or cannot be read."""
    raw = os.getenv(PILOT_USER_IDS_ENV_VAR, "").strip()
    if not raw:
        return frozenset()
    try:
        ids = frozenset(int(item.strip()) for item in raw.split(","))
    except ValueError:
        return frozenset()
    return ids if _bounded(ids) else frozenset()


def account_in_pilot(user_id: int) -> bool:
    """Whether ``user_id`` may use the Habit Goblin address while it is configured."""
    return habit_goblin_resource() is not None and user_id in pilot_user_ids()


def is_habit_goblin_resource(resource: str) -> bool:
    """Whether ``resource`` is the configured Habit Goblin address."""
    return resource == habit_goblin_resource()


async def account_may_name(session: AsyncSession, user_id: int, resource: str) -> bool:
    """Whether ``user_id`` may be issued a token whose audience is ``resource``.

    The Habit Goblin address is judged first and by the list alone, so a vault
    connected at a look-alike address can never be a second way to reach it.
    Anything else must be the account's own vault, as before.
    """
    if is_habit_goblin_resource(resource):
        return account_in_pilot(user_id)
    return await account_vault_resource(session, user_id) == resource
