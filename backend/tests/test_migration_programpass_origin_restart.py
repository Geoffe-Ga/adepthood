"""Round trip for widening ``programpass.origin`` to ``restart`` (#3954).

``origin`` is a ``VARCHAR(32)`` guarded by a CHECK that ``c3a6c92a0ca9`` last
wrote as a literal naming five origins. Without this migration the first
Restart a deployed database is asked to record would fail its INSERT. Downgrade
keeps every pass, relabelling a Restart-opened one as a begin-again.

The fixture builds the table as the parent revision leaves it and stamps that
revision, like the other single-migration round trips.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, create_engine, text
from sqlalchemy.exc import IntegrityError

from models.program_pass import PassOrigin

_BASE_REVISION = "c3a6c92a0ca9"  # pragma: allowlist secret
_REVISION = "a16be9a1652d"  # pragma: allowlist secret
_RESTART = "restart"

_INSERT = (
    "INSERT INTO programpass (id, user_id, pass_number, started_on, ended_on, origin,"
    " reached_stage, reached_week, completed) VALUES"
    " (:id, 1, :number, '2026-12-04', NULL, :origin, NULL, NULL, 0)"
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
    """Create ``programpass`` with the CHECKs ``c3a6c92a0ca9`` left, and one first-run pass."""
    with _connect(db_url) as conn:
        conn.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
        conn.execute(text("INSERT INTO user (id) VALUES (1)"))
        conn.execute(
            text(
                "CREATE TABLE programpass (id INTEGER NOT NULL, user_id INTEGER NOT NULL,"
                " pass_number INTEGER NOT NULL, started_on DATE NOT NULL, ended_on DATE,"
                " origin VARCHAR(32) NOT NULL, reached_stage INTEGER, reached_week INTEGER,"
                " completed BOOLEAN NOT NULL, PRIMARY KEY (id),"
                " CONSTRAINT ck_programpass_pass_number_positive CHECK (pass_number >= 1),"
                " CONSTRAINT ck_programpass_origin_valid CHECK (origin IN"
                " ('first_run', 'rescaffold', 'begin_again', 'backfill', 'metta_return')),"
                " FOREIGN KEY(user_id) REFERENCES user (id) ON DELETE CASCADE,"
                " CONSTRAINT uq_programpass_user_pass_number UNIQUE (user_id, pass_number))"
            )
        )
        conn.execute(text(_INSERT), {"id": 1, "number": 1, "origin": "first_run"})


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'pass_origin_restart.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    _bootstrap(async_url)
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _BASE_REVISION)
    return config


def _url(config: Config) -> str:
    value = config.get_main_option("sqlalchemy.url")
    assert value is not None
    return value


def _origins(config: Config) -> list[str]:
    with _connect(_url(config)) as conn:
        return list(conn.execute(text("SELECT origin FROM programpass ORDER BY id")).scalars())


def test_chains_from_its_authored_head(migration_config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(migration_config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_the_frozen_literal_matches_the_model() -> None:
    """The model's derived CHECK admits exactly what the revision widens to."""
    assert {origin.value for origin in PassOrigin} == {
        "first_run",
        "rescaffold",
        "begin_again",
        "backfill",
        "metta_return",
        _RESTART,
    }


def test_the_parent_refuses_a_restart_pass(migration_config: Config) -> None:
    """Before the upgrade the deployed CHECK rejects the new origin."""
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 2, "number": 2, "origin": _RESTART})


def test_upgrade_admits_a_restart_pass_and_keeps_the_rest(migration_config: Config) -> None:
    """The new origin is accepted, an unknown one still refused, and nothing is lost."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 2, "number": 2, "origin": _RESTART})
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 3, "number": 3, "origin": "invented"})
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 4, "number": 1, "origin": "rescaffold"})
    assert _origins(migration_config) == ["first_run", _RESTART]


def test_downgrade_keeps_every_pass_as_a_begin_again(migration_config: Config) -> None:
    """A Restart-opened pass survives the downgrade, relabelled, under the narrow CHECK."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 2, "number": 2, "origin": _RESTART})
    command.downgrade(migration_config, _BASE_REVISION)
    assert _origins(migration_config) == ["first_run", "begin_again"]
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text(_INSERT), {"id": 3, "number": 3, "origin": _RESTART})
