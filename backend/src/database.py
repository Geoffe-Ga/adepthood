"""Async database engine, session factory, and FastAPI dependency."""

import os
from collections.abc import AsyncGenerator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from security.pg_text_guard import register_pg_text_guard
from session_writes import register_session_write_tracking

# Installed at import rather than at app startup, and idempotently, because the
# guard has to cover every ``Session`` in the process -- the sessions this
# module hands out, and the ones the test suite builds from its own factory.
# Nothing can open a session without importing this module, which is what makes
# the coverage total; :func:`register_pg_text_guard` absorbs a repeat import.
register_pg_text_guard()
# For the same reason: the account egress barrier asks any session it is handed
# whether a write is in flight (#4076).
register_session_write_tracking()


def normalize_database_url(url: str) -> str:
    """Normalize a database URL for use with SQLAlchemy's async engine.

    Railway and other PaaS providers inject ``DATABASE_URL`` using the plain
    ``postgresql://`` or ``postgres://`` scheme. SQLAlchemy's async engine
    requires the ``postgresql+asyncpg://`` scheme. This function performs the
    conversion while leaving other schemes (e.g. ``sqlite+aiosqlite://``)
    untouched.
    """
    if url.startswith("postgres://"):
        return "postgresql+asyncpg://" + url[len("postgres://") :]
    if url.startswith("postgresql://"):
        return "postgresql+asyncpg://" + url[len("postgresql://") :]
    return url


DATABASE_URL = normalize_database_url(
    os.getenv(
        "DATABASE_URL",
        "postgresql+asyncpg://aptitude:aptitude@localhost:5432/aptitude",
    )
)

engine = create_async_engine(DATABASE_URL, echo=False)

async_session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def get_session() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency that yields an async database session.

    BUG-INFRA-021: wrap the yield in ``try/except Exception`` so a failed
    handler rolls back its transaction and re-raises.  The outer
    ``async with`` is what releases the connection (it guarantees
    ``close()``); the explicit rollback prevents an in-flight ``BEGIN``
    from being silently committed by the connection pool when reused.

    That rollback is also what makes raising from ``before_flush`` safe: a
    :class:`security.pg_text_guard.UnstorableTextError` aborts the flush before
    any statement is emitted, and this handler discards the transaction the
    reads before it had already opened, so the refused write leaves nothing
    half-applied behind.
    """
    async with async_session_factory() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise
