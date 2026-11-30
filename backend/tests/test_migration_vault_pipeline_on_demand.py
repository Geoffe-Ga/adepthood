"""Round trip for ``f2b7c4e9a1d6``: the ``on_demand`` trigger and the ``deferred`` outcome.

``vaultpipelinerun.trigger``, ``.follow_up_trigger`` and
``vaultpipelinefollowup.trigger`` are ``VARCHAR(20)`` columns guarded by
literal CHECKs, and so are ``vaultpipelinerun.outcome`` and its
``attempt_count`` range. Without this migration the first pass an owner
presses from the dashboard, and the first stage the ladder holds back, would
each fail their INSERT on a deployed database. The fixture builds the two
pipeline tables as the parent revision leaves the columns these CHECKs read,
and stamps that revision, like the other single-migration round trips.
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

from models.vault_pipeline_run import PIPELINE_TRIGGERS, VaultPipelineOutcome
from services.creek_vault_pipeline import VaultPipelineTrigger

_BASE_REVISION = "d94d894e18f8"  # pragma: allowlist secret
_REVISION = "f2b7c4e9a1d6"  # pragma: allowlist secret

_ON_DEMAND = "on_demand"
_BULK = "bulk_import"
_JOURNAL = "journal_write"
_DEFERRED = "deferred"
_COMPLETED = "completed"

_RUN_INSERT = (
    "INSERT INTO vaultpipelinerun (id, outcome, attempt_count, trigger, follow_up_trigger)"
    " VALUES (:id, :outcome, :attempts, :trigger, :follow)"
)
_FOLLOW_UP_INSERT = "INSERT INTO vaultpipelinefollowup (id, trigger) VALUES (:id, :trigger)"

_OLD_TRIGGERS = "'journal_write', 'document_import', 'bulk_import'"
_OLD_OUTCOMES = "'queued', 'attempted', 'completed', 'incomplete', 'failed', 'ambiguous'"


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
    """Create the CHECKed columns as ``d94d894e18f8`` leaves them, with one row each."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE vaultpipelinerun (id INTEGER NOT NULL,"
                " outcome VARCHAR(20) NOT NULL, attempt_count INTEGER NOT NULL,"
                " trigger VARCHAR(20), follow_up_trigger VARCHAR(20), PRIMARY KEY (id),"
                " CONSTRAINT ck_vaultpipelinerun_outcome_valid CHECK"
                f" (outcome IN ({_OLD_OUTCOMES})),"
                " CONSTRAINT ck_vaultpipelinerun_attempt_count_range CHECK"
                " ((outcome = 'queued' AND attempt_count = 0) OR"
                " (outcome != 'queued' AND attempt_count >= 1)),"
                " CONSTRAINT ck_vaultpipelinerun_trigger_valid CHECK"
                f" (trigger IS NULL OR trigger IN ({_OLD_TRIGGERS})),"
                " CONSTRAINT ck_vaultpipelinerun_follow_up_trigger_valid CHECK"
                f" (follow_up_trigger IS NULL OR follow_up_trigger IN ({_OLD_TRIGGERS})))"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE vaultpipelinefollowup (id INTEGER NOT NULL,"
                " trigger VARCHAR(20) NOT NULL, PRIMARY KEY (id),"
                " CONSTRAINT ck_vaultpipelinefollowup_trigger_valid CHECK"
                f" (trigger IN ({_OLD_TRIGGERS})))"
            )
        )
        conn.execute(
            text(_RUN_INSERT),
            {"id": 1, "outcome": _COMPLETED, "attempts": 1, "trigger": _JOURNAL, "follow": None},
        )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'pipeline_on_demand.sqlite'}"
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


def _execute(db_url: str, statement: str, params: dict[str, object]) -> None:
    """Run one write as a non-ORM writer would (raises on a CHECK violation)."""
    with _connect(db_url) as conn:
        conn.execute(text(statement), params)


def _run(row_id: int, outcome: str, attempts: int, trigger: str | None) -> dict[str, object]:
    return {
        "id": row_id,
        "outcome": outcome,
        "attempts": attempts,
        "trigger": trigger,
        "follow": trigger,
    }


def _runs(db_url: str) -> list[tuple[int, str, int, str | None, str | None]]:
    """Every run row as ``(id, outcome, attempt_count, trigger, follow_up_trigger)``."""
    with _connect(db_url) as conn:
        found = conn.execute(
            text(
                "SELECT id, outcome, attempt_count, trigger, follow_up_trigger"
                " FROM vaultpipelinerun"
            )
        )
        return sorted((row[0], row[1], row[2], row[3], row[4]) for row in found)


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_the_stored_vocabularies_match_their_enums() -> None:
    """The model's frozen lists are exactly the enums the pipeline records."""
    assert set(PIPELINE_TRIGGERS) == {trigger.value for trigger in VaultPipelineTrigger}
    assert _ON_DEMAND in PIPELINE_TRIGGERS
    assert VaultPipelineOutcome.DEFERRED.value == _DEFERRED


def test_upgrade_admits_on_demand_and_an_unattempted_deferred_row(
    migration_config: Config,
) -> None:
    """An owner's pass, its follow-up, its intent, and a held-back stage all persist."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _execute(db_url, _RUN_INSERT, _run(2, _COMPLETED, 1, _ON_DEMAND))
    _execute(db_url, _RUN_INSERT, _run(3, _DEFERRED, 0, _ON_DEMAND))
    _execute(db_url, _FOLLOW_UP_INSERT, {"id": 1, "trigger": _ON_DEMAND})

    assert _runs(db_url) == [
        (1, _COMPLETED, 1, _JOURNAL, None),
        (2, _COMPLETED, 1, _ON_DEMAND, _ON_DEMAND),
        (3, _DEFERRED, 0, _ON_DEMAND, _ON_DEMAND),
    ]


@pytest.mark.parametrize(
    ("statement", "params"),
    [
        pytest.param(_RUN_INSERT, _run(2, _COMPLETED, 1, "unheard_of"), id="trigger"),
        pytest.param(_RUN_INSERT, _run(2, "unheard_of", 1, None), id="outcome"),
        pytest.param(_RUN_INSERT, _run(2, _DEFERRED, 1, None), id="deferred-with-an-attempt"),
        pytest.param(_RUN_INSERT, _run(2, _COMPLETED, 0, None), id="completed-without-one"),
        pytest.param(_FOLLOW_UP_INSERT, {"id": 1, "trigger": "nope"}, id="intent"),
    ],
)
def test_upgrade_still_refuses_what_the_checks_forbid(
    migration_config: Config, statement: str, params: dict[str, object]
) -> None:
    """Widening admits one trigger and one unattempted outcome; nothing else loosens."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _execute(_url(migration_config), statement, params)


def test_downgrade_rescopes_on_demand_and_drops_deferred_rows(migration_config: Config) -> None:
    """An owner's pass reads as the bulk pass an older build knows; held-back rows go."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _execute(db_url, _RUN_INSERT, _run(2, _COMPLETED, 1, _ON_DEMAND))
    _execute(db_url, _RUN_INSERT, _run(3, _DEFERRED, 0, _ON_DEMAND))
    _execute(db_url, _FOLLOW_UP_INSERT, {"id": 1, "trigger": _ON_DEMAND})

    command.downgrade(migration_config, _BASE_REVISION)

    assert _runs(db_url) == [
        (1, _COMPLETED, 1, _JOURNAL, None),
        (2, _COMPLETED, 1, _BULK, _BULK),
    ]
    with _connect(db_url) as conn:
        intents = conn.execute(text("SELECT trigger FROM vaultpipelinefollowup")).scalars().all()
    assert intents == [_BULK]
    with pytest.raises(IntegrityError, match="CHECK"):
        _execute(db_url, _RUN_INSERT, _run(4, _DEFERRED, 0, None))
    with pytest.raises(IntegrityError, match="CHECK"):
        _execute(db_url, _RUN_INSERT, _run(4, _COMPLETED, 1, _ON_DEMAND))


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _execute(db_url, _RUN_INSERT, _run(2, _DEFERRED, 0, _ON_DEMAND))

    assert _runs(db_url)[-1] == (2, _DEFERRED, 0, _ON_DEMAND, _ON_DEMAND)
