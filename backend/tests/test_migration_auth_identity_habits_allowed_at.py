"""Round trip for the permission a Workshop link carries (#4185, ADR 0017).

The upgrade must allow nobody anything: a link made before Habit Goblin could use
habits was not a yes to it. The downgrade must take every yes back and keep every
link.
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

_BASE_REVISION = "e8c1a4d7b293"  # pragma: allowlist secret
_REVISION = "c7a3e9d15f28"  # pragma: allowlist secret
_COLUMN = "habits_allowed_at"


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
def migrated_url(tmp_path: Path) -> str:
    """The table as the parent revision leaves it, holding one Workshop link."""
    url = f"sqlite+aiosqlite:///{tmp_path / 'habits_allowed.sqlite'}"
    with _connect(url) as conn:
        conn.execute(
            text(
                "CREATE TABLE authidentity (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,"
                " provider VARCHAR(16) NOT NULL, subject VARCHAR(255) NOT NULL)"
            )
        )
        conn.execute(text("INSERT INTO authidentity VALUES (1, 7, 'clerk', 'user_linked_before')"))
    return url


@pytest.fixture
def config(migrated_url: str, monkeypatch: pytest.MonkeyPatch) -> Config:
    """Alembic, pointed at that database and stamped at the parent revision."""
    monkeypatch.setenv("DATABASE_URL", migrated_url)
    backend = Path(__file__).parent.parent
    made = Config(str(backend / "alembic.ini"))
    made.config_file_name = None
    made.set_main_option("script_location", str(backend / "migrations"))
    made.set_main_option("sqlalchemy.url", migrated_url)
    command.stamp(made, _BASE_REVISION)
    return made


def _links(db_url: str) -> list[tuple[object, ...]]:
    with _connect(db_url) as conn:
        return [tuple(row) for row in conn.execute(text("SELECT * FROM authidentity"))]


def test_chains_from_its_authored_head(config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_a_link_made_before_allows_nothing(config: Config, migrated_url: str) -> None:
    """The column arrives empty on every existing link."""
    command.upgrade(config, _REVISION)
    assert _links(migrated_url) == [(1, 7, "clerk", "user_linked_before", None)]


def test_downgrade_takes_back_the_yes_and_keeps_the_link(config: Config, migrated_url: str) -> None:
    """The safe thing to lose is the permission."""
    command.upgrade(config, _REVISION)
    with _connect(migrated_url) as conn:
        conn.execute(text("UPDATE authidentity SET habits_allowed_at = '2026-12-28 09:00:00'"))
    command.downgrade(config, _BASE_REVISION)
    assert _links(migrated_url) == [(1, 7, "clerk", "user_linked_before")]
    with _connect(migrated_url) as conn:
        columns = {column["name"] for column in inspect(conn).get_columns("authidentity")}
    assert _COLUMN not in columns
