"""Round trip for ``d4a9c2e6f1b3``: the per-entry vault revision on ``journalentry`` (#3917).

Creek contract 0.52 refuses a journal write at or below the entry's last applied
or withdrawn revision, so every write and withdrawal of an entry carries a
counter that rises under the entry's lock and is committed before the dial. The
fixture builds ``journalentry`` with only the columns this revision does not
touch, plus one row, and stamps the parent revision, like the other
single-migration round trips.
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

_BASE_REVISION = "a7c4e2f9b1d6"  # pragma: allowlist secret
_REVISION = "d4a9c2e6f1b3"  # pragma: allowlist secret

_TABLE = "journalentry"
_COLUMN = "vault_revision"
#: The largest revision Creek accepts, 2**53 - 1: the column must hold it.
_LARGEST = 9007199254740991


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
    """Create ``journalentry`` as the parent revision leaves the columns read here."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE journalentry (id INTEGER NOT NULL,"
                " vault_destination VARCHAR(32), PRIMARY KEY (id))"
            )
        )
        conn.execute(text("INSERT INTO journalentry (id, vault_destination) VALUES (1, NULL)"))


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'journalentry_vault_revision.sqlite'}"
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
    with _connect(db_url) as conn:
        return {column["name"] for column in inspect(conn).get_columns(_TABLE)}


def _revisions(db_url: str) -> list[int]:
    with _connect(db_url) as conn:
        return list(
            conn.execute(text("SELECT vault_revision FROM journalentry ORDER BY id")).scalars()
        )


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_starts_every_row_at_zero_and_holds_the_largest_revision(
    migration_config: Config,
) -> None:
    """An existing row has sent nothing revisioned; a new row defaults to zero too."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    assert _COLUMN in _columns(db_url)
    assert _revisions(db_url) == [0]
    with _connect(db_url) as conn:
        conn.execute(text("INSERT INTO journalentry (id) VALUES (2)"))
        conn.execute(
            text("UPDATE journalentry SET vault_revision = :largest WHERE id = 1"),
            {"largest": _LARGEST},
        )
    assert _revisions(db_url) == [_LARGEST, 0]


def test_downgrade_drops_the_column_and_keeps_rows(migration_config: Config) -> None:
    """An older build never read the counter; the entries themselves stay."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    command.downgrade(migration_config, _BASE_REVISION)

    assert _COLUMN not in _columns(db_url)
    with _connect(db_url) as conn:
        assert list(conn.execute(text("SELECT id FROM journalentry")).scalars()) == [1]


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    assert _revisions(_url(migration_config)) == [0]
