"""Round trip for the Return's habit triage schema (#3953).

``b7c3953e1a2f`` adds ``habit.archived_at``, the arc's two triage stamps and
the ``mettareturnhabitrescore`` table, and narrows the per-user habit-name
unique index to live habits so a let-go habit frees its name. Downgrade keeps
every habit, suffixing an archived one whose name another habit now holds.

The fixture builds just the tables this revision touches, as its parent leaves
them, and stamps the parent, like the other single-migration round trips.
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

_BASE_REVISION = "a16be9a1652d"  # pragma: allowlist secret
_REVISION = "b7c3953e1a2f"  # pragma: allowlist secret

_HABIT = "INSERT INTO habit (id, user_id, name, archived_at) VALUES (:id, 1, :name, :archived_at)"


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as conn:
            yield conn
    finally:
        engine.dispose()


def _bootstrap(db_url: str) -> None:
    """Create ``user``, ``habit`` (with its full name index) and ``mettareturnarc``."""
    with _connect(db_url) as conn:
        conn.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
        conn.execute(text("INSERT INTO user (id) VALUES (1)"))
        conn.execute(
            text(
                "CREATE TABLE habit (id INTEGER NOT NULL, user_id INTEGER NOT NULL,"
                " name VARCHAR(255) NOT NULL, PRIMARY KEY (id),"
                " FOREIGN KEY(user_id) REFERENCES user (id) ON DELETE CASCADE)"
            )
        )
        conn.execute(
            text(
                'CREATE UNIQUE INDEX "ix_habit_user_lower_name_unique"'
                " ON habit (user_id, lower(trim(name)))"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE mettareturnarc (id INTEGER NOT NULL, user_id INTEGER NOT NULL,"
                " started_at DATETIME NOT NULL, paused_at DATETIME, left_at DATETIME,"
                " PRIMARY KEY (id), FOREIGN KEY(user_id) REFERENCES user (id) ON DELETE CASCADE)"
            )
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'return_habit_triage.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    _bootstrap(async_url)
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _BASE_REVISION)
    return config


def _url(config: Config) -> str:
    """The database URL the config points at."""
    value = config.get_main_option("sqlalchemy.url")
    assert value is not None
    return value


def _columns(config: Config, table: str) -> set[str]:
    """The column names ``table`` now has."""
    engine = create_engine(_url(config).replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns(table)}
    finally:
        engine.dispose()


def _names(config: Config) -> list[str]:
    """Every habit name, in id order."""
    with _connect(_url(config)) as conn:
        return list(conn.execute(text("SELECT name FROM habit ORDER BY id")).scalars())


def test_chains_from_its_authored_head(migration_config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(migration_config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_upgrade_adds_the_archive_the_triage_stamps_and_the_marks(
    migration_config: Config,
) -> None:
    """Every column and the new table exist after the upgrade."""
    command.upgrade(migration_config, _REVISION)
    assert "archived_at" in _columns(migration_config, "habit")
    assert {"triage_answered_at", "triage_deferred_at"} <= _columns(
        migration_config, "mettareturnarc"
    )
    assert {"arc_id", "habit_id", "marked_at", "settled_at"} <= _columns(
        migration_config, "mettareturnhabitrescore"
    )


def test_upgrade_frees_a_let_go_habits_name(migration_config: Config) -> None:
    """An archived habit no longer holds its name; two live ones still cannot share one."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        conn.execute(text(_HABIT), {"id": 1, "name": "Sit", "archived_at": "2026-12-04"})
        conn.execute(text(_HABIT), {"id": 2, "name": "sit ", "archived_at": None})
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text(_HABIT), {"id": 3, "name": "SIT", "archived_at": None})


def test_downgrade_keeps_every_habit_and_restores_the_full_index(
    migration_config: Config,
) -> None:
    """A let-go habit sharing a name is suffixed, not deleted, and the full index is back."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        conn.execute(text(_HABIT), {"id": 1, "name": "Sit", "archived_at": "2026-12-04"})
        conn.execute(text(_HABIT), {"id": 2, "name": "Sit", "archived_at": None})
        conn.execute(text(_HABIT), {"id": 3, "name": "Walk", "archived_at": "2026-12-04"})

    command.downgrade(migration_config, _BASE_REVISION)

    assert _names(migration_config) == ["Sit (1)", "Sit", "Walk"]
    assert "archived_at" not in _columns(migration_config, "habit")
    assert "triage_answered_at" not in _columns(migration_config, "mettareturnarc")
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text("INSERT INTO habit (id, user_id, name) VALUES (4, 1, 'walk')"))
