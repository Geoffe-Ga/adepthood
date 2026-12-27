"""Round trip for the ``lettersource`` migration (#4179)."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Connection, create_engine, inspect, text

_BASE_REVISION = "b9d2f6a1c475"  # pragma: allowlist secret
_REVISION = "e8c1a4d7b293"  # pragma: allowlist secret
_TABLE = "lettersource"
_PARENTS = ("user", "marginalia", "journalentry")


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as conn:
            yield conn
    finally:
        engine.dispose()


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database holding the three parent tables, stamped at this migration's parent."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'letter_source.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as conn:
        for parent in _PARENTS:
            conn.execute(text(f'CREATE TABLE "{parent}" (id INTEGER PRIMARY KEY)'))
    cfg = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    cfg.config_file_name = None
    cfg.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    cfg.set_main_option("sqlalchemy.url", async_url)
    command.stamp(cfg, _BASE_REVISION)
    return cfg


def test_upgrade_creates_the_cascading_table_and_downgrade_drops_only_it(
    migration_config: Config,
) -> None:
    """Every id cascades, one page is recorded once per letter, and the parents survive."""
    url = migration_config.get_main_option("sqlalchemy.url")
    assert url is not None

    command.upgrade(migration_config, _REVISION)
    with _connect(url) as conn:
        inspector = inspect(conn)
        keys = {
            key["constrained_columns"][0]: (key["referred_table"], key["options"]["ondelete"])
            for key in inspector.get_foreign_keys(_TABLE)
        }
        unique = [
            index["column_names"] for index in inspector.get_indexes(_TABLE) if index["unique"]
        ]
    assert keys == {
        "user_id": ("user", "CASCADE"),
        "marginalia_id": ("marginalia", "CASCADE"),
        "journal_entry_id": ("journalentry", "CASCADE"),
    }
    assert unique == [["marginalia_id", "journal_entry_id"]]

    command.downgrade(migration_config, _BASE_REVISION)
    with _connect(url) as conn:
        tables = set(inspect(conn).get_table_names())
    assert _TABLE not in tables
    assert set(_PARENTS) <= tables
