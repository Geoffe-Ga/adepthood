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

The corpus-sort and bulk-import recovery loops had the same shape and take the
same containment (#3904): :func:`unresolved_run_client` wraps whichever resolver
they hold, and each loop logs its own event through :func:`log_unresolved`. A
run they set aside keeps the lease the loop just stamped, which nobody beats,
so it too comes back once per stale horizon. The resolver's error is named by
:func:`telemetry_safety.exception_type_name`, module-qualified as a traceback
would print it.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING, Final

from sqlalchemy.ext.asyncio import AsyncSession

from telemetry_safety import exception_type_name

if TYPE_CHECKING:
    from domain.creek_vault import CreekVaultClient, CreekVaultPipelineClient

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


@contextmanager
def unresolved_run_client(*, run_id: int, user_id: int) -> Iterator[None]:
    """Turn a failure resolving ``user_id``'s client for ``run_id`` into one naming the run."""
    try:
        yield
    except Exception as failure:
        raise RunClientUnresolvedError(
            run_id=run_id, user_id=user_id, error=exception_type_name(failure)
        ) from failure


async def resolve_run_client(
    resolve: Callable[[AsyncSession, int], Awaitable[CreekVaultPipelineClient]],
    session: AsyncSession,
    *,
    run_id: int,
    user_id: int,
) -> CreekVaultPipelineClient:
    """Resolve ``user_id``'s client for ``run_id``; any failure names only the run."""
    with unresolved_run_client(run_id=run_id, user_id=user_id):
        return await resolve(session, user_id)


async def resolve_or_set_aside(
    resolve: Callable[[AsyncSession, int], Awaitable[CreekVaultClient]],
    session: AsyncSession,
    *,
    run_id: int,
    user_id: int,
    event: str,
) -> CreekVaultClient | None:
    """Resolve a recovered run's client, or set the run aside as ``event`` and answer ``None``.

    The recovery loops' own door (#3904): a failure rolls back whatever the
    resolver left open on ``session``, so the loop can go on to its next run,
    and is logged by id only.
    """
    try:
        with unresolved_run_client(run_id=run_id, user_id=user_id):
            return await resolve(session, user_id)
    except RunClientUnresolvedError as unresolved:
        await session.rollback()
        log_unresolved(unresolved, event)
        return None


def log_unresolved(unresolved: RunClientUnresolvedError, event: str = UNRESOLVED_EVENT) -> None:
    """Say, as ``event`` and by id, which run was set aside and what kind of error held it back."""
    _LOGGER.warning(
        event,
        extra={
            "run_id": unresolved.run_id,
            "user_id": unresolved.user_id,
            "error": unresolved.error,
        },
    )
