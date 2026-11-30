"""A recovered run whose vault client cannot be resolved is set aside, not fatal (#3897).

The recovery scan resumes every abandoned pipeline row it claims, one account
after another, and resuming a row starts by resolving that account's vault
client. Since the scan runs on the 30-second recovery loop (#3864), a resolver
that raised -- a stored connection that no longer decodes, a configuration
deleted under the row -- used to end the whole tick, releasing every later claim
with it. One account's broken vault then stalled recovery for every account
behind it in scan order, on every tick, for as long as the breakage lasted.

So the failure is wrapped here as :class:`RunClientUnresolvedError`, naming the
run and the account only, and the scan sets that run aside in one ids-only line
(:data:`UNRESOLVED_EVENT`). The exception's message is never logged and no
traceback is attached: a resolver's error can quote the stored connection it
could not read.

The run keeps the claim the scan just stamped on it. Nobody heartbeats that
claim, so it goes stale after the scan's own horizon and the row is offered
again then -- a retry every stale horizon rather than every tick, with no
schema of its own and nothing to clean up once the account's vault is fixed.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Final

from sqlalchemy.ext.asyncio import AsyncSession

if TYPE_CHECKING:
    from domain.creek_vault import CreekVaultPipelineClient

_LOGGER = logging.getLogger(__name__)

#: The one line a set-aside run leaves, as an event name with ids only.
UNRESOLVED_EVENT: Final[str] = "creek vault pipeline set aside a run whose vault it cannot resolve"


class RunClientUnresolvedError(Exception):
    """One claimed run's vault client could not be resolved; carries ids only."""

    def __init__(self, *, run_id: int, user_id: int, error: str) -> None:
        """Keep the run, the account and the resolver's error class -- never its message."""
        super().__init__(f"vault client for run {run_id} could not be resolved ({error})")
        self.run_id = run_id
        self.user_id = user_id
        self.error = error


async def resolve_run_client(
    resolve: Callable[[AsyncSession, int], Awaitable[CreekVaultPipelineClient]],
    session: AsyncSession,
    *,
    run_id: int,
    user_id: int,
) -> CreekVaultPipelineClient:
    """Resolve ``user_id``'s client for ``run_id``; any failure names only the run."""
    try:
        return await resolve(session, user_id)
    except Exception as failure:
        raise RunClientUnresolvedError(
            run_id=run_id, user_id=user_id, error=type(failure).__name__
        ) from failure


def log_unresolved(unresolved: RunClientUnresolvedError) -> None:
    """Say, by id, which run was set aside and what kind of error held it back."""
    _LOGGER.warning(
        UNRESOLVED_EVENT,
        extra={
            "run_id": unresolved.run_id,
            "user_id": unresolved.user_id,
            "error": unresolved.error,
        },
    )
