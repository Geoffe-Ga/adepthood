"""Round trip for the ``mettareturnsit`` migration (#3951).

Purely additive: upgrade creates the daily-sit table with its cascading owner
and arc keys and the one-sit-per-arc-per-day constraint; downgrade drops it and
leaves the arc table it hangs from untouched.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

_BASE_REVISION = "b6d1e8f3a2c7"  # pragma: allowlist secret
_REVISION = "e61c3e522855"  # pragma: allowlist secret
_TABLE = "mettareturnsit"


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """Open a committing synchronous connection with real foreign keys."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            connection.execute(text("PRAGMA foreign_keys=ON"))
            yield connection
    finally:
        engine.dispose()


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """Build the owner and arc tables the sit table references, stamped at its parent."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'metta_sit.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as connection:
        connection.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
        connection.execute(
            text(
                "CREATE TABLE mettareturnarc (id INTEGER PRIMARY KEY,"
                " user_id INTEGER NOT NULL REFERENCES user (id) ON DELETE CASCADE,"
                " started_at DATETIME NOT NULL)"
            )
        )
        connection.execute(text("INSERT INTO user (id) VALUES (1)"))
        connection.execute(
            text("INSERT INTO mettareturnarc (id, user_id, started_at) VALUES (7, 1, '2026-12-01')")
        )
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _BASE_REVISION)
    return config


def _url(config: Config) -> str:
    value = config.get_main_option("sqlalchemy.url")
    assert value is not None
    return value


def _insert_sit(connection: Connection, sat_on: str) -> None:
    connection.execute(
        text(
            "INSERT INTO mettareturnsit (user_id, arc_id, sat_on, started_at, ended_at, minutes)"
            " VALUES (1, 7, :day, '2026-12-01 10:00', '2026-12-01 10:20', 20)"
        ),
        {"day": sat_on},
    )


def test_sit_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(migration_config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_sit_upgrade_creates_the_table_with_one_sit_per_arc_per_day(
    migration_config: Config,
) -> None:
    """Upgrade adds the table; a second row for the same arc and day is refused."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as connection:
        _insert_sit(connection, "2026-12-01")
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as connection:
        _insert_sit(connection, "2026-12-01")
    engine = create_engine(_url(migration_config).replace("+aiosqlite", ""))
    try:
        columns = {column["name"] for column in inspect(engine).get_columns(_TABLE)}
        indexes = {index["name"] for index in inspect(engine).get_indexes(_TABLE)}
    finally:
        engine.dispose()
    assert columns == {"id", "user_id", "arc_id", "sat_on", "started_at", "ended_at", "minutes"}
    assert "ix_metta_return_sit_user_id" in indexes


def test_sit_rows_go_with_their_arc(migration_config: Config) -> None:
    """Deleting an arc cascades to its sits, so nothing is stranded."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as connection:
        _insert_sit(connection, "2026-12-02")
        connection.execute(text("DELETE FROM mettareturnarc WHERE id = 7"))
        remaining = connection.execute(text("SELECT COUNT(*) FROM mettareturnsit")).scalar_one()
    assert remaining == 0


def test_sit_downgrade_removes_only_the_new_table(migration_config: Config) -> None:
    """Downgrade drops the sit table and keeps the arc it referenced."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    engine = create_engine(_url(migration_config).replace("+aiosqlite", ""))
    try:
        tables = set(inspect(engine).get_table_names())
    finally:
        engine.dispose()
    assert _TABLE not in tables
    assert "mettareturnarc" in tables
