"""The suite's shared fixtures are cheap without being any less faithful.

Two shortcuts keep the suite fast: each test's database is copied from a
template instead of built (``tests/helpers/schema_template.py``), and passwords
are hashed at bcrypt's minimum cost. These tests hold down what each must not
change: the schema a test sees, the isolation between tests, and what production
really spends on a password.
"""

from __future__ import annotations

from pathlib import Path

import bcrypt
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncEngine
from sqlmodel import SQLModel

from conftest import _SQLITE_ALWAYS_INDEXES, test_engine
from routers.auth import _hash_password, _verify_password
from tests.helpers.schema_template import clear_database, load_schema

_SCHEMA_QUERY = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"
_PASSWORD = "correct-horse-battery-staple"  # pragma: allowlist secret
#: Splitting ``$2b$12$<salt+hash>`` on "$" leaves the cost in this position.
_COST_FIELD_INDEX = 2
_PRODUCTION_COST = 12
_SUITE_COST = 4


def _schema(conn: Connection) -> list[tuple[object, ...]]:
    """Every table and index a database holds, as SQLite itself describes them."""
    return [tuple(row) for row in conn.execute(text(_SCHEMA_QUERY))]


async def _engine_schema(engine: AsyncEngine) -> list[tuple[object, ...]]:
    async with engine.connect() as conn:
        return await conn.run_sync(_schema)


@pytest.mark.asyncio
@pytest.mark.usefixtures("db_session")
async def test_the_copied_schema_is_the_one_create_all_builds() -> None:
    """A test sees exactly the tables and indexes it would have had built for it."""
    built = create_engine("sqlite://")
    with built.begin() as conn:
        SQLModel.metadata.create_all(conn)
        for statement in _SQLITE_ALWAYS_INDEXES:
            conn.execute(text(statement))
        expected = _schema(conn)
    built.dispose()

    assert expected
    assert await _engine_schema(test_engine) == expected


@pytest.mark.asyncio
@pytest.mark.usefixtures("db_session")
async def test_loading_the_schema_undoes_everything_a_test_did(schema_template: Path) -> None:
    """Rows, new tables, dropped tables and row-id counters all go."""
    pristine = await _engine_schema(test_engine)
    insert = text("INSERT INTO coursestage_probe DEFAULT VALUES RETURNING id")
    create = text("CREATE TABLE coursestage_probe (id INTEGER PRIMARY KEY AUTOINCREMENT)")
    async with test_engine.begin() as conn:
        await conn.execute(create)
        await conn.execute(insert)
        await conn.execute(text("DROP TABLE marginalia"))

    await load_schema(test_engine, schema_template)

    assert await _engine_schema(test_engine) == pristine
    async with test_engine.begin() as conn:
        await conn.execute(create)
        assert (await conn.execute(insert)).scalar_one() == 1


@pytest.mark.asyncio
@pytest.mark.usefixtures("db_session")
async def test_clearing_leaves_no_tables() -> None:
    """After a test, code that forgot to ask for a database fails instead of borrowing one."""
    await clear_database(test_engine)

    assert await _engine_schema(test_engine) == []


@pytest.mark.asyncio
@pytest.mark.production_bcrypt_cost
async def test_production_hashes_passwords_at_cost_twelve() -> None:
    """The cost real accounts get, which the suite's shortcut must never hide."""
    digest = await _hash_password(_PASSWORD)

    assert int(digest.split("$")[_COST_FIELD_INDEX]) == _PRODUCTION_COST


@pytest.mark.asyncio
async def test_the_suite_hashes_real_bcrypt_at_the_minimum_cost() -> None:
    """Cheap, but still a digest that accepts the password and refuses another."""
    digest = await _hash_password(_PASSWORD)

    assert int(digest.split("$")[_COST_FIELD_INDEX]) == _SUITE_COST
    assert bcrypt.checkpw(_PASSWORD.encode(), digest.encode())
    assert not await _verify_password(f"{_PASSWORD}!", digest)
