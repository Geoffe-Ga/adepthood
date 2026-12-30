"""Round trip for ``b5d2f8a4c7e3``: a bulk run keeps its pass floor and verdict (#3867).

``vaultbulkimportrun`` gains two nullable columns: ``pass_floor_id``, the
pipeline row id below which no row belongs to the run's pass, and
``pass_settled``, whether every stage of that pass completed -- set on a
``completed`` run alone, ``NULL`` on every row written before it. The fixture
builds the columns these statements touch as the parent revision leaves them,
and stamps that revision, like the other single-migration round trips.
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
from sqlalchemy.exc import IntegrityError

_BASE_REVISION = "d1fbab4e990e"  # pragma: allowlist secret
_REVISION = "b5d2f8a4c7e3"  # pragma: allowlist secret

_FLOOR = 41
_INSERT = (
    "INSERT INTO vaultbulkimportrun (id, state, pass_floor_id, pass_settled)"
    " VALUES (:id, :state, :floor, :settled)"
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
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_bulk_import_run_pass_settled.sqlite'}"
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


def _insert(db_url: str, row_id: int, state: str, floor: int | None, settled: bool | None) -> None:
    """Insert one run as a non-ORM writer would."""
    with _connect(db_url) as conn:
        conn.execute(
            text(_INSERT), {"id": row_id, "state": state, "floor": floor, "settled": settled}
        )


def _rows(db_url: str) -> dict[int, tuple[int | None, bool | None]]:
    """Every run's floor and settled flag, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, pass_floor_id, pass_settled FROM vaultbulkimportrun"))
        return {
            row[0]: (row[1], None if row[2] is None else bool(row[2]))
            for row in found  # SQLite reads a boolean back as 0 or 1
        }


def _columns(db_url: str) -> set[str]:
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns("vaultbulkimportrun")}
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


def test_upgrade_leaves_older_runs_unjudged_and_keeps_new_ones(migration_config: Config) -> None:
    """A run an older build completed reads neither; a new one keeps both, false included."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _insert(db_url, 2, "completed", _FLOOR, settled=True)
    _insert(db_url, 3, "completed", _FLOOR, settled=False)
    _insert(db_url, 4, "running", _FLOOR, settled=None)

    assert _rows(db_url) == {
        1: (None, None),
        2: (_FLOOR, True),
        3: (_FLOOR, False),
        4: (_FLOOR, None),
    }


@pytest.mark.parametrize("state", ["running", "stopped", "failed", "queued"])
def test_upgrade_refuses_a_verdict_on_a_run_that_did_not_complete(
    migration_config: Config, state: str
) -> None:
    """Only a completed run has a pass to have settled or not."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _insert(_url(migration_config), 9, state, _FLOOR, settled=False)


def test_downgrade_drops_both_columns_and_keeps_every_run(migration_config: Config) -> None:
    """The columns go; the runs they annotated stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert(db_url, 2, "completed", _FLOOR, settled=True)

    command.downgrade(migration_config, _BASE_REVISION)

    assert {"pass_floor_id", "pass_settled"}.isdisjoint(_columns(db_url))
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM vaultbulkimportrun"))}
    assert ids == {1, 2}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and the verdict persists again."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    _insert(_url(migration_config), 2, "completed", _FLOOR, settled=True)

    assert _rows(_url(migration_config))[2] == (_FLOOR, True)
