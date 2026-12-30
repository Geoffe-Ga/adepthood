"""A connection closed and force-stopped at once must not hang the loop (#4088)."""

from __future__ import annotations

import asyncio

import aiosqlite
import pytest

# Far longer than closing an in-memory database takes, far shorter than the
# suite's own five-minute stall limit.
_CLOSE_WITHIN_SECONDS = 10


@pytest.mark.asyncio
async def test_a_close_cancelled_after_a_forced_stop_still_ends() -> None:
    """The order SQLAlchemy leaves behind when a query is cancelled at shutdown."""
    connection = await aiosqlite.connect(":memory:")
    closing = asyncio.create_task(connection.close())
    await asyncio.sleep(0)

    connection.stop()
    closing.cancel()
    done, _ = await asyncio.wait({closing}, timeout=_CLOSE_WITHIN_SECONDS)

    assert done == {closing}


@pytest.mark.asyncio
async def test_stopping_a_closed_connection_asks_its_thread_nothing_more() -> None:
    """The second stop answers with the first, which the thread already settled."""
    connection = await aiosqlite.connect(":memory:")
    await asyncio.wait_for(connection.close(), _CLOSE_WITHIN_SECONDS)

    again = connection.stop()

    assert again is not None
    assert again.done()
