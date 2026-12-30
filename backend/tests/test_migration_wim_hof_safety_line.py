"""The Wim Hof preset's safety warning reaches databases seeded before it (#3072).

``seed_practices`` only inserts presets that are missing, so a deployed row keeps
the text it was first seeded with: rewording the copy alone would warn nobody on
an existing database. This migration rewrites that one seeded row, and only when
it still holds the exact old words. A person's own practice, or a catalog row
somebody has since edited, is left as it is.

The fixture builds ``practice`` as far as the migration reads it and stamps the
parent revision, like the other single-migration round trips.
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

from seed_practice_copy import PRESET_COPY

_BASE_REVISION = "c7a3e9d15f28"  # pragma: allowlist secret
_REVISION = "e5b2d8f4a917"  # pragma: allowlist secret

_NAME = "Wim Hof method"
_STAGE = 5
_OLD = (
    "Take 30-40 deep, full breaths in through the nose or mouth, exhaling "
    "passively. After the final exhale, hold without breath until the "
    "natural urge returns; then inhale fully and hold for 15 seconds. "
    "Repeat three rounds, then rest in the stillness that follows."
)
_EDITED = _OLD + " Keep a blanket close."

_SEEDED = 1
_OWN_COPY = 2
_EDITED_SEED = 3
_OTHER_PRESET = 4
#: id -> (stage, name, owner, instructions)
_ROWS: dict[int, tuple[int, str, int | None, str]] = {
    _SEEDED: (_STAGE, _NAME, None, _OLD),
    _OWN_COPY: (_STAGE, _NAME, 7, _OLD),
    _EDITED_SEED: (_STAGE, _NAME, None, _EDITED),
    _OTHER_PRESET: (_STAGE, "Lion's Breath", None, _OLD),
}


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
    """Create ``practice`` holding the seeded row and three that must not change."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE practice (id INTEGER PRIMARY KEY, stage_number INTEGER NOT NULL,"
                " name VARCHAR(255) NOT NULL, instructions VARCHAR(10000) NOT NULL,"
                " submitted_by_user_id INTEGER)"
            )
        )
        for row_id, (stage, name, owner, instructions) in _ROWS.items():
            conn.execute(
                text(
                    "INSERT INTO practice (id, stage_number, name, submitted_by_user_id,"
                    " instructions) VALUES (:id, :stage, :name, :owner, :instructions)"
                ),
                {
                    "id": row_id,
                    "stage": stage,
                    "name": name,
                    "owner": owner,
                    "instructions": instructions,
                },
            )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'wim_hof_safety_line.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    _bootstrap(async_url)
    cfg = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    cfg.config_file_name = None
    cfg.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    cfg.set_main_option("sqlalchemy.url", async_url)
    command.stamp(cfg, _BASE_REVISION)
    return cfg


def _instructions(cfg: Config) -> dict[int, str]:
    """Every practice's instructions, by id."""
    db_url = cfg.get_main_option("sqlalchemy.url")
    assert db_url is not None
    with _connect(db_url) as conn:
        return {
            row[0]: row[1] for row in conn.execute(text("SELECT id, instructions FROM practice"))
        }


def _before() -> dict[int, str]:
    """The instructions as the fixture laid them down."""
    return {row_id: row[3] for row_id, row in _ROWS.items()}


def test_the_migration_is_on_the_one_chain(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_gives_the_seeded_row_the_warning_and_touches_no_other(
    migration_config: Config,
) -> None:
    """The seeded row ends up reading exactly as a fresh database's does.

    A later rewording of this preset brings its own migration, and moves this
    comparison with it.
    """
    command.upgrade(migration_config, _REVISION)

    _, fresh = PRESET_COPY[_NAME]
    assert _instructions(migration_config) == {**_before(), _SEEDED: fresh}


def test_downgrade_restores_the_old_text(migration_config: Config) -> None:
    """Down puts the seeded words back, and still leaves the other rows alone."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)

    assert _instructions(migration_config) == _before()


def test_upgrade_on_a_database_with_no_presets_yet_changes_nothing(
    migration_config: Config,
) -> None:
    """A fresh database migrates before it is seeded, so there is no row to find."""
    db_url = migration_config.get_main_option("sqlalchemy.url")
    assert db_url is not None
    with _connect(db_url) as conn:
        conn.execute(text("DELETE FROM practice"))

    command.upgrade(migration_config, _REVISION)

    assert _instructions(migration_config) == {}
