"""The migration that owes old review copies still holding an Intimate page's words (#3060).

SQLite cannot replay the chain from empty, so the fixture builds the tables the
backfill reads as the parent revision left them and stamps that revision. The
Postgres lane replays the real chain (``tests/integration``).
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, create_engine, text

_BASE_REVISION = "e5b2d8f4a917"  # pragma: allowlist secret
_REVISION = "d7e1a4c92b36"  # pragma: allowlist secret
_VAULT = "a" * 32
_FORMER_VAULT = "f" * 32

_WRITER = 1
_OTHER_WRITER = 2
_REVOKED_WRITER = 3  # turned journal sorting on, then off
_UNASKED_WRITER = 4

# The pages, by what each is there to show.
_INTIMATE_PAGE = 1
_PERSONAL_PAGE = 2
_WEEK = 10  # quotes the Intimate page
_STAGE = 11  # quotes the week
_LETTER_REVIEW = 12  # quotes a letter on the Intimate page
_FORMER = 13  # quotes the Intimate page; its copy is in a vault since left
_SETTLED = 14  # quotes the Intimate page; an earlier debt was settled before the fix
_UNTOUCHED = 20  # quotes the Personal page
_UNMIRRORED = 21  # quotes the Intimate page; never offered to a vault
_DELETED = 22
_INTIMATE_REVIEW = 23
_GOING = 24  # its deletion is under way
_COURSE_REVIEW = 25  # quotes a published chapter
_OTHERS_REVIEW = 26  # another account's row, quoting its own Personal page
_OTHERS_PAGE = 3
_MASKED_SINCE = 27  # quotes the Intimate page; its debt was settled after the fix
_ALREADY_OWED = 28  # quotes the Intimate page; the fix itself recorded the debt
_REVOKED_PAGE = 4
_REVOKED_REVIEW = 30  # its writer's consent no longer stands
_UNASKED_PAGE = 5
_UNASKED_REVIEW = 31  # its writer was never asked

_NEWLY_OWED = {_WEEK, _STAGE, _LETTER_REVIEW, _FORMER, _SETTLED}


@contextmanager
def _connect(db_url: str) -> Iterator[Connection]:
    """A committing sync connection to ``db_url``."""
    engine = create_engine(db_url.replace("+aiosqlite", ""))
    try:
        with engine.begin() as connection:
            yield connection
    finally:
        engine.dispose()


_SCHEMA = (
    'CREATE TABLE "user" (id INTEGER PRIMARY KEY)',
    (
        "CREATE TABLE journalentry (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, "
        "classification VARCHAR(20), deleted_at DATETIME, vault_ref VARCHAR, "
        "sender VARCHAR(20) NOT NULL DEFAULT 'user', "
        "vault_destination VARCHAR(32), content_version INTEGER NOT NULL DEFAULT 1, "
        "updated_at DATETIME NOT NULL DEFAULT '2026-11-02 08:00:00')"
    ),
    (
        "CREATE TABLE marginalia (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, "
        "journal_entry_id INTEGER NOT NULL)"
    ),
    (
        "CREATE TABLE promotedquote (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, "
        "source_kind VARCHAR(16) NOT NULL, source_entry_id INTEGER, source_marginalia_id INTEGER, "
        "included_in_entry_id INTEGER)"
    ),
    (
        "CREATE TABLE journalwithdrawalobligation (id INTEGER NOT NULL PRIMARY KEY, "
        "user_id INTEGER NOT NULL, journal_entry_id INTEGER NOT NULL, state VARCHAR(16) NOT NULL, "
        "destination VARCHAR(32), created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, "
        "confirmed_at DATETIME, CONSTRAINT ck_journalwithdrawalobligation_state_valid "
        "CHECK (state IN ('pending_delete', 'unconfirmed', 'confirmed', 'pending_withhold')))"
    ),
    (
        "CREATE TABLE corpusconsentevent (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, "
        "source VARCHAR(20) NOT NULL, decision VARCHAR(20) NOT NULL)"
    ),
)

_ENTRY = (
    "INSERT INTO journalentry (id, user_id, classification, deleted_at, vault_ref, "
    "vault_destination) VALUES (:id, :user, :tier, :deleted, :ref, :destination)"
)
_QUOTE = (
    "INSERT INTO promotedquote (user_id, source_kind, source_entry_id, source_marginalia_id, "
    "included_in_entry_id) VALUES (:user, :kind, :entry, :note, :into)"
)
_OBLIGATION = (
    "INSERT INTO journalwithdrawalobligation (user_id, journal_entry_id, state, destination, "
    "created_at, updated_at, confirmed_at) VALUES (1, :entry, :state, :destination, "
    "'2026-11-01 00:00:00', '2026-11-01 00:00:00', :confirmed)"
)


def _entry(entry_id: int, tier: str = "personal", **fields: object) -> dict[str, object]:
    """One mirrored page of the writer's, with ``fields`` overriding any column."""
    return {
        "id": entry_id,
        "user": _WRITER,
        "tier": tier,
        "deleted": None,
        "ref": f"frag-{entry_id}",
        "destination": _VAULT,
        **fields,
    }


def _quote(source: int | None, into: int | None, **fields: object) -> dict[str, object]:
    """One entry quote of ``source`` folded into ``into``, with ``fields`` overriding."""
    return {
        "user": _WRITER,
        "kind": "entry",
        "entry": source,
        "note": None,
        "into": into,
        **fields,
    }


def _seed(connection: Connection) -> None:
    """The parent revision's tables, holding one of each case."""
    for statement in _SCHEMA:
        connection.execute(text(statement))
    connection.execute(text('INSERT INTO "user" (id) VALUES (1), (2), (3), (4)'))
    connection.execute(
        text(_ENTRY),
        [
            _entry(_INTIMATE_PAGE, "intimate"),
            _entry(_PERSONAL_PAGE),
            _entry(_WEEK),
            _entry(_STAGE),
            _entry(_LETTER_REVIEW, "public"),
            _entry(_FORMER, destination=_FORMER_VAULT),
            _entry(_SETTLED),
            _entry(_UNTOUCHED),
            _entry(_UNMIRRORED, ref=None, destination=None),
            _entry(_DELETED, deleted="2026-11-01 00:00:00"),
            _entry(_INTIMATE_REVIEW, "intimate"),
            _entry(_GOING),
            _entry(_COURSE_REVIEW),
            _entry(_MASKED_SINCE),
            _entry(_ALREADY_OWED),
            _entry(_OTHERS_PAGE, user=_OTHER_WRITER),
            _entry(_REVOKED_PAGE, "intimate", user=_REVOKED_WRITER),
            _entry(_REVOKED_REVIEW, user=_REVOKED_WRITER),
            _entry(_UNASKED_PAGE, "intimate", user=_UNASKED_WRITER),
            _entry(_UNASKED_REVIEW, user=_UNASKED_WRITER),
            _entry(_OTHERS_REVIEW, user=_OTHER_WRITER),
        ],
    )
    connection.execute(
        text("INSERT INTO marginalia (id, user_id, journal_entry_id) VALUES (1, 1, 1)")
    )
    folded = (
        _WEEK,
        _FORMER,
        _SETTLED,
        _UNMIRRORED,
        _DELETED,
        _INTIMATE_REVIEW,
        _GOING,
        _MASKED_SINCE,
        _ALREADY_OWED,
    )
    connection.execute(
        text(_QUOTE),
        [
            *(_quote(_INTIMATE_PAGE, into) for into in folded),
            _quote(_INTIMATE_PAGE, None),
            _quote(_WEEK, _STAGE),
            _quote(_STAGE, _WEEK),
            _quote(None, _LETTER_REVIEW, kind="letter", note=1),
            _quote(_PERSONAL_PAGE, _UNTOUCHED),
            _quote(None, _COURSE_REVIEW, kind="course"),
            _quote(_OTHERS_PAGE, _OTHERS_REVIEW, user=_OTHER_WRITER),
            _quote(_REVOKED_PAGE, _REVOKED_REVIEW, user=_REVOKED_WRITER),
            _quote(_UNASKED_PAGE, _UNASKED_REVIEW, user=_UNASKED_WRITER),
        ],
    )
    connection.execute(
        text(_OBLIGATION),
        [
            {
                "entry": _SETTLED,
                "state": "confirmed",
                "destination": _FORMER_VAULT,
                "confirmed": "2026-11-01 00:00:00",
            },
            {
                "entry": _GOING,
                "state": "pending_delete",
                "destination": _VAULT,
                "confirmed": None,
            },
            {
                "entry": _MASKED_SINCE,
                "state": "confirmed",
                "destination": _VAULT,
                "confirmed": "2026-12-30 18:00:00",
            },
            {
                "entry": _ALREADY_OWED,
                "state": "pending_withhold",
                "destination": _VAULT,
                "confirmed": None,
            },
        ],
    )
    connection.execute(
        text(
            "INSERT INTO corpusconsentevent (user_id, source, decision) VALUES "
            "(1, 'journal', 'revoked'), (1, 'journal', 'granted'), (1, 'upload', 'revoked'), "
            "(3, 'journal', 'granted'), (3, 'journal', 'revoked'), (4, 'upload', 'granted')"
        )
    )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'withhold_owed_review_copies.sqlite'}"
    monkeypatch.setenv("DATABASE_URL", async_url)
    with _connect(async_url) as connection:
        _seed(connection)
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


def _obligations(config: Config) -> dict[int, tuple[str, str | None, object]]:
    """Each entry's ``(state, destination, confirmed_at)``."""
    with _connect(_url(config)) as connection:
        rows = connection.execute(
            text(
                "SELECT journal_entry_id, state, destination, confirmed_at "
                "FROM journalwithdrawalobligation"
            )
        )
        return {row[0]: (row[1], row[2], row[3]) for row in rows}


def _stale(config: Config) -> set[int]:
    """The entries whose text version was moved past the one the fixture gave them."""
    with _connect(_url(config)) as connection:
        rows = connection.execute(text("SELECT id FROM journalentry WHERE content_version > 1"))
        return set(rows.scalars())


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_every_review_that_will_be_replaced_is_owed(migration_config: Config) -> None:
    """Direct quotes, quotes of quotes and letter quotes, each bound to the vault it went to.

    A cycle of folds ends the walk rather than the deploy, and nobody's page
    reads as edited.
    """
    before = _obligations(migration_config)

    command.upgrade(migration_config, _REVISION)

    owed = _obligations(migration_config)
    changed = {entry_id for entry_id, row in owed.items() if before.get(entry_id) != row}
    assert changed == _NEWLY_OWED
    assert _stale(migration_config) == _NEWLY_OWED
    assert owed[_WEEK] == ("pending_withhold", _VAULT, None)
    assert owed[_FORMER] == ("pending_withhold", _FORMER_VAULT, None)
    assert owed[_SETTLED] == ("pending_withhold", _VAULT, None)
    with _connect(_url(migration_config)) as connection:
        stamps = connection.execute(text("SELECT DISTINCT updated_at FROM journalentry"))
        assert list(stamps.scalars()) == ["2026-11-02 08:00:00"]


def test_a_copy_nothing_would_replace_is_counted_and_left(
    migration_config: Config, caplog: pytest.LogCaptureFixture
) -> None:
    """Without standing consent the re-send never puts a copy back, so none is taken away."""
    with caplog.at_level(logging.INFO, logger="alembic.runtime.migration"):
        command.upgrade(migration_config, _REVISION)

    assert not {_REVOKED_REVIEW, _UNASKED_REVIEW} & _obligations(migration_config).keys()
    assert (
        "Old review copies: 5 owed for 1 accounts, 2 left without standing consent"
        in caplog.messages
    )


def test_downgrade_keeps_the_debt(migration_config: Config) -> None:
    """The parent build knows the state and works it, so nothing is forgotten."""
    command.upgrade(migration_config, _REVISION)
    owed = _obligations(migration_config)

    command.downgrade(migration_config, _BASE_REVISION)

    assert _obligations(migration_config) == owed
