"""Round trip for the operator-grant migration (#3887).

The SQLite lane proves the tables, their columns and the downgrade; the
Postgres-only half -- the revoked privileges and the guard trigger on the event
table -- is proven against a migrated Postgres in
``tests/integration/test_vault_operator_grant_append_only.py``.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, LargeBinary, Text, create_engine, inspect, text
from sqlalchemy.types import JSON
from sqlmodel import SQLModel

from models.vault_operator_grant import (
    VaultOperatorGrantEvent,
    VaultOperatorGrantNote,
    VaultOperatorGrantNotice,
)

_BASE_REVISION: Final = "f2b8d4a6c1e9"  # pragma: allowlist secret
_REVISION: Final = "b6d1e8f3a2c7"  # pragma: allowlist secret

#: The complete column sets. Only ``note`` is free text, and it is ciphertext.
_EVENT_COLUMNS: Final = frozenset(
    {
        "id",
        "grant_id",
        "user_id",
        "event",
        "reason",
        "requester_id",
        "hours",
        "at",
        "opens_at",
        "ends_at",
    }
)
_NOTE_COLUMNS: Final = frozenset({"id", "grant_id", "user_id", "note"})
_NOTICE_COLUMNS: Final = frozenset({"id", "grant_id", "user_id", "event", "emailed", "created_at"})


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """Open a committing synchronous connection for the migration fixture."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            yield connection
    finally:
        engine.dispose()


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A database with the one table the revision references, stamped at its base."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_operator_grants.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as connection:
        connection.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _BASE_REVISION)
    return config


def _columns(config: Config, table: str) -> dict[str, object]:
    """The migrated table's columns and their types."""
    url = config.get_main_option("sqlalchemy.url")
    assert url is not None
    engine = create_engine(url.replace("+aiosqlite", ""))
    try:
        return {c["name"]: c["type"] for c in inspect(engine).get_columns(table)}
    finally:
        engine.dispose()


def test_the_revision_chains_from_its_authored_head(migration_config: Config) -> None:
    """It extends the head it was authored against, on the one linear chain."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


@pytest.mark.parametrize(
    ("model", "expected"),
    [
        (VaultOperatorGrantEvent, _EVENT_COLUMNS),
        (VaultOperatorGrantNote, _NOTE_COLUMNS),
        (VaultOperatorGrantNotice, _NOTICE_COLUMNS),
    ],
)
def test_migration_and_model_agree_on_the_column_set(
    migration_config: Config, model: type[SQLModel], expected: frozenset[str]
) -> None:
    """The lifecycle and the notices hold no prose; the note is the one text column."""
    command.upgrade(migration_config, _REVISION)
    table = SQLModel.metadata.tables[str(model.__tablename__)]
    migrated = _columns(migration_config, table.name)
    assert set(migrated) == {column.name for column in table.columns} == expected
    for column in table.columns:
        if column.name != "note":
            assert not isinstance(column.type, Text | JSON | LargeBinary), column.name


def test_downgrade_drops_the_three_tables(migration_config: Config) -> None:
    """Up then down leaves none of them behind."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    url = migration_config.get_main_option("sqlalchemy.url")
    assert url is not None
    engine = create_engine(url.replace("+aiosqlite", ""))
    try:
        tables = set(inspect(engine).get_table_names())
    finally:
        engine.dispose()
    assert {
        "vaultoperatorgrantevent",
        "vaultoperatorgrantnote",
        "vaultoperatorgrantnotice",
    }.isdisjoint(tables)
