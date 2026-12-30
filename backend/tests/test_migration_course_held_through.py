"""Round trip for the ``stageprogress.course_held_through`` migration (issue #3753).

A reset used to hold the Course at the highest stage the person had ENTERED, so
stages only the calendar had opened were shut again. The column holds the
highest stage the Course had open. The backfill starts every row from its
entered mark and restores what a closed pass's own calendar shows was shut.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, Integer, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlmodel import SQLModel

from domain.constants import STAGE_DURATIONS_DAYS
from models.stage_progress import StageProgress

_BASE_REVISION = "ddd68fb82743"  # pragma: allowlist secret
_REVISION = "4d8b2f6e1a93"  # pragma: allowlist secret
_TABLE = "stageprogress"
_COLUMN = "course_held_through"
# User 1 entered stage 3 and was reset twice, from calendars on stages 6 and 4;
# user 2 entered stage 7 and was reset there; user 3 has only a live pass.
_SHUT_OUT_USER = 1
_KEPT_PACE_USER = 2
_NEVER_RESET_USER = 3
_KEPT_DAY = 5
_USER_COUNT = 3


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as conn:
            yield conn
    finally:
        engine.dispose()


def _seed(conn: Connection) -> None:
    """The two tables as the parent revision leaves them, with the three accounts."""
    conn.execute(
        text(
            "CREATE TABLE stageprogress (id INTEGER PRIMARY KEY,"
            " user_id INTEGER NOT NULL UNIQUE, current_stage INTEGER NOT NULL,"
            " highest_stage_reached INTEGER NOT NULL, highest_drip_day INTEGER NOT NULL)"
        )
    )
    conn.execute(
        text(
            "CREATE TABLE programpass (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,"
            " pass_number INTEGER NOT NULL, reached_stage INTEGER)"
        )
    )
    conn.execute(
        text(
            "INSERT INTO stageprogress"
            " (user_id, current_stage, highest_stage_reached, highest_drip_day)"
            " VALUES (1, 1, 3, 21), (2, 1, 7, 5), (3, 2, 2, 0)"
        )
    )
    conn.execute(
        text(
            "INSERT INTO programpass (user_id, pass_number, reached_stage) VALUES"
            " (1, 1, 6), (1, 2, 4), (1, 3, NULL), (2, 1, 7), (2, 2, NULL), (3, 1, NULL)"
        )
    )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database holding the three accounts, stamped at the parent."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'course_held_through.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as conn:
        _seed(conn)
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
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {c["name"] for c in inspect(engine).get_columns(_TABLE)}
    finally:
        engine.dispose()


def _held(db_url: str) -> dict[int, tuple[int, int]]:
    """Every account's ``(stage held, drip day held)``."""
    with _connect(db_url) as conn:
        rows = conn.execute(
            text("SELECT user_id, course_held_through, highest_drip_day FROM stageprogress")
        )
        return {int(user): (int(stage), int(day)) for user, stage, day in rows}


def _days(db_url: str) -> dict[int, int]:
    with _connect(db_url) as conn:
        rows = conn.execute(text("SELECT user_id, highest_drip_day FROM stageprogress"))
        return {int(user): int(day) for user, day in rows}


def test_the_model_declares_a_non_null_integer_defaulting_to_stage_one() -> None:
    column = SQLModel.metadata.tables[_TABLE].c[_COLUMN]
    assert column.nullable is False
    assert isinstance(column.type, Integer)
    assert StageProgress.model_fields[_COLUMN].default == 1


def test_the_migration_chains_onto_a_single_head(migration_config: Config) -> None:
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_restores_the_stages_a_reset_shut_and_keeps_every_other_mark(
    migration_config: Config,
) -> None:
    command.upgrade(migration_config, _REVISION)

    assert _held(_url(migration_config)) == {
        _SHUT_OUT_USER: (6, STAGE_DURATIONS_DAYS[5]),
        _KEPT_PACE_USER: (7, _KEPT_DAY),
        _NEVER_RESET_USER: (2, 0),
    }


def test_upgrade_refuses_a_stage_below_one(migration_config: Config) -> None:
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        conn.execute(text("UPDATE stageprogress SET course_held_through = 0"))


def test_downgrade_holds_the_entered_mark_whole_and_keeps_the_rows(
    migration_config: Config,
) -> None:
    """Below a later held stage the entered one was fully open, so all of it stays held."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    with _connect(db_url) as conn:
        conn.execute(text("UPDATE stageprogress SET highest_drip_day = 2 WHERE user_id = 1"))

    command.downgrade(migration_config, _BASE_REVISION)

    assert _COLUMN not in _columns(db_url)
    days = _days(db_url)
    assert len(days) == _USER_COUNT
    assert days == {
        _SHUT_OUT_USER: STAGE_DURATIONS_DAYS[2],
        _KEPT_PACE_USER: _KEPT_DAY,
        _NEVER_RESET_USER: 0,
    }

    command.upgrade(migration_config, _REVISION)
    assert _COLUMN in _columns(db_url)
