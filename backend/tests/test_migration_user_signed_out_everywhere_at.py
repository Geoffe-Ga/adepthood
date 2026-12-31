"""Round trip for the moment an account last signed out everywhere.

The upgrade must sign nobody out: the column arrives empty, and an empty one
refuses no token. The downgrade must leave the account itself untouched.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, create_engine, text

_BASE_REVISION = "f3c8b5d17e42"  # pragma: allowlist secret
_REVISION = "a6d3c9e1f582"  # pragma: allowlist secret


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
    """The table as the parent revision leaves it, holding one account."""
    url = f"sqlite+aiosqlite:///{tmp_path / 'signed_out_everywhere.sqlite'}"
    with _connect(url) as conn:
        conn.execute(text('CREATE TABLE "user" (id INTEGER PRIMARY KEY, email VARCHAR(254))'))
        conn.execute(text("INSERT INTO \"user\" VALUES (7, 'ada@example.com')"))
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


def _accounts(db_url: str) -> list[tuple[object, ...]]:
    with _connect(db_url) as conn:
        return [tuple(row) for row in conn.execute(text('SELECT * FROM "user"'))]


def test_chains_from_its_authored_head(config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_the_deploy_signs_nobody_out(config: Config, migrated_url: str) -> None:
    """The column arrives empty on every existing account."""
    command.upgrade(config, _REVISION)
    assert _accounts(migrated_url) == [(7, "ada@example.com", None)]


def test_downgrade_forgets_the_moment_and_keeps_the_account(
    config: Config, migrated_url: str
) -> None:
    """Only the moment is lost."""
    command.upgrade(config, _REVISION)
    with _connect(migrated_url) as conn:
        conn.execute(text("UPDATE \"user\" SET signed_out_everywhere_at = '2026-12-31 09:00:00'"))
    command.downgrade(config, _BASE_REVISION)
    assert _accounts(migrated_url) == [(7, "ada@example.com")]
