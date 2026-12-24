"""Round trip for the ``marginalia`` past-note migration (Creek 0.63).

Kept in its own module, like the other single-migration round trips, so it
needs only a minimal ``marginalia`` table at its parent revision.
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

_BASE_REVISION = "b3d9f1e7a5c2"  # pragma: allowlist secret
_REVISION = "c7e2a9f41b60"  # pragma: allowlist secret
_TABLE = "marginalia"
_NEW_COLUMNS = {"past_note", "past_note_entry_id"}
_EXISTING_ROW = ("ct-anchor", "ct-note", "ct-essay")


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
    """A SQLite database with one note, stamped at this migration's parent."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'marginalia_past_note.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as conn:
        conn.execute(text("CREATE TABLE journalentry (id INTEGER PRIMARY KEY)"))
        conn.execute(
            text(
                "CREATE TABLE marginalia (id INTEGER PRIMARY KEY, anchor_text TEXT NOT NULL,"
                " note TEXT NOT NULL, essay TEXT)"
            )
        )
        conn.execute(
            text("INSERT INTO marginalia (id, anchor_text, note, essay) VALUES (1, :a, :n, :e)"),
            dict(zip(("a", "n", "e"), _EXISTING_ROW, strict=True)),
        )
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


def _columns(db_url: str) -> dict[str, bool]:
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {c["name"]: bool(c["nullable"]) for c in inspect(engine).get_columns(_TABLE)}
    finally:
        engine.dispose()


def test_the_migration_chains_from_the_previous_head(migration_config: Config) -> None:
    """One linear chain: this revision sits directly on the head it was written against."""
    revision = ScriptDirectory.from_config(migration_config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_upgrade_adds_two_nullable_columns_without_a_backfill(migration_config: Config) -> None:
    """A margin note written before 0.63 draws on no past note."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    columns = _columns(db_url)
    assert set(columns) >= _NEW_COLUMNS
    assert all(columns[name] for name in _NEW_COLUMNS)
    with _connect(db_url) as conn:
        stored = conn.execute(text("SELECT past_note, past_note_entry_id FROM marginalia")).one()
    assert tuple(stored) == (None, None)


def test_the_entry_it_names_is_indexed_and_never_takes_the_note_with_it(
    migration_config: Config,
) -> None:
    """Deleting a page looks its quotes up by index, and its row going only clears the id."""
    command.upgrade(migration_config, _REVISION)
    engine = create_engine(_url(migration_config).replace("+aiosqlite", ""))
    try:
        inspector = inspect(engine)
        indexed = [index["column_names"] for index in inspector.get_indexes(_TABLE)]
        keys = inspector.get_foreign_keys(_TABLE)
    finally:
        engine.dispose()

    assert ["past_note_entry_id"] in indexed
    (key,) = keys
    assert key["constrained_columns"] == ["past_note_entry_id"]
    assert key["referred_table"] == "journalentry"
    assert key["options"] == {"ondelete": "SET NULL"}


def test_downgrade_drops_the_columns_and_keeps_the_note(migration_config: Config) -> None:
    """Down removes only what up added; the note's own columns are intact."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(text("UPDATE marginalia SET past_note = 'ct-past'"))

    command.downgrade(migration_config, _BASE_REVISION)

    assert not _NEW_COLUMNS & set(_columns(db_url))
    with _connect(db_url) as conn:
        stored = conn.execute(text("SELECT anchor_text, note, essay FROM marginalia")).one()
    assert tuple(stored) == _EXISTING_ROW
