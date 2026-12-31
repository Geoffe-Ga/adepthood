"""Round trip for ``f3c8b5d17e42``: which text of an entry was checked for habits (#4160).

The fixture builds ``journalentry`` with only the columns this revision does not
touch, plus one row, and stamps the parent revision, like the other
single-migration round trips.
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

_BASE_REVISION = "d7e1a4c92b36"  # pragma: allowlist secret
_REVISION = "f3c8b5d17e42"  # pragma: allowlist secret

_TABLE = "journalentry"
_COLUMN = "completions_checked_version"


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
    """Create ``journalentry`` as the parent revision leaves the columns read here."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE journalentry (id INTEGER NOT NULL,"
                " vault_destination VARCHAR(32), PRIMARY KEY (id))"
            )
        )
        conn.execute(text("INSERT INTO journalentry (id, vault_destination) VALUES (1, NULL)"))


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = (
        f"sqlite+aiosqlite:///{tmp_path / 'journalentry_completions_checked_version.sqlite'}"
    )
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
    with _connect(db_url) as conn:
        return {column["name"] for column in inspect(conn).get_columns(_TABLE)}


def _checked(db_url: str) -> list[int | None]:
    with _connect(db_url) as conn:
        return list(
            conn.execute(
                text("SELECT completions_checked_version FROM journalentry ORDER BY id")
            ).scalars()
        )


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_an_existing_entry_reads_as_never_checked(migration_config: Config) -> None:
    """Nobody noted what older checks read, so the next Finish checks the entry."""
    command.upgrade(migration_config, _REVISION)

    assert _checked(_url(migration_config)) == [None]


def test_the_round_trip_keeps_the_entry(migration_config: Config) -> None:
    """Down drops only the note; the entry stays, and the way up works again."""
    db_url = _url(migration_config)
    command.upgrade(migration_config, _REVISION)

    command.downgrade(migration_config, _BASE_REVISION)
    assert _COLUMN not in _columns(db_url)

    command.upgrade(migration_config, _REVISION)
    assert _checked(db_url) == [None]
