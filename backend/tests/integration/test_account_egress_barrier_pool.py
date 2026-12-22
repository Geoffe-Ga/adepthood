"""What waiting on the account barrier costs the application pool (#2914).

#2642's review raised, and never confirmed, that a handler waiting on
:func:`services.account_egress_barrier.hold_account` may hold a pooled request
connection while it waits. Measured here against real PostgreSQL and a
deliberately tiny pool, it did:

* **The crux.** With this codebase's session factory settings, ``commit()``
  hands the request connection back to the pool and the next statement checks
  one out afresh. SQLAlchemy documents this as the ``Session`` releasing its
  connection when its transaction ends ("Managing Transactions", *Session
  Basics*); the first test shows it holds here rather than citing it.
* **Waiters held a connection.** Every authenticated request reads the token's
  revocation and the account's state on the request session
  (:func:`routers.auth.get_current_user`), and that read opens a transaction.
  ``PUT /corpus/consent/{source}`` entered the barrier with it still open, and
  ``POST /journal/`` with the one its post-commit ``refresh`` opened.
* **The cost landed on neighbours, never on the holder.** The holder's own
  critical section commits, so it never needed a second connection and nothing
  deadlocked; but once one account had as many waiters as the pool had
  connections, a request for any other account could not authenticate.

``hold_account`` now ends the caller's transaction before it waits. These tests
pin that state at the wait itself and the consequence that matters: more
waiters than the pool holds, and every other account still served.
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
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool, QueuePool
from sqlmodel import SQLModel

from database import async_session_factory, get_session
from main import app
from services.account_egress_barrier import account_egress_barrier
from tests.helpers.feedback_triage import make_account

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable

    from httpx import Response
    from sqlalchemy.ext.asyncio import AsyncEngine

    from services.voice_draft_privacy import OnUnavailable

pytestmark = pytest.mark.integration

#: Two connections, so a handful of waiters on one account outnumbers the pool.
_POOL_CAPACITY: Final = 2
#: One more waiter on the contended account than the pool has connections:
#: before #2914's fix the last of them could not check out a connection to
#: authenticate, so it never reached the barrier at all.
_WAITERS: Final = _POOL_CAPACITY + 1
#: Far longer than any test here takes, so a request that waits on the pool is
#: seen waiting rather than failing with a pool timeout.
_POOL_TIMEOUT_SECONDS: Final = 20.0
#: How long to wait for the waiters to reach the barrier, or a neighbour to
#: answer, before failing.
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


def _recording_barrier_entries(
    monkeypatch: pytest.MonkeyPatch, tiny_pool: _TinyPool
) -> tuple[list[tuple[bool, int]], Callable[[int], Awaitable[None]]]:
    """Record each request's state as it reaches the barrier's wait, and await a count.

    Patched on the barrier itself rather than on ``hold_account``, so what is
    recorded is the state *at the wait* -- after anything ``hold_account`` does
    on its way in. Returns the record and a coroutine that returns once ``n``
    entries have arrived (woken by the entries themselves, never polled).
    """
    entered: list[tuple[bool, int]] = []
    arrived = asyncio.Condition()
    real_hold = account_egress_barrier.hold

    @asynccontextmanager
    async def _hold(
        session: AsyncSession,
        key: int,
        *,
        on_unavailable: OnUnavailable = "refuse",
        cross_worker: bool = True,
    ) -> AsyncIterator[None]:
        entered.append((session.in_transaction(), tiny_pool.checked_out()))
        async with arrived:
            arrived.notify_all()
        async with real_hold(
            session, key, on_unavailable=on_unavailable, cross_worker=cross_worker
        ):
            yield

    async def _until(count: int) -> None:
        try:
            async with asyncio.timeout(_PIN_DEADLINE_SECONDS), arrived:
                await arrived.wait_for(lambda: len(entered) >= count)
        except TimeoutError:
            pytest.fail(
                f"{len(entered)} of {count} requests reached the account barrier; "
                f"the rest are waiting on a pool of {_POOL_CAPACITY}"
            )

    monkeypatch.setattr(account_egress_barrier, "hold", _hold)
    return entered, _until


@pytest.mark.asyncio
async def test_both_named_sites_wait_on_the_barrier_holding_no_pooled_connection(
    tiny_pool: _TinyPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both sites #2914 named reach the barrier's wait with their transaction ended.

    Before the fix each entered it with the transaction the auth read (consent)
    or the post-commit refresh (journal) had opened, and one connection checked
    out; :func:`services.account_egress_barrier.hold_account` now ends it first.
    """
    async with tiny_pool.factory() as seeding:
        account = await make_account(seeding, "barrier-pool-sites@example.com")
    entered, _ = _recording_barrier_entries(monkeypatch, tiny_pool)

    consent = await tiny_pool.client.put(
        _CONSENT_PATH, json={"granted": True}, headers=account.headers
    )
    created = await tiny_pool.client.post(
        "/journal/", json={"message": "a line"}, headers=account.headers
    )

    assert consent.status_code == HTTPStatus.OK
    assert created.status_code == HTTPStatus.CREATED
    assert entered, "neither site reached the account barrier"
    assert set(entered) == {(False, 0)}


@pytest.mark.asyncio
async def test_waiters_on_one_account_leave_the_pool_to_everyone_else(
    tiny_pool: _TinyPool, pg_database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """More waiters than the pool has connections, and a neighbour still answers.

    One account's barrier is held by a slow holder outside the pool. Three
    consent writes for that account -- one more than the pool holds -- all
    reach the barrier's wait, which they could not before the fix: the first
    two pinned both connections and the third could not even authenticate.
    While they wait, the pool is empty and a request for another account
    answers; once the holder lets go, every waiter answers too.
    """
    async with tiny_pool.factory() as seeding:
        contended = await make_account(seeding, "barrier-pool-contended@example.com")
        neighbour = await make_account(seeding, "barrier-pool-neighbour@example.com")
    assert tiny_pool.checked_out() == 0

    waiters: list[asyncio.Task[Response]] = []
    entered: list[tuple[bool, int]] = []
    try:
        async with _barrier_held_elsewhere(pg_database_url, contended.user_id):
            entered, until = _recording_barrier_entries(monkeypatch, tiny_pool)
            waiters = [
                asyncio.create_task(
                    tiny_pool.client.put(
                        _CONSENT_PATH, json={"granted": index % 2 == 0}, headers=contended.headers
                    )
                )
                for index in range(_WAITERS)
            ]
            await until(_WAITERS)
            assert tiny_pool.checked_out() == 0, "a request waiting on the barrier pins the pool"

            neighbour_answer = await asyncio.wait_for(
                tiny_pool.client.get(_CONSENT_LIST_PATH, headers=neighbour.headers),
                timeout=_PIN_DEADLINE_SECONDS,
            )
            assert neighbour_answer.status_code == HTTPStatus.OK
            assert not any(task.done() for task in waiters), "the barrier stopped nobody"
        answers = await asyncio.gather(*waiters)
    finally:
        for task in waiters:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    # Per waiter, only its own transaction is meaningful: the pool-wide count at
    # one waiter's entry includes another still authenticating. The pool-wide
    # claim is the one asserted above, once every waiter is waiting.
    assert [in_transaction for in_transaction, _ in entered[:_WAITERS]] == [False] * _WAITERS
    assert [answer.status_code for answer in answers] == [HTTPStatus.OK] * _WAITERS
    assert tiny_pool.checked_out() == 0
