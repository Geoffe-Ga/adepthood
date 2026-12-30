"""Round trip for ``e1dfa6a8feb7``: a receipt keeps the upload run it came in (#3810).

``uploadreceipt`` gains a nullable ``upload_run`` -- the client's opaque run id,
so the server can tell which upload runs exist and which went quiet -- and a
partial index over the receipts that carry one, by when they were written, for
the recovery loop's sweep. A receipt an older build wrote reads ``NULL``, so no
run from before the deploy is ever swept. The fixture builds the columns these
statements touch as the parent revision leaves them, and stamps that revision,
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

from models.upload_receipt import UPLOAD_RUN_SWEEP_INDEX

_BASE_REVISION = "b7c3953e1a2f"  # pragma: allowlist secret
_REVISION = "e1dfa6a8feb7"  # pragma: allowlist secret
_COLUMN = "upload_run"
_RUN = "a1" * 16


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
    """Create the columns this revision touches, with one receipt an older build wrote."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE uploadreceipt (id INTEGER NOT NULL,"
                " created_at DATETIME NOT NULL,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(
            text("INSERT INTO uploadreceipt (id, created_at) VALUES (1, '2026-12-01 09:00:00')")
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'upload_receipt_upload_run.sqlite'}"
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
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns("uploadreceipt")}
    finally:
        engine.dispose()


def _indexes(db_url: str) -> set[str]:
    """The table's index names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {str(index["name"]) for index in inspect(engine).get_indexes("uploadreceipt")}
    finally:
        engine.dispose()


def _runs(db_url: str) -> dict[int, object]:
    """Every receipt's upload run, by id."""
    with _connect(db_url) as conn:
        return {
            row[0]: row[1] for row in conn.execute(text("SELECT id, upload_run FROM uploadreceipt"))
        }


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_leaves_older_receipts_outside_every_run(migration_config: Config) -> None:
    """A receipt an older build wrote names no run; a new one keeps the run it is given."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "INSERT INTO uploadreceipt (id, created_at, upload_run)"
                " VALUES (2, '2026-12-10 09:00:00', :run)"
            ),
            {"run": _RUN},
        )

    assert _runs(db_url) == {1: None, 2: _RUN}
    assert UPLOAD_RUN_SWEEP_INDEX in _indexes(db_url)


def test_downgrade_drops_the_column_and_its_index_and_keeps_every_receipt(
    migration_config: Config,
) -> None:
    """The column and the sweep's index go; the receipts stay."""
    command.upgrade(migration_config, _REVISION)

    command.downgrade(migration_config, _BASE_REVISION)

    db_url = _url(migration_config)
    assert _COLUMN not in _columns(db_url)
    assert UPLOAD_RUN_SWEEP_INDEX not in _indexes(db_url)
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM uploadreceipt"))}
    assert ids == {1}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _COLUMN in _columns(_url(migration_config))
