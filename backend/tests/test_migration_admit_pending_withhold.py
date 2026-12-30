"""The migration that lets a review owe its vault copy (#3060).

SQLite cannot replay the chain from empty, so the fixture builds the one table
the revision touches as the parent left it and stamps that revision. The
Postgres lane replays the real chain (``tests/integration``).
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

from models.journal_withdrawal_obligation import JournalWithdrawalState

_BASE_REVISION = "c7a3e9d15f28"  # pragma: allowlist secret
_REVISION = "b8d4f1a6c3e7"  # pragma: allowlist secret
_VAULT = "a" * 32

_TABLE = (
    "CREATE TABLE journalwithdrawalobligation (id INTEGER NOT NULL PRIMARY KEY, "
    "user_id INTEGER NOT NULL, journal_entry_id INTEGER NOT NULL, state VARCHAR(16) NOT NULL, "
    "destination VARCHAR(32), created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, "
    "confirmed_at DATETIME, CONSTRAINT ck_journalwithdrawalobligation_state_valid "
    "CHECK (state IN ('pending_delete', 'unconfirmed', 'confirmed')))"
)
_OWE = (
    "INSERT INTO journalwithdrawalobligation (user_id, journal_entry_id, state, destination, "
    "created_at, updated_at) VALUES (1, :entry, :state, :destination, "
    "'2026-11-01 00:00:00', '2026-11-01 00:00:00')"
)


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            yield connection
    finally:
        engine.dispose()


def _url(config: Config) -> str:
    value = config.get_main_option("sqlalchemy.url")
    assert value is not None
    return value


def _owe(config: Config, entry: int, state: str) -> None:
    """Record one obligation in ``state``."""
    with _connect(_url(config)) as connection:
        connection.execute(text(_OWE), {"entry": entry, "state": state, "destination": _VAULT})


def _obligations(config: Config) -> dict[int, tuple[str, str | None]]:
    """Each entry's ``(state, destination)``."""
    with _connect(_url(config)) as connection:
        rows = connection.execute(
            text("SELECT journal_entry_id, state, destination FROM journalwithdrawalobligation")
        )
        return {row[0]: (row[1], row[2]) for row in rows}


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'admit_pending_withhold.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as connection:
        connection.execute(text(_TABLE))
    config = Config(str(Path(__file__).parent.parent / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(Path(__file__).parent.parent / "migrations"))
    config.set_main_option("sqlalchemy.url", async_url)
    command.stamp(config, _BASE_REVISION)
    return config


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_the_upgrade_leaves_every_row_as_it_was(migration_config: Config) -> None:
    """Widening a CHECK is all it does."""
    _owe(migration_config, 1, "pending_delete")
    _owe(migration_config, 2, "confirmed")
    before = _obligations(migration_config)
    command.upgrade(migration_config, _REVISION)
    assert _obligations(migration_config) == before


@pytest.mark.parametrize("state", list(JournalWithdrawalState), ids=str)
def test_the_deployed_check_admits_every_state_the_model_knows(
    migration_config: Config, state: JournalWithdrawalState
) -> None:
    """A state without its migration would fail the first row that needs it."""
    command.upgrade(migration_config, _REVISION)
    _owe(migration_config, 900, state.value)
    assert _obligations(migration_config)[900][0] == state.value


def test_downgrade_keeps_the_debt_under_a_state_the_older_sweep_works(
    migration_config: Config,
) -> None:
    """``unconfirmed`` is what that build withdraws from the vault a row names."""
    command.upgrade(migration_config, _REVISION)
    _owe(migration_config, 7, "pending_withhold")
    _owe(migration_config, 8, "pending_delete")

    command.downgrade(migration_config, _BASE_REVISION)

    assert _obligations(migration_config) == {
        7: ("unconfirmed", _VAULT),
        8: ("pending_delete", _VAULT),
    }
    with pytest.raises(IntegrityError):
        _owe(migration_config, 900, "pending_withhold")
