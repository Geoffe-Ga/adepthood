"""Round trip for widening ``authidentity.provider`` to ``clerk`` (#4055, ADR 0016).

``provider`` is a ``VARCHAR(16)`` guarded by a CHECK that ``e6f7a8b9c0d1``
wrote as a literal naming Google and Apple. Without this migration a deployed
database would refuse the first Workshop account anyone linked. Downgrade
drops those links, because the narrower CHECK cannot hold them, and leaves
every Google and Apple link as it was.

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
from sqlalchemy import Connection, create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from models.auth_identity import AuthProvider

_BASE_REVISION = "e4b7d1c9a6f3"  # pragma: allowlist secret
_REVISION = "b9d2f6a1c475"  # pragma: allowlist secret
_CLERK = "clerk"
_CLERK_SUBJECT = "user_workshop_one"

_INSERT = (
    "INSERT INTO authidentity (id, user_id, provider, subject, email_at_link_time, created_at)"
    " VALUES (:id, :user_id, :provider, :subject, 'person@example.com', '2026-12-26')"
)

_Row = tuple[int, int, str, str, str, str]

_EXISTING_ROWS: list[_Row] = [
    (1, 1, "google", "google-subject", "person@example.com", "2026-12-26"),
    (2, 1, "apple", "apple-subject", "person@example.com", "2026-12-26"),
]


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as conn:
            yield conn
    finally:
        engine.dispose()


def _insert(conn: Connection, row_id: int, user_id: int, provider: str, subject: str) -> None:
    """Insert one link with raw SQL, so no model rule stands in for the database's."""
    conn.execute(
        text(_INSERT),
        {"id": row_id, "user_id": user_id, "provider": provider, "subject": subject},
    )


def _bootstrap(db_url: str) -> None:
    """Create ``authidentity`` as ``e6f7a8b9c0d1`` left it, with one link per provider."""
    with _connect(db_url) as conn:
        conn.execute(text("CREATE TABLE user (id INTEGER PRIMARY KEY)"))
        conn.execute(text("INSERT INTO user (id) VALUES (1), (2)"))
        conn.execute(
            text(
                "CREATE TABLE authidentity (id INTEGER NOT NULL, user_id INTEGER NOT NULL,"
                " provider VARCHAR(16) NOT NULL, subject VARCHAR(255) NOT NULL,"
                " email_at_link_time VARCHAR(254) NOT NULL, created_at DATETIME NOT NULL,"
                " PRIMARY KEY (id),"
                " CONSTRAINT ck_authidentity_provider_valid CHECK (provider IN"
                " ('google', 'apple')),"
                " FOREIGN KEY(user_id) REFERENCES user (id) ON DELETE CASCADE,"
                " CONSTRAINT uq_authidentity_provider_subject UNIQUE (provider, subject))"
            )
        )
        conn.execute(text("CREATE INDEX ix_authidentity_user_id ON authidentity (user_id)"))
        _insert(conn, 1, 1, "google", "google-subject")
        _insert(conn, 2, 1, "apple", "apple-subject")


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'auth_identity_clerk.sqlite'}"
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


def _rows(config: Config) -> list[_Row]:
    """Every column of every link, so an altered row cannot pass for a kept one."""
    with _connect(_url(config)) as conn:
        found = conn.execute(
            text(
                "SELECT id, user_id, provider, subject, email_at_link_time, created_at"
                " FROM authidentity ORDER BY id"
            )
        )
        return [(row[0], row[1], row[2], row[3], row[4], row[5]) for row in found]


def _index_names(config: Config) -> set[str | None]:
    with _connect(_url(config)) as conn:
        return {index["name"] for index in inspect(conn).get_indexes("authidentity")}


def test_chains_from_its_authored_head(migration_config: Config) -> None:
    """The revision extends the exact head it was authored against."""
    revision = ScriptDirectory.from_config(migration_config).get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION


def test_the_frozen_literal_matches_the_model() -> None:
    """The model's derived CHECK admits exactly what the revision widens to."""
    assert {provider.value for provider in AuthProvider} == {"google", "apple", _CLERK}


def test_the_parent_refuses_a_workshop_link(migration_config: Config) -> None:
    """Before the upgrade the deployed CHECK rejects the new provider."""
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        _insert(conn, 3, 1, _CLERK, _CLERK_SUBJECT)


def test_upgrade_leaves_existing_links_alone(migration_config: Config) -> None:
    """No Google or Apple link changes, and the user index survives the rebuild."""
    command.upgrade(migration_config, _REVISION)
    assert _rows(migration_config) == _EXISTING_ROWS
    assert "ix_authidentity_user_id" in _index_names(migration_config)


def test_upgrade_admits_a_workshop_link_and_no_other_provider(migration_config: Config) -> None:
    """The new provider is accepted and an unknown one is still refused."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        _insert(conn, 3, 1, _CLERK, _CLERK_SUBJECT)
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        _insert(conn, 4, 1, "invented", "invented-subject")
    assert [row[2] for row in _rows(migration_config)] == ["google", "apple", _CLERK]


def test_one_workshop_account_ties_to_one_adepthood_account(migration_config: Config) -> None:
    """A second account cannot claim a Workshop user that is already linked."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        _insert(conn, 3, 1, _CLERK, _CLERK_SUBJECT)
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        _insert(conn, 4, 2, _CLERK, _CLERK_SUBJECT)


def test_downgrade_drops_only_workshop_links(migration_config: Config) -> None:
    """The narrow CHECK returns, and every Google and Apple link is still there."""
    command.upgrade(migration_config, _REVISION)
    with _connect(_url(migration_config)) as conn:
        _insert(conn, 3, 2, _CLERK, _CLERK_SUBJECT)
    command.downgrade(migration_config, _BASE_REVISION)
    assert _rows(migration_config) == _EXISTING_ROWS
    with pytest.raises(IntegrityError), _connect(_url(migration_config)) as conn:
        _insert(conn, 3, 2, _CLERK, _CLERK_SUBJECT)
