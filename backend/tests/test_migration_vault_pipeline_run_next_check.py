"""Round trip for ``c8ef15bb879e``: a pipeline row carries when the tick checks it next (#3879).

``vaultpipelinerun`` gains a nullable, zoned ``next_check_at`` with a partial
index over the active rows that have one, and a ``admission_unanswered`` flag
that every older row reads as false. The fixture builds the table as the parent
revision leaves the columns these statements touch, and stamps that revision,
like the other single-migration round trips.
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

_BASE_REVISION = "e1dfa6a8feb7"  # pragma: allowlist secret
_REVISION = "c8ef15bb879e"  # pragma: allowlist secret

_TABLE = "vaultpipelinerun"
_INDEX = "ix_vaultpipelinerun_due_next_check_at"
_DUE = "2026-12-10 12:00:05+00:00"

_INSERT = (
    "INSERT INTO vaultpipelinerun (id, stage, outcome, next_check_at, admission_unanswered)"
    " VALUES (:id, 'classify', 'attempted', :due, :unanswered)"
)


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
                "CREATE TABLE vaultpipelinerun (id INTEGER NOT NULL,"
                " stage VARCHAR(20) NOT NULL,"
                " outcome VARCHAR(20) NOT NULL,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(
            text(
                "INSERT INTO vaultpipelinerun (id, stage, outcome) VALUES (1, 'classify', 'queued')"
            )
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_pipeline_next_check.sqlite'}"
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


def _rows(db_url: str) -> dict[int, tuple[object, object]]:
    """Every row's next check and doubt flag, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(
            text("SELECT id, next_check_at, admission_unanswered FROM vaultpipelinerun")
        )
        return {row[0]: (row[1], row[2]) for row in found}


def _schema(db_url: str) -> tuple[set[str], dict[str, str | None]]:
    """The table's column names, and each index's partial predicate by name."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        inspector = inspect(engine)
        columns = {column["name"] for column in inspector.get_columns(_TABLE)}
        indexes = {
            str(index["name"]): index.get("dialect_options", {}).get("sqlite_where")
            for index in inspector.get_indexes(_TABLE)
        }
        return columns, {
            name: None if where is None else str(where) for name, where in indexes.items()
        }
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


def test_upgrade_leaves_older_rows_unscheduled_and_undoubted(migration_config: Config) -> None:
    """A row an older build wrote has no check time and no unanswered admission."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    with _connect(db_url) as conn:
        conn.execute(text(_INSERT), {"id": 2, "due": _DUE, "unanswered": True})

    rows = _rows(db_url)
    assert rows[1] == (None, 0)
    assert rows[2][0] is not None
    assert rows[2][1] == 1


def test_upgrade_indexes_only_active_rows_that_have_a_check(migration_config: Config) -> None:
    """The tick's read is served by a partial index over due-able rows alone."""
    command.upgrade(migration_config, _REVISION)

    columns, indexes = _schema(_url(migration_config))

    assert {"next_check_at", "admission_unanswered"} <= columns
    where = indexes[_INDEX]
    assert where is not None
    assert "next_check_at IS NOT NULL" in where
    assert "outcome IN ('queued', 'attempted')" in where


def test_downgrade_drops_both_columns_and_keeps_every_row(migration_config: Config) -> None:
    """The columns and their index go; the rows they annotated stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(text(_INSERT), {"id": 2, "due": _DUE, "unanswered": False})

    command.downgrade(migration_config, _BASE_REVISION)

    columns, indexes = _schema(db_url)
    assert not {"next_check_at", "admission_unanswered"} & columns
    assert _INDEX not in indexes
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM vaultpipelinerun"))}
    assert ids == {1, 2}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and a check time persists again."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    with _connect(db_url) as conn:
        conn.execute(text(_INSERT), {"id": 2, "due": _DUE, "unanswered": False})

    assert _rows(db_url)[2][0] is not None
