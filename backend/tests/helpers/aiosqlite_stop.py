"""Let an aiosqlite connection be stopped twice without hanging its event loop.

Cancelling a query mid-flight makes SQLAlchemy close its aiosqlite connection
in a shielded task and, because the caller was cancelled, stop the connection
by force as well. The connection's worker thread exits at the first stop. The
closing task then stops it a second time and waits for an answer from a thread
that is gone, so whatever drains the loop at shutdown waits for ever.

The app does exactly this when a lifespan ends while a recovery loop or the
vault pass tick is reading, which froze the suite now and then with every
worker idle. Production is not affected: it runs on asyncpg.
"""

from __future__ import annotations

import asyncio
from typing import Any
from unittest.mock import patch
from weakref import WeakKeyDictionary

from aiosqlite import Connection

_Answer = asyncio.Future[Any] | None

_STOP = Connection.stop
#: What the worker thread owes each stopped connection's first stop.
_FIRST_STOPS: WeakKeyDictionary[Connection, _Answer] = WeakKeyDictionary()


def _stop_once(connection: Connection) -> _Answer:
    """Stop ``connection``, or answer with the first stop if it already was."""
    if connection not in _FIRST_STOPS:
        _FIRST_STOPS[connection] = _STOP(connection)
    return _FIRST_STOPS[connection]


def stop_each_connection_once() -> None:
    """Install the guard for the life of the process."""
    patch.object(Connection, "stop", _stop_once).start()
