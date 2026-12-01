"""Round trip for ``c3f9a1d7e5b2``: an entry records the text its vault last ingested (#3881).

``journalentry`` gains ``content_version`` (``NOT NULL``, ``1`` for every row
that exists) and a nullable ``vault_ingested_version``. The fixture builds the
table as the parent revision leaves the columns these statements touch, and
stamps that revision, like the other single-migration round trips.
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

_BASE_REVISION = "c8e4f1a7d2b9"  # pragma: allowlist secret
_REVISION = "c3f9a1d7e5b2"  # pragma: allowlist secret
_TABLE = "journalentry"
_NEW_COLUMNS = {"content_version", "vault_ingested_version"}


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
    """Create the columns this revision touches, with one row an older build wrote."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE journalentry (id INTEGER NOT NULL,"
                " message VARCHAR NOT NULL,"
                " vault_ref VARCHAR,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(text("INSERT INTO journalentry (id, message, vault_ref) VALUES (1, 'a', 'r')"))
        conn.execute(text("INSERT INTO journalentry (id, message) VALUES (4, 'never sent')"))


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'journalentry_ingested_version.sqlite'}"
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


def _versions(db_url: str) -> dict[int, tuple[int, int | None]]:
    """Every row's text version and ingested version, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(
            text("SELECT id, content_version, vault_ingested_version FROM journalentry")
        )
        return {row[0]: (row[1], row[2]) for row in found}


def _columns(db_url: str) -> set[str]:
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns(_TABLE)}
    finally:
        engine.dispose()


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_takes_an_existing_copy_as_current_and_an_unsent_entry_as_owed(
    migration_config: Config,
) -> None:
    """An older build's copy is taken as current at version 1; an unsent entry stays unrecorded."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "INSERT INTO journalentry (id, message, content_version, vault_ingested_version)"
                " VALUES (2, 'b', 3, 3)"
            )
        )
        conn.execute(text("INSERT INTO journalentry (id, message) VALUES (3, 'c')"))

    assert _versions(db_url) == {1: (1, 1), 2: (3, 3), 3: (1, None), 4: (1, None)}


def test_downgrade_drops_both_columns_and_keeps_every_row(migration_config: Config) -> None:
    """The columns go; the entries stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    command.downgrade(migration_config, _BASE_REVISION)

    assert not (_NEW_COLUMNS & _columns(db_url))
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM journalentry"))}
    assert ids == {1, 4}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _columns(_url(migration_config)) >= _NEW_COLUMNS
    assert _versions(_url(migration_config)) == {1: (1, 1), 4: (1, None)}
