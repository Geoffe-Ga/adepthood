"""What waiting on the account barrier costs the application pool (#2914).

#2642's review raised, and never confirmed, that a handler waiting on
:func:`services.account_egress_barrier.hold_account` may hold a pooled request
connection while it waits, so that enough waiters could exhaust the pool while
the barrier's holder needs it to make progress. These tests are the
measurement, against real PostgreSQL and a deliberately tiny pool:

* **The crux.** With this codebase's session factory settings, ``commit()``
  hands the request connection back to the pool and the next statement checks
  one out afresh. SQLAlchemy documents this as the ``Session`` releasing its
  connection when its transaction ends ("Managing Transactions", *Session
  Basics*); the first test shows it holds here rather than citing it.
* **Waiters do hold a connection.** Every authenticated request reads the
  token's revocation and the account's state on the request session
  (:func:`routers.auth.get_current_user`), and that read opens a transaction.
  A site whose first act is the barrier -- ``PUT /corpus/consent/{source}`` --
  therefore enters it with a connection checked out, and so does
  ``POST /journal/``, whose ``refresh`` after its commit opens another.
* **The holder is never starved.** The holder's own critical section commits
  (the liveness read inside the barrier ends with one), returning its
  connection and taking one back; it never needs a second at once. So with the
  pool *fully* pinned by waiters on the same account, the holder still
  finishes, and so does everyone behind it: there is no deadlock.
* **Who does wait is a different account.** While the pool is pinned, a
  request for an account nobody is contending for cannot check out a
  connection until a waiter lets go. The cost of the pinning lands on
  neighbours, bounded by the pool timeout, and only once one account has as
  many concurrent barriered requests in a worker as the pool has connections.
"""

from __future__ import annotations

import asyncio
import contextlib
from contextlib import asynccontextmanager
from http import HTTPStatus
from typing import TYPE_CHECKING, Final

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool, QueuePool
from sqlmodel import SQLModel

from database import async_session_factory, get_session
from main import app
from routers import corpus, journal
from services.account_egress_barrier import account_egress_barrier
from tests.helpers.feedback_triage import make_account

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterator, Callable
    from contextlib import AbstractAsyncContextManager

    from httpx import Response
    from sqlalchemy.ext.asyncio import AsyncEngine

pytestmark = pytest.mark.integration

#: Two connections: one per waiter below, so both waiting pins the whole pool.
_POOL_CAPACITY: Final = 2
#: Far longer than any test here takes, so a request that waits on the pool is
#: seen waiting rather than failing with a pool timeout.
_POOL_TIMEOUT_SECONDS: Final = 20.0
#: How long a request that cannot check out a connection is watched not finish.
_STARVED_PROBE_SECONDS: Final = 0.5
#: How long to wait for the waiters to have pinned the pool before failing.
_PIN_DEADLINE_SECONDS: Final = 10.0
_CONSENT_PATH: Final = "/corpus/consent/journal"
_CONSENT_LIST_PATH: Final = "/corpus/consent"


class _TinyPool:
    """A client whose requests each draw their own session from a two-connection pool."""

    def __init__(
        self,
        engine: AsyncEngine,
        factory: async_sessionmaker[AsyncSession],
        client: AsyncClient,
    ) -> None:
        """Hold the pooled engine, the factory the requests draw from, and the client."""
        self.engine = engine
        self.factory = factory
        self.client = client

    def checked_out(self) -> int:
        """How many of the pool's connections are handed out right now."""
        pool = self.engine.sync_engine.pool
        assert isinstance(pool, QueuePool), "a counting pool is what makes this a measurement"
        return pool.checkedout()


@pytest_asyncio.fixture
async def tiny_pool(pg_database_url: str) -> AsyncGenerator[_TinyPool, None]:
    """The real app on a pool of :data:`_POOL_CAPACITY`, a session per request.

    Writes are committed for real, as in ``pair``, so teardown truncates.
    """
    engine = create_async_engine(
        pg_database_url,
        pool_size=_POOL_CAPACITY,
        max_overflow=0,
        pool_timeout=_POOL_TIMEOUT_SECONDS,
    )
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    async def _per_request_session() -> AsyncGenerator[AsyncSession, None]:
        async with factory() as session:
            yield session

    app.dependency_overrides[get_session] = _per_request_session
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            yield _TinyPool(engine, factory, client)
    finally:
        app.dependency_overrides.clear()
        names = ", ".join(f'"{table.name}"' for table in SQLModel.metadata.sorted_tables)
        async with engine.begin() as connection:
            await connection.execute(text(f"TRUNCATE {names} RESTART IDENTITY CASCADE"))
        await engine.dispose()


@asynccontextmanager
async def _barrier_held_elsewhere(pg_database_url: str, user_id: int) -> AsyncIterator[None]:
    """Hold ``user_id``'s barrier from a session that owns no pooled connection."""
    engine = create_async_engine(pg_database_url, poolclass=NullPool)
    try:
        async with (
            AsyncSession(engine) as session,
            account_egress_barrier.hold(session, user_id),
        ):
            yield
    finally:
        await engine.dispose()


async def _pool_pinned(tiny_pool: _TinyPool) -> None:
    """Return once every pooled connection is checked out; fail if that never happens.

    Woken by the pool's own ``checkout`` event, which fires on this thread
    inside the event loop, so nothing here polls.
    """
    pinned = asyncio.Event()

    def _on_checkout(*_: object) -> None:
        if tiny_pool.checked_out() == _POOL_CAPACITY:
            pinned.set()

    pool = tiny_pool.engine.sync_engine.pool
    event.listen(pool, "checkout", _on_checkout)
    try:
        _on_checkout()
        async with asyncio.timeout(_PIN_DEADLINE_SECONDS):
            await pinned.wait()
    finally:
        event.remove(pool, "checkout", _on_checkout)


@pytest.mark.asyncio
async def test_a_commit_hands_the_request_connection_back_to_the_pool(
    tiny_pool: _TinyPool,
) -> None:
    """The crux: under this codebase's factory settings a commit ends the checkout."""
    settings = {key: value for key, value in async_session_factory.kw.items() if key != "bind"}
    factory = async_sessionmaker(tiny_pool.engine, **settings)

    async with factory() as session:
        await session.execute(text("SELECT 1"))
        assert session.in_transaction()
        assert tiny_pool.checked_out() == 1

        await session.commit()
        assert not session.in_transaction()
        assert tiny_pool.checked_out() == 0

        await session.execute(text("SELECT 1"))
        assert tiny_pool.checked_out() == 1


@pytest.mark.asyncio
async def test_both_named_sites_enter_the_barrier_holding_a_pooled_connection(
    tiny_pool: _TinyPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The measured state at the barrier, not a property anyone should rely on.

    If either site is changed to end its transaction before the barrier, this
    is the test that says so, and it should then be updated to pin the new
    state rather than deleted.
    """
    entered: dict[str, tuple[bool, int]] = {}

    def _recording(
        site: str, real: Callable[..., AbstractAsyncContextManager[None]]
    ) -> Callable[..., AbstractAsyncContextManager[None]]:
        @asynccontextmanager
        async def _hold(session: AsyncSession, user_id: int, **kwargs: str) -> AsyncIterator[None]:
            entered.setdefault(site, (session.in_transaction(), tiny_pool.checked_out()))
            async with real(session, user_id, **kwargs):
                yield

        return _hold

    monkeypatch.setattr(corpus, "hold_account", _recording("consent", corpus.hold_account))
    monkeypatch.setattr(journal, "hold_account", _recording("journal", journal.hold_account))
    async with tiny_pool.factory() as seeding:
        account = await make_account(seeding, "barrier-pool-sites@example.com")

    consent = await tiny_pool.client.put(
        _CONSENT_PATH, json={"granted": True}, headers=account.headers
    )
    created = await tiny_pool.client.post(
        "/journal/", json={"message": "a line"}, headers=account.headers
    )

    assert consent.status_code == HTTPStatus.OK
    assert created.status_code == HTTPStatus.CREATED
    assert entered == {"consent": (True, 1), "journal": (True, 1)}


@pytest.mark.asyncio
async def test_waiters_pin_the_pool_but_the_holder_and_its_queue_still_finish(
    tiny_pool: _TinyPool, pg_database_url: str
) -> None:
    """A pool full of one account's waiters starves a neighbour, never the holder.

    Two consent writes for one account wait on its barrier and between them
    hold every connection. A request for another account then cannot even
    authenticate. Once the barrier is let go, the first waiter becomes the
    holder and does its database work on the connection it gives back and
    takes again at each commit; nothing deadlocks, and every request answers.
    """
    async with tiny_pool.factory() as seeding:
        contended = await make_account(seeding, "barrier-pool-contended@example.com")
        neighbour = await make_account(seeding, "barrier-pool-neighbour@example.com")
    assert tiny_pool.checked_out() == 0

    async with _barrier_held_elsewhere(pg_database_url, contended.user_id):
        waiters = [
            asyncio.create_task(
                tiny_pool.client.put(
                    _CONSENT_PATH, json={"granted": granted}, headers=contended.headers
                )
            )
            for granted in (True, False)
        ]
        await _pool_pinned(tiny_pool)
        starved = asyncio.create_task(
            tiny_pool.client.get(_CONSENT_LIST_PATH, headers=neighbour.headers)
        )
        done, _ = await asyncio.wait([starved, *waiters], timeout=_STARVED_PROBE_SECONDS)
        assert done == set(), "nothing can finish while the barrier holds and the pool is pinned"

    answers: list[Response] = []
    try:
        answers = await asyncio.gather(*waiters, starved)
    finally:
        for task in (*waiters, starved):
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    assert [answer.status_code for answer in answers] == [HTTPStatus.OK] * 3
    assert tiny_pool.checked_out() == 0
