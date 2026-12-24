"""Round trip for the owed access-log copies migration (#4151)."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Final

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, create_engine, inspect, text
from sqlmodel import SQLModel

from models.vault_access_copy import VaultAccessCopy

_BASE_REVISION: Final = "c7e2a9f41b60"  # pragma: allowlist secret
_REVISION: Final = "e4b7d1c9a6f3"  # pragma: allowlist secret
_TABLE: Final = str(VaultAccessCopy.__tablename__)

#: The complete, content-free column set: an account, instants and a count.
_COLUMNS: Final = {
    "user_id": False,
    "due_by": True,
    "reached_until": False,
    "in_call_until": True,
    "retry_at": True,
    "settled_at": True,
    "claimed_until": True,
    "attempts": False,
}


@contextmanager
def _connect(config: Config) -> Iterator[Connection]:
    """A committing synchronous connection to the migrated database."""
    url = config.get_main_option("sqlalchemy.url")
    assert url is not None
    engine = create_engine(url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            yield connection
    finally:
        engine.dispose()


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A database with the one table the revision references, stamped at its base."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_access_copy.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    with _connect(config) as connection:
        connection.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
    command.stamp(config, _BASE_REVISION)
    return config


def test_the_revision_chains_from_its_authored_head(migration_config: Config) -> None:
    """It extends the head it was authored against, on the one linear chain."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_migration_and_model_agree(migration_config: Config) -> None:
    """The same columns with the same nullability, keyed by account, indexed by due time."""
    command.upgrade(migration_config, _REVISION)
    with _connect(migration_config) as connection:
        inspector = inspect(connection)
        migrated = {c["name"]: c["nullable"] for c in inspector.get_columns(_TABLE)}
        indexes = {index["name"] for index in inspector.get_indexes(_TABLE)}
        assert inspector.get_pk_constraint(_TABLE)["constrained_columns"] == ["user_id"]
    model = SQLModel.metadata.tables[_TABLE]
    assert migrated == {column.name: column.nullable for column in model.columns} == _COLUMNS
    assert indexes == {index.name for index in model.indexes}


def test_the_upgrade_owes_nobody_a_copy(migration_config: Config) -> None:
    """An account that already exists is not dialled because of the deploy."""
    with _connect(migration_config) as connection:
        connection.execute(text("INSERT INTO user (id) VALUES (1)"))
    command.upgrade(migration_config, _REVISION)
    with _connect(migration_config) as connection:
        assert connection.execute(text("SELECT * FROM vaultaccesscopy")).all() == []


def test_downgrade_drops_the_table(migration_config: Config) -> None:
    """Up then down leaves nothing behind."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    with _connect(migration_config) as connection:
        assert _TABLE not in inspect(connection).get_table_names()
