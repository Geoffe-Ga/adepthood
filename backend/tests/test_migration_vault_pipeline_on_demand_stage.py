"""Round trip for ``a7c3e9d15b42``: the ``on_demand_stage`` trigger.

``vaultpipelinerun.trigger``, ``.follow_up_trigger`` and
``vaultpipelinefollowup.trigger`` are ``VARCHAR(20)`` columns guarded by
literal CHECKs. Without this migration the first stage an owner presses from
its own row on the Corpus dashboard would fail its INSERT on a deployed
database. The fixture builds the two pipeline tables as the parent revision
leaves the columns these CHECKs read, and stamps that revision, like the other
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
from sqlalchemy import Connection, create_engine, text
from sqlalchemy.exc import IntegrityError

from models.vault_pipeline_run import PIPELINE_TRIGGERS
from services.creek_vault_pipeline import VaultPipelineTrigger

_BASE_REVISION = "f2b7c4e9a1d6"  # pragma: allowlist secret
_REVISION = "a7c3e9d15b42"  # pragma: allowlist secret

_ON_DEMAND_STAGE = "on_demand_stage"
_ON_DEMAND = "on_demand"
_JOURNAL = "journal_write"

_RUN_INSERT = (
    "INSERT INTO vaultpipelinerun (id, trigger, follow_up_trigger) VALUES (:id, :trigger, :follow)"
)
_FOLLOW_UP_INSERT = "INSERT INTO vaultpipelinefollowup (id, trigger) VALUES (:id, :trigger)"

_OLD_TRIGGERS = "'journal_write', 'document_import', 'bulk_import', 'on_demand'"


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
    """Create the CHECKed columns as ``f2b7c4e9a1d6`` leaves them, with one row."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE vaultpipelinerun (id INTEGER NOT NULL,"
                " trigger VARCHAR(20), follow_up_trigger VARCHAR(20), PRIMARY KEY (id),"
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
        conn.execute(text(_RUN_INSERT), {"id": 1, "trigger": _ON_DEMAND, "follow": None})


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'pipeline_on_demand_stage.sqlite'}"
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


def _run(row_id: int, trigger: str | None) -> dict[str, object]:
    return {"id": row_id, "trigger": trigger, "follow": trigger}


def _runs(db_url: str) -> list[tuple[int, str | None, str | None]]:
    """Every run row as ``(id, trigger, follow_up_trigger)``."""
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, trigger, follow_up_trigger FROM vaultpipelinerun"))
        return sorted((row[0], row[1], row[2]) for row in found)


def _intents(db_url: str) -> list[str]:
    with _connect(db_url) as conn:
        return list(conn.execute(text("SELECT trigger FROM vaultpipelinefollowup")).scalars().all())


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_the_stored_vocabulary_matches_the_trigger_enum() -> None:
    """The model's frozen trigger list is exactly the enum the pipeline records."""
    assert set(PIPELINE_TRIGGERS) == {trigger.value for trigger in VaultPipelineTrigger}
    assert _ON_DEMAND_STAGE in PIPELINE_TRIGGERS


def test_upgrade_admits_a_pressed_stage_on_all_three_columns(migration_config: Config) -> None:
    """A pressed stage, a follow-up carrying its scope, and its intent all persist."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _execute(db_url, _RUN_INSERT, _run(2, _ON_DEMAND_STAGE))
    _execute(db_url, _FOLLOW_UP_INSERT, {"id": 1, "trigger": _ON_DEMAND_STAGE})

    assert _runs(db_url) == [
        (1, _ON_DEMAND, None),
        (2, _ON_DEMAND_STAGE, _ON_DEMAND_STAGE),
    ]
    assert _intents(db_url) == [_ON_DEMAND_STAGE]


@pytest.mark.parametrize(
    ("statement", "params"),
    [
        pytest.param(_RUN_INSERT, _run(2, "unheard_of"), id="run"),
        pytest.param(_FOLLOW_UP_INSERT, {"id": 1, "trigger": "unheard_of"}, id="intent"),
    ],
)
def test_upgrade_still_refuses_a_trigger_nobody_defined(
    migration_config: Config, statement: str, params: dict[str, object]
) -> None:
    """Widening admits one trigger; nothing else loosens."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _execute(_url(migration_config), statement, params)


def test_downgrade_rescopes_a_pressed_stage_to_the_shallowest_older_scope(
    migration_config: Config,
) -> None:
    """A single stage reads as a journal save's pass to an older build, never a whole ladder."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _execute(db_url, _RUN_INSERT, _run(2, _ON_DEMAND_STAGE))
    _execute(db_url, _FOLLOW_UP_INSERT, {"id": 1, "trigger": _ON_DEMAND_STAGE})

    command.downgrade(migration_config, _BASE_REVISION)

    assert _runs(db_url) == [(1, _ON_DEMAND, None), (2, _JOURNAL, _JOURNAL)]
    assert _intents(db_url) == [_JOURNAL]
    with pytest.raises(IntegrityError, match="CHECK"):
        _execute(db_url, _RUN_INSERT, _run(3, _ON_DEMAND_STAGE))


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)

    _execute(db_url, _RUN_INSERT, _run(2, _ON_DEMAND_STAGE))

    assert _runs(db_url)[-1] == (2, _ON_DEMAND_STAGE, _ON_DEMAND_STAGE)
