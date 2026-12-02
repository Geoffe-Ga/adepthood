"""Round trip for ``c8e4f1a7d2b9``: the durable landing stamp on ``journalentry``.

A budgeted journal save stamps its entry before dialling an ingest the budget
may cut short, so a shutdown that cancels the continuation cannot take the
reconciliation with it (#3905, #3918 review). The fixture builds ``journalentry``
with only the columns this revision does not touch, plus one row, and stamps the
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
from sqlalchemy import Connection, create_engine, inspect, text

_BASE_REVISION = "b5d2f8a4c7e3"  # pragma: allowlist secret
_REVISION = "c8e4f1a7d2b9"  # pragma: allowlist secret

_TABLE = "journalentry"
_AT = "vault_landing_at"
_DESTINATION = "vault_landing_destination"
_INDEX = "ix_journalentry_vault_landing_at"
_FINGERPRINT = "f" * 32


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
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'journalentry_vault_landing.sqlite'}"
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


def _indexes(db_url: str) -> set[str | None]:
    with _connect(db_url) as conn:
        return {index["name"] for index in inspect(conn).get_indexes(_TABLE)}


def _stamp_row(db_url: str) -> None:
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "UPDATE journalentry SET vault_landing_at = '2026-12-02 12:00:00',"
                " vault_landing_destination = :fingerprint WHERE id = 1"
            ),
            {"fingerprint": _FINGERPRINT},
        )


def _ids(db_url: str) -> list[int]:
    with _connect(db_url) as conn:
        return list(conn.execute(text("SELECT id FROM journalentry")).scalars().all())


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_upgrade_adds_both_columns_and_the_index_and_keeps_rows(
    migration_config: Config,
) -> None:
    """An existing row reads as no landing in flight; a stamp persists."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    assert {_AT, _DESTINATION} <= _columns(db_url)
    assert _INDEX in _indexes(db_url)
    with _connect(db_url) as conn:
        before = conn.execute(
            text("SELECT vault_landing_at, vault_landing_destination FROM journalentry")
        ).one()
    assert tuple(before) == (None, None)
    _stamp_row(db_url)
    with _connect(db_url) as conn:
        stamped = conn.execute(
            text("SELECT vault_landing_destination FROM journalentry")
        ).scalar_one()
    assert stamped == _FINGERPRINT


def test_downgrade_drops_both_columns_and_the_index_and_keeps_rows(
    migration_config: Config,
) -> None:
    """A stamp is forgotten by an older build; the entry itself is not."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _stamp_row(db_url)

    command.downgrade(migration_config, _BASE_REVISION)

    assert not {_AT, _DESTINATION} & _columns(db_url)
    assert _INDEX not in _indexes(db_url)
    assert _ids(db_url) == [1]


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _stamp_row(db_url)

    assert {_AT, _DESTINATION} <= _columns(db_url)
