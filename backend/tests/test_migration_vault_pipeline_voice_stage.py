"""Round trip for ``b3d9f1e7a5c2``: ``voice`` as a pipeline stage (#3816).

``vaultpipelinerun.stage`` is guarded by a literal CHECK. Without this
migration the first voice rung a deployed database records would fail its
INSERT. The fixture builds the column as the parent revision leaves it, with one
row of a retired stage and one of a live one, and stamps that revision, like the
other single-migration round trips.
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

from domain.creek_vault import VaultPipelineStage
from models.vault_pipeline_run import STORED_STAGES

_BASE_REVISION = "a323db973038"  # pragma: allowlist secret
_REVISION = "b3d9f1e7a5c2"  # pragma: allowlist secret

_VOICE = "voice"
_OLD_STAGES = "'classify', 'temporal', 'embeddings', 'eddies', 'threads'"
_INSERT = "INSERT INTO vaultpipelinerun (id, stage) VALUES (:id, :stage)"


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
    """Create the CHECKed stage column as ``a323db973038`` leaves it, with two rows."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE vaultpipelinerun (id INTEGER NOT NULL,"
                " stage VARCHAR(20) NOT NULL, PRIMARY KEY (id),"
                f" CONSTRAINT ck_vaultpipelinerun_stage_valid CHECK (stage IN ({_OLD_STAGES})))"
            )
        )
        conn.execute(text(_INSERT), {"id": 1, "stage": "temporal"})
        conn.execute(text(_INSERT), {"id": 2, "stage": "classify"})


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'pipeline_voice_stage.sqlite'}"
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


def _insert(db_url: str, row_id: int, stage: str) -> None:
    """Write one row as a non-ORM writer would (raises on a CHECK violation)."""
    with _connect(db_url) as conn:
        conn.execute(text(_INSERT), {"id": row_id, "stage": stage})


def _stages(db_url: str) -> list[tuple[int, str]]:
    with _connect(db_url) as conn:
        found = conn.execute(text("SELECT id, stage FROM vaultpipelinerun ORDER BY id"))
        return [(row[0], row[1]) for row in found]


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_the_stored_vocabulary_appends_voice_and_keeps_every_older_word() -> None:
    """The model's derived CHECK is the frozen one this revision writes."""
    assert STORED_STAGES == ("classify", "temporal", "embeddings", "eddies", "threads", _VOICE)
    assert VaultPipelineStage.VOICE.value == _VOICE


@pytest.mark.parametrize("stage", STORED_STAGES)
def test_upgrade_admits_every_stored_stage(migration_config: Config, stage: str) -> None:
    """Every word the model may write persists at this revision, voice included."""
    command.upgrade(migration_config, _REVISION)

    _insert(_url(migration_config), 9, stage)

    assert _stages(_url(migration_config))[-1] == (9, stage)


def test_upgrade_still_refuses_a_stage_nobody_defined(migration_config: Config) -> None:
    """Widening admits one stage; nothing else loosens."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _insert(_url(migration_config), 9, "unheard_of")


def test_downgrade_deletes_voice_rows_and_refuses_new_ones(migration_config: Config) -> None:
    """An older build is left only rows it can read; the others are untouched."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert(db_url, 3, _VOICE)

    command.downgrade(migration_config, _BASE_REVISION)

    assert _stages(db_url) == [(1, "temporal"), (2, "classify")]
    with pytest.raises(IntegrityError, match="CHECK"):
        _insert(db_url, 4, _VOICE)


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    _insert(_url(migration_config), 3, _VOICE)

    assert _stages(_url(migration_config))[-1] == (3, _VOICE)
