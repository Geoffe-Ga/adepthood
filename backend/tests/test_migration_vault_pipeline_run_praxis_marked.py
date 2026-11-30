"""Round trip for ``d1fbab4e990e``: a classification row keeps its praxis count (#3814).

``vaultpipelinerun`` gains a nullable ``praxis_marked``: a count, on a
classification row alone, ``NULL`` on every row written before it. The fixture
builds the table as the parent revision leaves the columns these statements
touch, and stamps that revision, like the other single-migration round trips.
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

_BASE_REVISION = "c4e8a2f6b9d1"  # pragma: allowlist secret
_REVISION = "d1fbab4e990e"  # pragma: allowlist secret

_CLASSIFY = "classify"
_EDDIES = "eddies"
_MARKED = 9

_INSERT = (
    "INSERT INTO vaultpipelinerun (id, stage, outcome, praxis_marked)"
    " VALUES (:id, :stage, 'completed', :marked)"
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
                "INSERT INTO vaultpipelinerun (id, stage, outcome) VALUES (1, :stage, 'completed')"
            ),
            {"stage": _CLASSIFY},
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_pipeline_praxis_marked.sqlite'}"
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


def _insert(db_url: str, row_id: int, stage: str, marked: int | None) -> None:
    """Insert one settled row as a non-ORM writer would."""
    with _connect(db_url) as conn:
        conn.execute(text(_INSERT), {"id": row_id, "stage": stage, "marked": marked})


def _marked(db_url: str) -> dict[int, int | None]:
    """Every row's praxis count, by id."""
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, praxis_marked FROM vaultpipelinerun"))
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


def test_upgrade_keeps_a_count_on_a_classification_row_and_null_on_older_rows(
    migration_config: Config,
) -> None:
    """A row an older build wrote reads no count; a new one keeps its count, zero included."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _insert(db_url, 2, _CLASSIFY, _MARKED)
    _insert(db_url, 3, _CLASSIFY, 0)
    _insert(db_url, 4, _EDDIES, None)

    assert _marked(db_url) == {1: None, 2: _MARKED, 3: 0, 4: None}


@pytest.mark.parametrize(
    ("stage", "marked"),
    [
        pytest.param(_CLASSIFY, -1, id="negative-count"),
        pytest.param(_EDDIES, 0, id="count-on-a-linker-row"),
    ],
)
def test_upgrade_refuses_what_the_check_forbids(
    migration_config: Config, stage: str, marked: int
) -> None:
    """A count is never negative, and never on a row that is not a classification."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _insert(_url(migration_config), 9, stage, marked)


def test_downgrade_drops_the_count_and_keeps_every_row(migration_config: Config) -> None:
    """The column goes; the rows it annotated stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert(db_url, 2, _CLASSIFY, _MARKED)

    command.downgrade(migration_config, _BASE_REVISION)

    assert "praxis_marked" not in _columns(db_url)
    with _connect(db_url) as conn:
        ids = {row[0] for row in conn.execute(text("SELECT id FROM vaultpipelinerun"))}
    assert ids == {1, 2}


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and the count persists again."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    _insert(_url(migration_config), 2, _CLASSIFY, _MARKED)

    assert _marked(_url(migration_config))[2] == _MARKED
