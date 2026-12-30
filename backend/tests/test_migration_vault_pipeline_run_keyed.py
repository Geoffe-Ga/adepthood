"""Round trip for ``a4d7e2c91b56``: a pipeline row notes whether its pass carried a key (#4156).

``vaultpipelinerun`` gains a nullable ``keyed``. Rows written before it stay
``NULL``, which the refused-key read counts as it always did, so no existing
notice changes with the upgrade. The fixture builds the table as the parent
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

_BASE_REVISION = "c7a3e9d15f28"  # pragma: allowlist secret
_REVISION = "a4d7e2c91b56"  # pragma: allowlist secret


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
                "INSERT INTO vaultpipelinerun (id, stage, outcome) VALUES (1, 'classify', 'failed')"
            )
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_pipeline_keyed.sqlite'}"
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


def _insert_keyed(db_url: str) -> None:
    """Add row 2, a voice pass that carried the key."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "INSERT INTO vaultpipelinerun (id, stage, outcome, keyed)"
                " VALUES (2, 'voice', 'completed', :keyed)"
            ),
            {"keyed": True},
        )


def _notes(db_url: str) -> dict[int, int | None]:
    """Every row's note, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, keyed FROM vaultpipelinerun"))
        return {row[0]: row[1] for row in found}


def _columns(db_url: str) -> set[str]:
    """The table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns("vaultpipelinerun")}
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
    """Nobody noted whether an older pass carried the key, so its row says neither."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert_keyed(db_url)

    assert _notes(db_url) == {1: None, 2: 1}


def test_downgrade_drops_the_note_and_keeps_every_row(migration_config: Config) -> None:
    """The column goes; the rows it annotated stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert_keyed(db_url)

    command.downgrade(migration_config, _BASE_REVISION)

    assert "keyed" not in _columns(db_url)
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM vaultpipelinerun"))}
    assert ids == {1, 2}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and older rows stay unnoted."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _notes(_url(migration_config)) == {1: None}
