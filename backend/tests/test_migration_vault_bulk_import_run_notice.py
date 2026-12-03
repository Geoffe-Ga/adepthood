"""Round trip for ``a7c4e2f9b1d6``: a bulk run keeps its notice and its dismissal (#3878).

``vaultbulkimportrun`` gains two nullable instants: ``notice_at``, when the
run's one notice was left, and ``notice_dismissed_at``, when the writer set it
aside. A run an older build ended reads ``NULL`` for both, so it leaves no
notice. The fixture builds the columns these statements touch as the parent
revision leaves them, and stamps that revision, like the other single-migration
round trips.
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

_BASE_REVISION = "c3f9a1d7e5b2"  # pragma: allowlist secret
_REVISION = "a7c4e2f9b1d6"  # pragma: allowlist secret
_COLUMNS = {"notice_at", "notice_dismissed_at"}
_NOTICE = "2026-12-02 04:40:00"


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
    """Create the columns this revision touches, with one run an older build completed."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE vaultbulkimportrun (id INTEGER NOT NULL,"
                " state VARCHAR(16) NOT NULL,"
                " PRIMARY KEY (id))"
            )
        )
        conn.execute(text("INSERT INTO vaultbulkimportrun (id, state) VALUES (1, 'completed')"))


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_bulk_import_run_notice.sqlite'}"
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
        return {column["name"] for column in inspect(engine).get_columns("vaultbulkimportrun")}
    finally:
        engine.dispose()


def _notices(db_url: str) -> dict[int, tuple[object, object]]:
    """Every run's notice and dismissal instants, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(
            text("SELECT id, notice_at, notice_dismissed_at FROM vaultbulkimportrun")
        )
        return {row[0]: (row[1], row[2]) for row in found}


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_leaves_older_runs_without_a_notice(migration_config: Config) -> None:
    """A run an older build ended has no notice; a new one keeps the instant it is given."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(
            text("INSERT INTO vaultbulkimportrun (id, state, notice_at) VALUES (2, 'failed', :at)"),
            {"at": _NOTICE},
        )

    notices = _notices(db_url)

    assert notices[1] == (None, None)
    assert notices[2][0] is not None
    assert notices[2][1] is None


def test_downgrade_drops_both_columns_and_keeps_every_run(migration_config: Config) -> None:
    """The columns go; the runs they annotated stay."""
    command.upgrade(migration_config, _REVISION)

    command.downgrade(migration_config, _BASE_REVISION)

    db_url = _url(migration_config)
    assert _COLUMNS.isdisjoint(_columns(db_url))
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM vaultbulkimportrun"))}
    assert ids == {1}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _columns(_url(migration_config)) >= _COLUMNS
