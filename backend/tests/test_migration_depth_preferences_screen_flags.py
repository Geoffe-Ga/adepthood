"""Round trip for ``ddd68fb82743``: Journal, Prompts and Map get on/off flags (#4017).

``userdepthpreferences`` gains ``enable_journal``, ``enable_prompts`` and
``enable_map`` beside the four ring flags. Each is ``NOT NULL`` with a server
default of on, so every row an older build wrote reads all three screens on --
nobody loses a screen at deploy. The fixture builds the columns this revision
touches as the parent revision leaves them, and stamps that revision, like the
other single-migration round trips.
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

_BASE_REVISION = "ee40ad2b921e"  # pragma: allowlist secret
_REVISION = "ddd68fb82743"  # pragma: allowlist secret
_TABLE = "userdepthpreferences"
_SELECT_ROW = text("SELECT * FROM userdepthpreferences WHERE id = :id")
_NEW_COLUMNS = ("enable_journal", "enable_prompts", "enable_map")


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
    """Create the table as the parent revision leaves it, with one older row."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE userdepthpreferences (id INTEGER NOT NULL,"
                " enable_habits BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_practices BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_course BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_sangha BOOLEAN DEFAULT '1' NOT NULL,"
                " user_id INTEGER NOT NULL UNIQUE,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(
            text("INSERT INTO userdepthpreferences (id, enable_habits, user_id) VALUES (1, 0, 7)"),
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'depth_prefs_screen_flags.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    _bootstrap(async_url)
    cfg = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    cfg.config_file_name = None
    cfg.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    cfg.set_main_option("sqlalchemy.url", async_url)
    command.stamp(cfg, _BASE_REVISION)
    return cfg


def _url(cfg: Config) -> str:
    url = cfg.get_main_option("sqlalchemy.url")
    assert url is not None
    return url


def _columns(db_url: str) -> set[str]:
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns(_TABLE)}
    finally:
        engine.dispose()


def _row(db_url: str) -> dict[str, object]:
    """The one stored row, by column name."""
    with _connect(db_url) as conn:
        return dict(conn.execute(_SELECT_ROW, {"id": 1}).mappings().one())


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_turns_every_new_screen_on_for_an_older_row(migration_config: Config) -> None:
    """An existing account keeps every screen; its stored ring choices are untouched."""
    command.upgrade(migration_config, _REVISION)

    row = _row(_url(migration_config))
    for column in _NEW_COLUMNS:
        assert bool(row[column]) is True, f"{column} did not default on"
    assert bool(row["enable_habits"]) is False


def test_upgrade_defaults_new_rows_on(migration_config: Config) -> None:
    """A row inserted after the upgrade without the new columns reads them on."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(text("INSERT INTO userdepthpreferences (id, user_id) VALUES (2, 8)"))
        row = dict(conn.execute(_SELECT_ROW, {"id": 2}).mappings().one())

    for column in _NEW_COLUMNS:
        assert bool(row[column]) is True


def test_downgrade_drops_the_screen_columns_and_keeps_the_rings(
    migration_config: Config,
) -> None:
    """The three columns go; the row and its ring choices stay."""
    command.upgrade(migration_config, _REVISION)

    command.downgrade(migration_config, _BASE_REVISION)

    db_url = _url(migration_config)
    assert not set(_NEW_COLUMNS) & _columns(db_url)
    assert bool(_row(db_url)["enable_habits"]) is False


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert set(_NEW_COLUMNS) <= _columns(_url(migration_config))
