"""What a detached vault ladder does when it cannot order its next dial (#3864).

The detached ladder takes the account's egress barrier around every dial it
makes. That barrier refuses -- ``503``, before anything is sent -- when its lock
connection will not open, and an async driver can surface a broken socket as a
bare :class:`OSError` rather than a database error. Either one used to end the
continuation's task as a logged fault, which is the right outcome for neither:
nothing reached the vault, and the pass itself is fine.

So the chain *yields*: it says so in one content-free line and returns. Its
caller releases the claim on the way out (or, if the database is the thing that
broke, the claim stops beating and goes stale), the row stays ``attempted`` with
its job id, and the recovery loop -- which runs in every worker, not only at
process start -- takes the pass back from the stage it recorded.

Unlike a corpus sort or a bulk upload's driver (#3675), the run is not failed
here: a pipeline row is a durable promise the vault may already be keeping,
and the job it names is still worth polling once the barrier answers again.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable
from typing import Final

from fastapi import HTTPException

_LOGGER = logging.getLogger(__name__)

#: The one line a yielding chain leaves, as an event name with ids only.
YIELDED_EVENT: Final[str] = "creek vault pipeline yielded its pass to recovery"


async def yield_when_ordering_fails(climb: Awaitable[None], *, user_id: int) -> None:
    """Await ``climb``; a refused barrier or a broken socket ends it for recovery to resume."""
    try:
        await climb
    except HTTPException as refusal:
        _LOGGER.warning(YIELDED_EVENT, extra={"user_id": user_id, "status": refusal.status_code})
    except OSError:
        _LOGGER.warning(YIELDED_EVENT, extra={"user_id": user_id, "status": None})
