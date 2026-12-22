"""Round trip for ``a4d1c7e90b23``: one agent may hold two grants for one account (ADR 0015).

The local half of the migration/model agreement the Postgres ``alembic check``
gate enforces in CI: upgrade on SQLite, prove a second grant at another address
is now storable and a duplicate at the same address still is not, and prove the
downgrade restores one row per (account, client) without failing on the rows the
wider constraint allowed.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, UniqueConstraint, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from models.agent_grant import AgentGrant

_PRE_OAUTH_REVISION = "b2c3d4e5f6a8"  # pragma: allowlist secret
_OAUTH_TABLES_REVISION = "06ce4a324061"  # pragma: allowlist secret
_DOWN_REVISION = "ddd68fb82743"  # pragma: allowlist secret
_REVISION = "a4d1c7e90b23"  # pragma: allowlist secret
_TABLE = AgentGrant.__tablename__
_VAULT = "https://vault.example/mcp"
_GOBLIN = "https://goblins.example/workshop/habit-goblin/adepthood/mcp"


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """Open a committing synchronous connection with foreign keys enforced."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            connection.execute(text("PRAGMA foreign_keys=ON"))
            yield connection
    finally:
        engine.dispose()


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A database holding ``user`` and the OAuth tables, at the revision before this one.

    The revisions between the OAuth tables and this one touch tables this
    database does not hold, so it is stamped across them, not run through them.
    """
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'agent_grant.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as connection:
        connection.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
        connection.execute(text("INSERT INTO user (id) VALUES (1), (2)"))
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _PRE_OAUTH_REVISION)
    command.upgrade(config, _OAUTH_TABLES_REVISION)
    command.stamp(config, _DOWN_REVISION)
    with _connect(async_url) as connection:
        connection.execute(
            text(
                "INSERT INTO oauth_client (id, client_id, client_name, redirect_uris, source, "
                "created_at) VALUES (1, 'cl_x', 'Claude', '[]', 'dcr', '2026-12-18 00:00:00')"
            )
        )
    return config


def _url(config: Config) -> str:
    value = config.get_main_option("sqlalchemy.url")
    assert value is not None
    return value


def _insert_grant(connection: Connection, grant_id: int, user_id: int, resource: str) -> None:
    connection.execute(
        text(
            "INSERT INTO agent_grant (id, user_id, client_id, grants, resource, created_at) "
            "VALUES (:id, :user, 'cl_x', '[]', :resource, '2026-12-18 00:00:00')"
        ),
        {"id": grant_id, "user": user_id, "resource": resource},
    )


def _unique_constraints(config: Config) -> dict[str, list[str]]:
    engine = create_engine(_url(config).replace("+aiosqlite", ""))
    try:
        constraints = inspect(engine).get_unique_constraints(_TABLE)
    finally:
        engine.dispose()
    return {str(c["name"]): list(c["column_names"]) for c in constraints}


def test_the_revision_is_on_the_single_chain(migration_config: Config) -> None:
    """It sits directly on the revision before it and the one head descends from it."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _DOWN_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_before_the_revision_a_second_grant_for_one_client_is_refused(
    migration_config: Config,
) -> None:
    """The fault this revision removes, shown on the old schema."""
    with _connect(_url(migration_config)) as connection:
        _insert_grant(connection, 1, 1, _VAULT)
        with pytest.raises(IntegrityError, match="UNIQUE"):
            _insert_grant(connection, 2, 1, _GOBLIN)


def test_the_migrated_uniqueness_is_the_models(migration_config: Config) -> None:
    """The constraint the migration leaves is the one the model declares, and the only one."""
    command.upgrade(migration_config, _REVISION)
    modelled = {
        str(constraint.name): [column.name for column in constraint.columns]
        for constraint in SQLModel.metadata.tables[_TABLE].constraints
        if isinstance(constraint, UniqueConstraint)
    }
    assert _unique_constraints(migration_config) == modelled
    assert modelled == {"uq_agent_grant_user_client_resource": ["user_id", "client_id", "resource"]}


def test_one_agent_may_hold_a_grant_at_each_address_but_not_two_at_one(
    migration_config: Config,
) -> None:
    """A vault grant and a Habit Goblin grant coexist; a duplicate of either does not."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as connection:
        _insert_grant(connection, 1, 1, _VAULT)
        _insert_grant(connection, 2, 1, _GOBLIN)
        _insert_grant(connection, 3, 2, _GOBLIN)
        with pytest.raises(IntegrityError, match="UNIQUE"):
            _insert_grant(connection, 4, 1, _GOBLIN)


def test_existing_grants_survive_the_upgrade(migration_config: Config) -> None:
    """Nobody is asked to approve their vault agent again because of this revision."""
    with _connect(_url(migration_config)) as connection:
        _insert_grant(connection, 1, 1, _VAULT)
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as connection:
        rows = connection.execute(text("SELECT id, user_id, resource FROM agent_grant")).all()
    assert [tuple(row) for row in rows] == [(1, 1, _VAULT)]


def test_downgrade_keeps_the_earliest_grant_per_client(migration_config: Config) -> None:
    """Reversing must not fail on the rows the wider constraint allowed."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as connection:
        _insert_grant(connection, 1, 1, _VAULT)
        _insert_grant(connection, 2, 1, _GOBLIN)
        _insert_grant(connection, 3, 2, _GOBLIN)
    command.downgrade(migration_config, _DOWN_REVISION)
    with _connect(_url(migration_config)) as connection:
        kept = connection.execute(text("SELECT id FROM agent_grant ORDER BY id")).scalars().all()
    assert kept == [1, 3]
    assert _unique_constraints(migration_config) == {
        "uq_agent_grant_user_client": ["user_id", "client_id"]
    }
