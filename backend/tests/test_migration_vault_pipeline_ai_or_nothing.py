"""Round trip for ``c4e8a2f6b9d1``: a new failure reason, and no ``temporal`` left going (#3817).

Two things a deployed database needs before the "AI or nothing" build runs on it:

* ``vaultpipelinerun.failure_code`` is a ``VARCHAR(32)`` guarded by a literal
  CHECK (last written by ``166523efc36e``). Without widening it, the first run
  recorded as failed for want of a model would fail its INSERT.
* ``temporal`` is no longer a rung. Its finished rows stay exactly as they are;
  a row an older build left ``queued`` or ``attempted`` would never be answered,
  so each is closed without being deleted.

The fixture builds the table as the parent revision leaves the columns these
statements read, and stamps that revision, like the other single-migration
round trips.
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

from domain.creek_vault import VaultJobFailureCode, VaultPipelineStage
from domain.vault_model_only import RETIRED_PIPELINE_STAGES
from models.vault_pipeline_run import LIVE_STAGES, STORED_STAGES

_BASE_REVISION = "a7c3e9d15b42"  # pragma: allowlist secret
_REVISION = "c4e8a2f6b9d1"  # pragma: allowlist secret

_INFERENCE = "inference_unavailable"

#: The codes this revision's CHECK names.
_CODES_AT_THIS_REVISION = (
    VaultJobFailureCode.REQUEST_KEY_REJECTED,
    VaultJobFailureCode.BUSY,
    VaultJobFailureCode.INFERENCE_UNAVAILABLE,
)
#: The stored and live stage vocabularies as this revision left them.
_STAGES_AT_THIS_REVISION = ("classify", "temporal", "embeddings", "eddies", "threads")
_LIVE_AT_THIS_REVISION = ("classify", "embeddings", "eddies", "threads")
_BUSY = "busy"
_FAILED = "failed"
_TEMPORAL = "temporal"
_CLAIM = "11111111-1111-4111-8111-111111111111"
_CLAIMED_AT = "2026-11-30 00:00:00"

_INSERT = (
    "INSERT INTO vaultpipelinerun"
    " (id, stage, outcome, failure_code, attempt_count, resume_claim_id, resume_claimed_at)"
    " VALUES (:id, :stage, :outcome, :code, :attempts, :claim, :claimed_at)"
)

#: The rows a deployed table may hold when this revision runs: (id, stage,
#: outcome, attempts, leased).
_BEFORE = (
    (1, _TEMPORAL, "completed", 1, False),
    (2, _TEMPORAL, "queued", 0, False),
    (3, _TEMPORAL, "attempted", 1, True),
    (4, "classify", "attempted", 1, True),
    (5, "embeddings", "queued", 0, False),
)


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
    """Create the columns this revision reads, CHECKed as its parent leaves them."""
    with _connect(db_url) as conn:
        conn.execute(
            text(
                "CREATE TABLE vaultpipelinerun (id INTEGER NOT NULL,"
                " stage VARCHAR(20) NOT NULL,"
                " outcome VARCHAR(20) NOT NULL,"
                " failure_code VARCHAR(32),"
                " attempt_count INTEGER NOT NULL,"
                " resume_claim_id VARCHAR(36),"
                " resume_claimed_at DATETIME,"
                " PRIMARY KEY (id),"
                " CONSTRAINT ck_vaultpipelinerun_stage_valid CHECK (stage IN"
                " ('classify', 'temporal', 'embeddings', 'eddies', 'threads')),"
                " CONSTRAINT ck_vaultpipelinerun_attempt_count_range CHECK ("
                "(outcome IN ('queued', 'deferred') AND attempt_count = 0) OR "
                "(outcome NOT IN ('queued', 'deferred') AND attempt_count >= 1)),"
                " CONSTRAINT ck_vaultpipelinerun_resume_claim_complete CHECK ("
                "(resume_claim_id IS NULL AND resume_claimed_at IS NULL) OR "
                "(resume_claim_id IS NOT NULL AND resume_claimed_at IS NOT NULL)),"
                " CONSTRAINT ck_vaultpipelinerun_failure_code_valid CHECK (failure_code IS NULL"
                " OR (outcome = 'failed' AND failure_code IN ('request_key_rejected', 'busy'))))"
            )
        )
        for row_id, stage, outcome, attempts, leased in _BEFORE:
            conn.execute(
                text(_INSERT),
                {
                    "id": row_id,
                    "stage": stage,
                    "outcome": outcome,
                    "code": None,
                    "attempts": attempts,
                    "claim": _CLAIM if leased else None,
                    "claimed_at": _CLAIMED_AT if leased else None,
                },
            )


@pytest.fixture
def migration_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Config:
    """A SQLite database stamped at this migration's parent revision."""
    async_url = f"sqlite+aiosqlite:///{tmp_path / 'vault_pipeline_ai_or_nothing.sqlite'}"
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


def _insert_failed(db_url: str, row_id: int, code: str | None, outcome: str = _FAILED) -> None:
    """Insert one settled classify row as a non-ORM writer would."""
    with _connect(db_url) as conn:
        conn.execute(
            text(_INSERT),
            {
                "id": row_id,
                "stage": "classify",
                "outcome": outcome,
                "code": code,
                "attempts": 1,
                "claim": None,
                "claimed_at": None,
            },
        )


def _rows(db_url: str) -> dict[int, tuple[str, str, str | None, int, str | None]]:
    """Every row by id: ``(stage, outcome, failure_code, attempt_count, resume_claim_id)``."""
    with _connect(db_url) as conn:
        found = conn.execute(
            text(
                "SELECT id, stage, outcome, failure_code, attempt_count, resume_claim_id"
                " FROM vaultpipelinerun"
            )
        )
        return {row[0]: (row[1], row[2], row[3], row[4], row[5]) for row in found}


def test_the_migration_chains_from_its_authored_head(migration_config: Config) -> None:
    """One linear chain: this revision extends the head it was written against."""
    script = ScriptDirectory.from_config(migration_config)
    revision = script.get_revision(_REVISION)
    assert revision is not None
    assert revision.down_revision == _BASE_REVISION
    heads = script.get_heads()
    assert len(heads) == 1
    assert _REVISION in {rev.revision for rev in script.iterate_revisions(heads[0], "base")}


def test_the_stage_column_still_admits_every_word_it_ever_did() -> None:
    """Retiring a rung rewrites no CHECK: the stored vocabulary is the deployed one, in order.

    A later rung only appends (``voice``, ``b3d9f1e7a5c2``, #3816), so the words
    this revision knew are still the stored prefix.
    """
    assert STORED_STAGES[: len(_STAGES_AT_THIS_REVISION)] == _STAGES_AT_THIS_REVISION
    assert RETIRED_PIPELINE_STAGES == (_TEMPORAL,)
    assert LIVE_STAGES[: len(_LIVE_AT_THIS_REVISION)] == _LIVE_AT_THIS_REVISION
    assert _TEMPORAL not in {stage.value for stage in VaultPipelineStage}


@pytest.mark.parametrize("code", _CODES_AT_THIS_REVISION, ids=str)
def test_upgrade_accepts_a_failed_row_naming_every_code_published_by_then(
    migration_config: Config, code: VaultJobFailureCode
) -> None:
    """Every code published by this revision persists at it.

    A later code needs its own migration, and the newest one's round trip
    (``test_migration_vault_pipeline_run_failure_code_interrupted.py``) is where
    every member the model knows is held to the deployed CHECK.
    """
    command.upgrade(migration_config, _REVISION)

    _insert_failed(_url(migration_config), 9, code.value)

    assert _rows(_url(migration_config))[9] == ("classify", _FAILED, code.value, 1, None)


@pytest.mark.parametrize(
    ("outcome", "code"),
    [
        pytest.param(_FAILED, "nope", id="unpublished-code"),
        pytest.param("attempted", _INFERENCE, id="no-model-on-a-run-still-in-flight"),
        pytest.param("incomplete", _INFERENCE, id="no-model-on-a-run-recorded-as-progress"),
    ],
)
def test_upgrade_still_refuses_what_the_check_forbids(
    migration_config: Config, outcome: str, code: str
) -> None:
    """Widening admits one code on failed rows only; nothing else loosens."""
    command.upgrade(migration_config, _REVISION)

    with pytest.raises(IntegrityError, match="CHECK"):
        _insert_failed(_url(migration_config), 9, code, outcome)


def test_upgrade_closes_every_temporal_row_left_going_and_deletes_none(
    migration_config: Config,
) -> None:
    """A queued one was never sent; an attempted one was never answered; both let go of a lease."""
    command.upgrade(migration_config, _REVISION)

    assert _rows(_url(migration_config)) == {
        1: (_TEMPORAL, "completed", None, 1, None),
        2: (_TEMPORAL, "deferred", None, 0, None),
        3: (_TEMPORAL, "ambiguous", None, 1, None),
        4: ("classify", "attempted", None, 1, _CLAIM),
        5: ("embeddings", "queued", None, 0, None),
    }


def test_downgrade_forgets_the_reason_and_keeps_the_run_failed(migration_config: Config) -> None:
    """A no-model row reads as an older build would have recorded it: failed, no reason."""
    command.upgrade(migration_config, _REVISION)
    db_url = _url(migration_config)
    _insert_failed(db_url, 9, _INFERENCE)
    _insert_failed(db_url, 10, _BUSY)

    command.downgrade(migration_config, _BASE_REVISION)

    rows = _rows(db_url)
    assert rows[9] == ("classify", _FAILED, None, 1, None)
    assert rows[10] == ("classify", _FAILED, _BUSY, 1, None)
    assert rows[3] == (_TEMPORAL, "ambiguous", None, 1, None)
    with pytest.raises(IntegrityError, match="CHECK"):
        _insert_failed(db_url, 11, _INFERENCE)


def test_the_round_trip_upgrades_again(migration_config: Config) -> None:
    """Upgrade, downgrade, upgrade: the cycle is repeatable and the reason persists again."""
    command.upgrade(migration_config, _REVISION)
    command.downgrade(migration_config, _BASE_REVISION)
    command.upgrade(migration_config, _REVISION)

    _insert_failed(_url(migration_config), 9, _INFERENCE)

    assert _rows(_url(migration_config))[9] == ("classify", _FAILED, _INFERENCE, 1, None)
