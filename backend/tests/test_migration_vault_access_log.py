"""Round trip for the vault access-log copy migration (#3886).

The SQLite lane proves the tables, their columns and the downgrade; the
Postgres-only half -- the eraser role, the revoked privileges and the guard
trigger -- is proven against a migrated Postgres in
``tests/integration/test_vault_access_log_append_only.py``.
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

from models.vault_access_row import VaultAccessChainBreak, VaultAccessRow

_BASE_REVISION: Final = "d4a9c2e6f1b3"  # pragma: allowlist secret
_REVISION: Final = "f2b8d4a6c1e9"  # pragma: allowlist secret

#: The complete, content-free column sets: published access-log fields, the
#: vault's fingerprint, the chain's two digests of those fields, and instants.
_ROW_COLUMNS: Final = frozenset(
    {
        "id",
        "user_id",
        "destination",
        "seq",
        "at",
        "consumer",
        "tool",
        "outcome",
        "returns_content",
        "on_behalf_of",
        "operator_reason",
        "prev",
        "hash",
        "copied_at",
    }
)
_BREAK_COLUMNS: Final = frozenset(
    {"id", "user_id", "destination", "stored_seq", "detected_at", "resolved_at"}
)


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
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_access_log.sqlite'}"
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
    [(VaultAccessRow, _ROW_COLUMNS), (VaultAccessChainBreak, _BREAK_COLUMNS)],
)
def test_migration_and_model_agree_on_a_content_free_column_set(
    migration_config: Config, model: type[SQLModel], expected: frozenset[str]
) -> None:
    """No prose-capable column: no Text, JSON or blob, and only the allowlisted names."""
    command.upgrade(migration_config, _REVISION)
    table = SQLModel.metadata.tables[str(model.__tablename__)]
    migrated = _columns(migration_config, table.name)
    assert set(migrated) == {column.name for column in table.columns} == expected
    for column in table.columns:
        assert not isinstance(column.type, Text | JSON | LargeBinary), column.name


def test_downgrade_drops_both_tables(migration_config: Config) -> None:
    """Up then down leaves neither table behind."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    url = migration_config.get_main_option("sqlalchemy.url")
    assert url is not None
    engine = create_engine(url.replace("+aiosqlite", ""))
    try:
        tables = set(inspect(engine).get_table_names())
    finally:
        engine.dispose()
    assert {"vaultaccessrow", "vaultaccesschainbreak"}.isdisjoint(tables)
