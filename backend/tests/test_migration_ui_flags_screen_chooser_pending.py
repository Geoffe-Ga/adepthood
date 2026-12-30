"""Round trip for ``a323db973038``: owe the screen chooser to older accounts.

Follow-up to #4047 (#4017). ``useruiflags`` gains ``screen_chooser_pending``,
``NOT NULL`` with a server default of off, because a new account meets the
chooser inside its welcome. The revision sets it for accounts that already saw
the welcome and never chose: a Journal, Prompts or Map flag can only be off if
it was switched off through #4047's chooser or Settings, so those accounts owe
nothing. The fixture builds the two tables this revision reads as the parent
revision leaves them, and stamps that revision.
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

_BASE_REVISION = "4d8b2f6e1a93"  # pragma: allowlist secret
_REVISION = "a323db973038"  # pragma: allowlist secret
_TABLE = "useruiflags"
_COLUMN = "screen_chooser_pending"
_SELECT_FLAG = text("SELECT screen_chooser_pending FROM useruiflags WHERE user_id = :user_id")

# Users the fixture seeds, by what their stored rows say.
_KEPT_EVERY_SCREEN = 1
_TURNED_JOURNAL_OFF = 2
_TURNED_MAP_OFF = 3
_TURNED_ONLY_A_RING_OFF = 4
_NO_PREFERENCES_ROW = 5
_NOT_YET_WELCOMED = 6
_SEEDED_ACCOUNTS = 6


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
    """Create both tables as the parent revision leaves them, with seeded accounts."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE useruiflags (id INTEGER PRIMARY KEY,"
                " has_seen_welcome BOOLEAN NOT NULL DEFAULT 0,"
                " energy_scaffolding_archived BOOLEAN NOT NULL DEFAULT 0,"
                " user_id INTEGER NOT NULL UNIQUE)"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE userdepthpreferences (id INTEGER PRIMARY KEY,"
                " enable_habits BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_practices BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_course BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_sangha BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_journal BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_prompts BOOLEAN DEFAULT '1' NOT NULL,"
                " enable_map BOOLEAN DEFAULT '1' NOT NULL,"
                " user_id INTEGER NOT NULL UNIQUE)"
            )
        )
        for user_id in (
            _KEPT_EVERY_SCREEN,
            _TURNED_JOURNAL_OFF,
            _TURNED_MAP_OFF,
            _TURNED_ONLY_A_RING_OFF,
            _NO_PREFERENCES_ROW,
        ):
            conn.execute(
                text("INSERT INTO useruiflags (has_seen_welcome, user_id) VALUES (1, :user_id)"),
                {"user_id": user_id},
            )
        conn.execute(
            text("INSERT INTO useruiflags (has_seen_welcome, user_id) VALUES (0, :user_id)"),
            {"user_id": _NOT_YET_WELCOMED},
        )
        for user_id, journal, map_, course in (
            (_KEPT_EVERY_SCREEN, True, True, True),
            (_TURNED_JOURNAL_OFF, False, True, True),
            (_TURNED_MAP_OFF, True, False, True),
            (_TURNED_ONLY_A_RING_OFF, True, True, False),
        ):
            conn.execute(
                text(
                    "INSERT INTO userdepthpreferences"
                    " (user_id, enable_journal, enable_map, enable_course)"
                    " VALUES (:user_id, :journal, :map, :course)"
                ),
                {"user_id": user_id, "journal": journal, "map": map_, "course": course},
            )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'ui_flags_screen_chooser_pending.sqlite'}"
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
    """The flags table's column names."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        return {column["name"] for column in inspect(engine).get_columns(_TABLE)}
    finally:
        engine.dispose()


def _owed(db_url: str, user_id: int) -> bool:
    """Whether ``user_id``'s flags row says the chooser is still owed."""
    with _connect(db_url) as conn:
        return bool(conn.execute(_SELECT_FLAG, {"user_id": user_id}).scalar_one())


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_owes_the_chooser_to_a_welcomed_account_that_never_chose(
    migration_config: Config,
) -> None:
    """Every screen on (or no stored choices at all): the chooser is still to come."""
    command.upgrade(migration_config, _REVISION)

    db_url = _url(migration_config)
    assert _owed(db_url, _KEPT_EVERY_SCREEN) is True
    assert _owed(db_url, _NO_PREFERENCES_ROW) is True


def test_upgrade_owes_nothing_to_an_account_that_already_turned_a_new_screen_off(
    migration_config: Config,
) -> None:
    """A Journal or Map flag that is off can only have come from #4047's surfaces."""
    command.upgrade(migration_config, _REVISION)

    db_url = _url(migration_config)
    assert _owed(db_url, _TURNED_JOURNAL_OFF) is False
    assert _owed(db_url, _TURNED_MAP_OFF) is False


def test_upgrade_still_owes_the_chooser_after_only_a_ring_was_turned_off(
    migration_config: Config,
) -> None:
    """A ring switched off before #4047 says nothing about Journal, Prompts or Map."""
    command.upgrade(migration_config, _REVISION)

    assert _owed(_url(migration_config), _TURNED_ONLY_A_RING_OFF) is True


def test_upgrade_owes_nothing_to_an_account_still_to_see_the_welcome(
    migration_config: Config,
) -> None:
    """The welcome itself carries the chooser, so it is not owed separately."""
    command.upgrade(migration_config, _REVISION)

    assert _owed(_url(migration_config), _NOT_YET_WELCOMED) is False


def test_upgrade_defaults_new_rows_to_owing_nothing(migration_config: Config) -> None:
    """A flags row inserted after the upgrade without the column reads it off."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    new_user = 9
    with _connect(db_url) as conn:
        conn.execute(
            text("INSERT INTO useruiflags (user_id) VALUES (:user_id)"), {"user_id": new_user}
        )

    assert _owed(db_url, new_user) is False


def test_downgrade_drops_the_column_and_keeps_the_rows(migration_config: Config) -> None:
    """The column goes; every flags row stays."""
    command.upgrade(migration_config, _REVISION)

    command.downgrade(migration_config, _BASE_REVISION)

    db_url = _url(migration_config)
    assert _COLUMN not in _columns(db_url)
    with _connect(db_url) as conn:
        count = conn.execute(text("SELECT COUNT(*) FROM useruiflags")).scalar_one()
    assert count == _SEEDED_ACCOUNTS


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _COLUMN in _columns(_url(migration_config))
