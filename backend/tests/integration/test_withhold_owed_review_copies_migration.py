"""The backfill that owes already-affected reviews runs on a real Postgres (#3060).

``b8d4f1a6c3e7`` widens a CHECK and walks folds with a recursive query inside an
``INSERT`` and an ``UPDATE``. Its SQLite test holds every case of the rule; this
drives the revision on the production dialect against the real parent schema:
which rows it owes, and that the debt survives a downgrade and the way back up.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

pytestmark = pytest.mark.integration

_BACKEND_ROOT = Path(__file__).resolve().parents[2]
_PARENT_REVISION = "c7a3e9d15f28"  # pragma: allowlist secret
_REVISION = "b8d4f1a6c3e7"  # pragma: allowlist secret
_TEST_EMAIL = "withhold-owed-3060@example.test"
_VAULT = "a" * 32

_USER = (
    'INSERT INTO "user" (email, password_hash, offering_balance, created_at,'
    " monthly_reset_date, monthly_messages_used) VALUES (:email, 'x', 0, now(), now(), 0)"
)
_ENTRY = (
    "INSERT INTO journalentry (user_id, timestamp, updated_at, message, sender, tag, status,"
    " classification, vault_ref, vault_destination)"
    " SELECT id, now(), now(), :label, 'user', 'freeform', 'finished', :tier, 'frag', :vault"
    ' FROM "user" WHERE email = :email'
)
_QUOTE = (
    "INSERT INTO promotedquote (user_id, source_kind, source_entry_id, included_in_entry_id,"
    " anchor_start, anchor_end, anchor_text, stale, created_at, updated_at)"
    " SELECT s.user_id, 'entry', s.id, t.id, 0, 1, 'x', false, now(), now()"
    ' FROM journalentry s JOIN journalentry t ON t.user_id = s.user_id JOIN "user" u'
    " ON u.id = s.user_id WHERE u.email = :email AND s.message = :source AND t.message = :target"
)
_OWED = (
    "SELECT j.message, o.state, o.destination, j.content_version FROM journalentry j"
    ' JOIN "user" u ON u.id = j.user_id LEFT JOIN journalwithdrawalobligation o'
    " ON o.journal_entry_id = j.id AND o.user_id = j.user_id WHERE u.email = :email"
)


def _config(url: str) -> Config:
    """An Alembic config bound to the isolated integration database."""
    config = Config(str(_BACKEND_ROOT / "alembic.ini"))
    config.config_file_name = None
    config.set_main_option("script_location", str(_BACKEND_ROOT / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


async def _run(url: str, statement: str, params: dict[str, object]) -> list[tuple[object, ...]]:
    """Run one committed statement; return any rows it selects."""
    engine = create_async_engine(url, poolclass=NullPool)
    try:
        async with engine.begin() as connection:
            result = await connection.execute(text(statement), params)
            return [tuple(row) for row in result.all()] if result.returns_rows else []
    finally:
        await engine.dispose()


def _sql(url: str, statement: str, **params: object) -> list[tuple[object, ...]]:
    """Synchronous wrapper bound to this test's account: alembic owns ``asyncio.run``."""
    return asyncio.run(_run(url, statement, {"email": _TEST_EMAIL, **params}))


def _state(url: str) -> dict[object, tuple[object, ...]]:
    """Each seeded entry's ``(state, destination, content_version)``, by label."""
    return {row[0]: row[1:] for row in _sql(url, _OWED)}


@pytest.fixture
def migrated_url(pg_database_url: str, monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    """The lane database, always returned to head and emptied of this test's account."""
    monkeypatch.setenv("DATABASE_URL", pg_database_url)
    try:
        yield pg_database_url
    finally:
        command.upgrade(_config(pg_database_url), "head")
        _sql(pg_database_url, 'DELETE FROM "user" WHERE email = :email')


def test_the_backfill_owes_affected_reviews_and_the_debt_survives_a_downgrade(
    migrated_url: str,
) -> None:
    """A week quoting an Intimate page is owed, and the stage quoting that week; nothing else."""
    config = _config(migrated_url)
    command.downgrade(config, _PARENT_REVISION)
    _sql(migrated_url, _USER)
    tiers = {"page": "intimate", "week": "personal", "stage": "personal", "other": "personal"}
    for label, tier in tiers.items():
        _sql(migrated_url, _ENTRY, label=label, tier=tier, vault=_VAULT)
    for source, target in (("page", "week"), ("week", "stage"), ("other", "other")):
        _sql(migrated_url, _QUOTE, source=source, target=target)

    command.upgrade(config, _REVISION)
    owed = {
        "page": (None, None, 1),
        "week": ("pending_withhold", _VAULT, 2),
        "stage": ("pending_withhold", _VAULT, 2),
        "other": (None, None, 1),
    }
    assert _state(migrated_url) == owed

    command.downgrade(config, _PARENT_REVISION)
    assert _state(migrated_url)["week"] == ("unconfirmed", _VAULT, 2)

    command.upgrade(config, "head")
    assert _state(migrated_url)["week"] == ("unconfirmed", _VAULT, 2)
