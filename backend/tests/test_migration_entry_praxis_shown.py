"""Round trip for ``c4b9e6d2f718``: an entry keeps which praxis pages it was shown (#4210).

The fixture builds the columns these statements touch as the parent revision
leaves them, and stamps that revision, like the other single-migration round trips.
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

_BASE_REVISION = "f1c6a8e3d2b9"  # pragma: allowlist secret
_REVISION = "c4b9e6d2f718"  # pragma: allowlist secret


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
                " user_id INTEGER NOT NULL,"
                " message TEXT NOT NULL,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(
            text("INSERT INTO journalentry (id, user_id, message) VALUES (1, 1, 'ciphertext')")
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'entry_praxis.sqlite'}"
    monkeypatch.setenv("DATAf1c6a8e3d2b9URL", async_url)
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


def _insert_marked(db_url: str) -> None:
    """Add row 2, an entry a page was shown beside."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "INSERT INTO journalentry (id, user_id, message, praxis_shown)"
                " VALUES (2, 1, 'ciphertext', :marks)"
            ),
            {"marks": "encrypted marks"},
        )


def _marks(db_url: str) -> dict[int, str | None]:
    """Every entry's marks, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, praxis_shown FROM journalentry"))
        return {row[0]: row[1] for row in found}


def _columns(db_url: str) -> set[str]:
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns("journalentry")}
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


def test_upgrade_claims_nothing_about_older_rows(migration_config: Config) -> None:
    """Nobody noted what an older reflection showed, so its entry has no marks."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert_marked(db_url)

    assert _marks(db_url) == {1: None, 2: "encrypted marks"}


def test_downgrade_drops_the_marks_and_keeps_every_row(migration_config: Config) -> None:
    """The column goes; every entry stays."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert_marked(db_url)

    command.downgrade(migration_config, _BASE_REVISION)

    assert "praxis_shown" not in _columns(db_url)
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM journalentry"))}
    assert ids == {1, 2}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and older entries stay unmarked."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _marks(_url(migration_config)) == {1: None}
