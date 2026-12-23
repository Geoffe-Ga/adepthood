"""Give every test a brand-new SQLite schema by copying one, not rebuilding it.

Creating and dropping the ~80 application tables through SQLAlchemy costs about
0.11 s of DDL per test: every table is probed for, compiled and created one
statement at a time, then all of it again to drop them. Over the thousands of
tests that ask for a database, that was a quarter of the suite's running time.

The schema is the same every time, so it is built once per process into a file
and then *copied* with SQLite's online backup API. A backup replaces the whole
target database -- tables, indexes, rows and row-id counters -- so a test starts
from exactly the state a fresh ``create_all`` would have given it, whatever the
previous test inserted, altered or dropped. No truncation, no rollback tricks,
and so nothing that could let one test see another's rows.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from contextlib import closing
from pathlib import Path

import aiosqlite
from sqlalchemy import create_engine
from sqlalchemy.ext.asyncio import AsyncEngine
from sqlalchemy.pool import NullPool
from sqlmodel import SQLModel

#: What an empty database is copied from.
_EMPTY_DATABASE = ":memory:"


def write_schema_template(path: Path, index_statements: Iterable[str]) -> None:
    """Create the application schema, plus ``index_statements``, in a new file."""
    engine = create_engine(f"sqlite:///{path}", poolclass=NullPool)
    with engine.begin() as conn:
        SQLModel.metadata.create_all(conn)
        for statement in index_statements:
            conn.exec_driver_sql(statement)
    engine.dispose()


async def _replace_database(engine: AsyncEngine, source: str | Path) -> None:
    """Overwrite ``engine``'s single in-memory database with ``source``'s contents."""
    async with engine.connect() as conn:
        target = (await conn.get_raw_connection()).driver_connection
        if not isinstance(target, aiosqlite.Connection):
            msg = f"expected an aiosqlite connection to copy into, got {type(target).__name__}"
            raise TypeError(msg)
        # Queued behind anything the connection's own thread is still running,
        # so the copy never meets a statement a cancelled test left in flight.
        await target.rollback()
        async with aiosqlite.connect(source) as template:
            await template.backup(target)


async def load_schema(engine: AsyncEngine, template: Path) -> None:
    """Reset ``engine``'s in-memory database to a pristine copy of ``template``."""
    await _replace_database(engine, template)


async def clear_database(engine: AsyncEngine) -> None:
    """Leave ``engine``'s in-memory database with no tables at all."""
    await _replace_database(engine, _EMPTY_DATABASE)


def copy_schema_to_file(template: Path, destination: Path) -> None:
    """Create a file-backed database at ``destination`` holding ``template``'s schema."""
    with closing(sqlite3.connect(template)) as source, closing(sqlite3.connect(destination)) as new:
        source.backup(new)
