"""Tests for the FastAPI lifespan seeder hook.

The seeder integration is opt-out via ``SKIP_STARTUP_SEED=1`` so the test
suite (which mounts a fresh in-memory SQLite per test) can avoid the
overhead and per-test row noise.  Production / dev / staging boot through
the seeders, idempotently, every time the app starts.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import sys
from collections.abc import AsyncGenerator, Coroutine, Generator, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import select

import curriculum.stage_correspondence as stage_correspondence_module
import main as main_module

# Direct import rather than a fixture: the lifespan patch needs the engine
# object itself (so it can wire a session factory at it), not a per-test
# session yielded from a fixture.
from conftest import test_engine
from curriculum.stage_correspondence import StageCorrespondenceError, load_stage_correspondence
from database_schema import DatabaseSchemaMismatchError
from main import (
    _log_botmason_provider,
    _log_content_status,
    _recover_provisioning_until_shutdown,
    _seed_startup_data,
    app,
    lifespan,
)
from models.course_stage import CourseStage
from models.practice import Practice
from models.stage_content import StageContent
from observability import remove_app_log_handlers_for_tests
from seed_content import desired_content_records
from seed_practices import PRESET_PRACTICES
from services import app_links, email, journal_encryption
from services.botmason import STUB_SEAM_ENV_VAR
from services.content_repository import reset_content_repository_for_tests
from services.creek_vault_pipeline import VAULT_PIPELINE_UNOWNED_GRACE
from tests.helpers.smtp_env import SMTP_ENV_VALUES

# Origin the production boot requires for the links inside a reset email.
# Any https origin satisfies it; the value only has to be present.
WEB_BASE_URL = "https://app.aptitude.guru"

#: Total preset rows the practice seeder inserts — sourced from
#: ``PRESET_PRACTICES`` so adding a catalog preset doesn't silently drift
#: this test's expectation.
_EXPECTED_PRACTICE_COUNT = len(PRESET_PRACTICES)

_GUMROAD_API_TOKEN_ENV = "GUMROAD_API_TOKEN"
_GUMROAD_WEBHOOK_SECRET_ENV = "GUMROAD_WEBHOOK_SECRET"  # pragma: allowlist secret
_GUMROAD_ENV_VARS = (_GUMROAD_API_TOKEN_ENV, _GUMROAD_WEBHOOK_SECRET_ENV)
_GUMROAD_UNCONFIGURED_MARKER = "gumroad_unconfigured"
_GUMROAD_TOKEN_SENTINEL = "sentinel-gumroad-api-token"  # pragma: allowlist secret


@pytest.fixture
def production_journal_key(monkeypatch: pytest.MonkeyPatch) -> Generator[None, None, None]:
    """Satisfy the production journal-encryption precondition for a boot test.

    A production boot with no ``JOURNAL_ENCRYPTION_KEYS`` now refuses before it
    reaches anything else, so a test about some *other* production startup rule
    has to configure encryption to reach its own subject. The cached key
    registry is cleared on both sides: ``monkeypatch`` restores the variable
    but not the process-wide cache built from it.
    """
    monkeypatch.setenv(journal_encryption.KEYS_ENV_VAR, Fernet.generate_key().decode())
    journal_encryption.reset_cache()
    yield
    journal_encryption.reset_cache()


@pytest.fixture
def production_email_config(monkeypatch: pytest.MonkeyPatch) -> None:
    """Satisfy every production password-recovery precondition for a boot test.

    A production boot that would route password-reset mail to the application
    log refuses, and so does one with no origin for the links inside that mail,
    so a test about some *other* production startup rule has to configure both
    to reach its own subject. Applied even where validator ordering would spare
    the test, so it asserts the rule it is named for rather than the order the
    checks happen to run in.
    """
    monkeypatch.setenv(email.EMAIL_BACKEND_ENV_VAR, email.BACKEND_SMTP)
    for name, value in SMTP_ENV_VALUES.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv(app_links.APP_BASE_URL_ENV_VAR, WEB_BASE_URL)


def _expected_content_count() -> int:
    """Rows the content seeder should produce in this environment.

    Sourced from ``desired_content_records()`` — the vendored manifest's
    chapters plus site resources, which are present in the test environment.
    Computed at call time because the manifest is runtime data.
    """
    return len(desired_content_records())


@asynccontextmanager
async def _isolated_factory_patch() -> AsyncGenerator[None, None]:
    """Redirect ``main.async_session_factory`` at the conftest's SQLite engine.

    The production factory is wired to ``DATABASE_URL`` (Postgres) at module
    import time; tests need the lifespan body to see a SQLite session it can
    actually open instead of failing on a refused TCP connect. Borrows the
    in-memory engine that ``conftest`` already sets up (schema created, ARRAY
    columns swapped to JSON, functional unique indexes installed).
    """
    factory = async_sessionmaker(test_engine, class_=AsyncSession, expire_on_commit=False)
    with (
        patch("main.async_session_factory", new=factory),
        patch("main.require_database_schema_current", new=AsyncMock()),
    ):
        yield


@pytest.mark.asyncio
async def test_seed_startup_data_inserts_stages_practices_and_content(
    db_session: AsyncSession,
) -> None:
    """Happy path: fresh DB ends with all three seeders' rows present after one call."""
    await _seed_startup_data(db_session)

    stages = (await db_session.execute(select(CourseStage))).scalars().all()
    practices = (await db_session.execute(select(Practice))).scalars().all()
    contents = (await db_session.execute(select(StageContent))).scalars().all()

    assert len(stages) == 10
    assert len(practices) == _EXPECTED_PRACTICE_COUNT
    assert len(contents) == _expected_content_count()
    assert len(contents) > 0, "content seeder must produce rows from the vendored manifest"


@pytest.mark.asyncio
async def test_seed_startup_data_is_idempotent(
    db_session: AsyncSession,
) -> None:
    """Running the seeder twice does not duplicate rows."""
    await _seed_startup_data(db_session)
    await _seed_startup_data(db_session)

    stages = (await db_session.execute(select(CourseStage))).scalars().all()
    practices = (await db_session.execute(select(Practice))).scalars().all()

    assert len(stages) == 10
    assert len(practices) == _EXPECTED_PRACTICE_COUNT


@pytest.mark.asyncio
async def test_lifespan_skips_seeding_when_env_flag_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``SKIP_STARTUP_SEED=1`` (used by the test suite) prevents seeder invocation."""
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    with patch("main._seed_startup_data", new=AsyncMock()) as seed_mock:
        async with _isolated_factory_patch(), lifespan(app):
            pass
        seed_mock.assert_not_called()


@pytest.mark.asyncio
async def test_lifespan_invokes_seed_when_env_flag_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Without the opt-out, the lifespan hands the seeder a real session."""
    monkeypatch.delenv("SKIP_STARTUP_SEED", raising=False)
    with patch("main._seed_startup_data", new=AsyncMock()) as seed_mock:
        async with _isolated_factory_patch(), lifespan(app):
            pass
        seed_mock.assert_awaited_once()


@pytest.mark.asyncio
async def test_lifespan_rejects_a_behind_schema_before_seeding_or_serving() -> None:
    """The migration refusal must happen before the lifespan reaches its yield."""
    mismatch = DatabaseSchemaMismatchError("database schema is behind; run the remedy")
    with (
        patch(
            "main.require_database_schema_current",
            new=AsyncMock(side_effect=mismatch),
        ) as schema_check,
        patch("main._seed_startup_data", new=AsyncMock()) as seed_mock,
        pytest.raises(DatabaseSchemaMismatchError, match="behind"),
    ):
        async with lifespan(app):
            pytest.fail("a behind-head database reached the serving lifespan")

    schema_check.assert_awaited_once()
    seed_mock.assert_not_called()


@pytest.mark.asyncio
async def test_lifespan_logs_and_continues_when_seeder_raises(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A seeder failure must not prevent app startup; the error is logged."""
    monkeypatch.delenv("SKIP_STARTUP_SEED", raising=False)

    async def _boom(_session: AsyncSession) -> None:
        raise RuntimeError("table 'practice' does not exist")

    caplog.set_level(logging.WARNING, logger="main")
    with patch("main._seed_startup_data", new=_boom):
        # The lifespan must enter and exit cleanly; absence of an exception
        # here is the assertion that startup was not blocked.
        async with _isolated_factory_patch(), lifespan(app):
            pass

    seed_error = [r for r in caplog.records if "startup seed" in r.getMessage().lower()]
    assert seed_error, "expected a logged warning about the seed failure"


@pytest.mark.asyncio
async def test_pipeline_recovery_that_cannot_connect_is_logged_and_the_loop_goes_on() -> None:
    """Pending durable work must not turn a database outage into a dead recovery loop."""

    async def _cannot_connect(*_args: object, **_kwargs: object) -> None:
        raise OSError("database connection unavailable")

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    later_step = AsyncMock()
    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=_cannot_connect),
        patch("main.resume_corpus_sort_runs", new=later_step),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.settle_staged_uploads", new=AsyncMock()),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        patch.object(main_module.logger, "warning") as warned,
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert [call.args[0] for call in warned.call_args_list] == [
        "creek vault pipeline recovery could not read its run log"
    ]
    later_step.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_recovery_loop_resumes_vault_passes_whose_task_died() -> None:
    """#3864: a pass is taken back on every tick, not only when a process starts.

    The scan leaves an unclaimed row to the request that may still be driving
    it for the stale horizon, so a timer in every worker never hands a live
    foreground climb to the vault pass tick (#3879).
    """
    seen: list[tuple[object, dict[str, object]]] = []

    async def _recorded(factory: object, **kwargs: object) -> None:
        seen.append((factory, kwargs))

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=_recorded),
        patch("main.resume_corpus_sort_runs", new=AsyncMock()),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert seen == [
        (main_module.async_session_factory, {"unowned_grace": VAULT_PIPELINE_UNOWNED_GRACE})
    ]


@pytest.mark.asyncio
async def test_the_recovery_loop_finishes_upload_runs_whose_client_went_quiet() -> None:
    """#3810: an interrupted upload run is pressed for on the tick, beside bulk import recovery."""
    seen: list[tuple[object, object]] = []

    async def _recorded(factory: object, resolve: object) -> None:
        seen.append((factory, resolve))

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=AsyncMock()),
        patch("main.resume_corpus_sort_runs", new=AsyncMock()),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=_recorded),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert seen == [(main_module.async_session_factory, main_module.resolve_creek_vault_client)]


@pytest.mark.asyncio
async def test_the_recovery_loop_follows_staged_uploads_to_their_jobs_end() -> None:
    """#4006: a staged upload's job is polled on the tick, beside the upload-run sweep."""
    seen: list[tuple[object, object]] = []

    async def _recorded(factory: object, resolve: object) -> None:
        seen.append((factory, resolve))

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=AsyncMock()),
        patch("main.resume_corpus_sort_runs", new=AsyncMock()),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.settle_staged_uploads", new=_recorded),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert seen == [(main_module.async_session_factory, main_module.resolve_creek_vault_client)]


@pytest.mark.asyncio
async def test_the_recovery_loop_reconciles_journal_landings_a_shutdown_left() -> None:
    """#3918 review: a dial whose continuation a shutdown cancelled is reconciled every tick."""
    seen: list[tuple[object, object]] = []

    async def _recorded(factory: object, resolve: object) -> None:
        seen.append((factory, resolve))

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=_recorded),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=AsyncMock()),
        patch("main.resume_corpus_sort_runs", new=AsyncMock()),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert seen == [(main_module.async_session_factory, main_module.resolve_creek_vault_client)]


@pytest.mark.asyncio
async def test_the_recovery_loop_resends_owed_journal_entries_every_tick() -> None:
    """#3881: an entry whose vault copy is missing or stale is re-sent with nobody pressing Sort."""
    resend = AsyncMock()

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=AsyncMock()),
        patch("main.resume_corpus_sort_runs", new=AsyncMock()),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.resend_owed_journal_entries", new=resend),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    resend.assert_awaited_once_with(
        main_module.async_session_factory, main_module.resolve_creek_vault_client
    )


@pytest.mark.asyncio
async def test_lifespan_does_not_wait_for_pipeline_recovery_before_serving(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Startup hands pipeline recovery to the loop rather than scanning before it serves.

    The scan handshakes every resumable vault in turn; awaited ahead of the
    lifespan's ``yield`` it could outlast the platform's health check.
    """
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    scans = AsyncMock()

    with patch("main.resume_vault_pipeline_runs", new=scans):
        async with _isolated_factory_patch(), lifespan(app):
            scanned_before_serving = scans.await_count

    assert scanned_before_serving == 0


@pytest.mark.asyncio
async def test_lifespan_never_waits_for_optional_provisioning_recovery(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A hung Creek control plane cannot keep the journal server from booting."""
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    scheduled_names: list[str | None] = []

    async def _blocked_recovery(*_args: object) -> None:
        await asyncio.Event().wait()

    def capture_task(
        coroutine: Coroutine[object, object, None],
        *,
        name: str | None = None,
    ) -> asyncio.Task[None]:
        scheduled_names.append(name)
        task = asyncio.tasks.Task(coroutine, name=name)
        task.cancel()
        return task

    with (
        patch("main.resume_vault_activations", new=_blocked_recovery),
        patch(
            "main.asyncio",
            new=SimpleNamespace(
                CancelledError=asyncio.CancelledError,
                create_task=capture_task,
            ),
        ),
    ):
        async with _isolated_factory_patch(), lifespan(app):
            assert scheduled_names == ["creek-provisioning-recovery", "creek-vault-pass-tick"]


@pytest.mark.asyncio
async def test_seed_startup_data_continues_after_per_seeder_failure(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A failing seeder must not starve the later, independent seeders.

    Without isolation a ``seed_practices`` blow-up (e.g. a new mode lands
    in a CHECK constraint before the seed list catches up) would skip
    ``seed_content`` and leave stage 1 with zero chapter rows — exactly
    the production symptom that motivated the per-seeder try/except.
    """

    async def _boom(_session: AsyncSession) -> int:
        msg = "practice CHECK constraint mismatch"
        raise RuntimeError(msg)

    caplog.set_level(logging.WARNING, logger="main")
    with patch("main.seed_practices", new=_boom):
        await _seed_startup_data(db_session)

    stages = (await db_session.execute(select(CourseStage))).scalars().all()
    contents = (await db_session.execute(select(StageContent))).scalars().all()
    assert len(stages) == 10
    assert len(contents) == _expected_content_count()

    failure_logs = [r for r in caplog.records if "seed_failed" in r.getMessage()]
    assert failure_logs, "expected a logged failure for the practices seeder"
    assert any(getattr(r, "seeder", None) == "practices" for r in failure_logs), (
        "expected the seed_failed log record to carry extra={'seeder': 'practices'}"
    )


@pytest.mark.asyncio
async def test_seed_startup_data_skips_dependents_when_stages_fails(
    db_session: AsyncSession,
) -> None:
    """``seed_practices`` and ``seed_content`` both read from ``CourseStage`` rows.

    If ``seed_stages`` fails, running the dependent seeders against an
    empty stages table would quietly insert nothing and log a misleading
    ``seed_complete inserted=0`` — masking the real failure.  The seeder
    must short-circuit instead.
    """
    calls: list[str] = []

    async def _boom(_session: AsyncSession) -> int:
        msg = "stages table missing"
        raise RuntimeError(msg)

    async def _track_practices(_session: AsyncSession) -> int:
        calls.append("practices")
        return 0

    async def _track_content(_session: AsyncSession) -> int:
        calls.append("content")
        return 0

    with (
        patch("main.seed_stages", new=_boom),
        patch("main.seed_practices", new=_track_practices),
        patch("main.seed_content", new=_track_content),
    ):
        await _seed_startup_data(db_session)

    assert calls == [], f"dependent seeders must not run when stages fails: {calls}"


@pytest.mark.asyncio
async def test_a_malformed_correspondence_artifact_fails_only_the_stages_seeder(
    db_session: AsyncSession,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A broken artifact is a logged ``seed_failed``, not a crash, and dependents wait.

    Drives the real ``seed_stages`` through its default loader seam, so the
    failure is the one a bad committed artifact would produce in production.
    """
    broken = tmp_path / "stage_correspondence.json"
    broken.write_text('{"schema_version": "1.0.0", "stages": [')
    calls: list[str] = []

    async def _track_practices(_session: AsyncSession) -> int:
        calls.append("practices")
        return 0

    async def _track_content(_session: AsyncSession) -> int:
        calls.append("content")
        return 0

    caplog.set_level(logging.ERROR, logger="main")
    with (
        patch(
            "seed_stages.stage_correspondence",
            new=lambda: load_stage_correspondence(broken),
        ),
        patch("main.seed_practices", new=_track_practices),
        patch("main.seed_content", new=_track_content),
    ):
        await _seed_startup_data(db_session)

    assert calls == []
    failures = [r for r in caplog.records if r.getMessage() == "seed_failed seeder=stages"]
    assert len(failures) == 1
    assert failures[0].exc_info is not None
    assert isinstance(failures[0].exc_info[1], StageCorrespondenceError)
    assert (await db_session.execute(select(CourseStage))).scalars().all() == []


@pytest.fixture
def broken_default_artifact(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Point the default artifact path at garbage, with the parse cache emptied.

    The cache is cleared again on the way out, after ``monkeypatch`` restores
    the real path, so no later test inherits the broken artifact or an error.
    """
    broken = tmp_path / "stage_correspondence.json"
    broken.write_text("not json")
    monkeypatch.setattr(stage_correspondence_module, "ARTIFACT_PATH", broken)
    stage_correspondence_module.stage_correspondence.cache_clear()
    try:
        yield broken
    finally:
        monkeypatch.undo()
        stage_correspondence_module.stage_correspondence.cache_clear()


def _execute_fresh_copy(module_name: str) -> ModuleType:
    """Execute ``src/<module_name>.py`` again as a new, unregistered module."""
    path = Path(__file__).resolve().parents[1] / "src" / f"{module_name.replace('.', '/')}.py"
    spec = importlib.util.spec_from_file_location(f"_fresh_{module_name}", path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    # Registered while it executes because dataclass creation looks the
    # defining module up in ``sys.modules``; dropped again so nothing else
    # can import the copy.
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    finally:
        del sys.modules[spec.name]
    return module


@pytest.mark.usefixtures("broken_default_artifact")
@pytest.mark.parametrize("module_name", ["seed_stages", "routers.user_practices"])
def test_importing_a_stage_consumer_does_not_load_the_artifact(module_name: str) -> None:
    """The artifact is parsed on first use, so a bad one cannot break ``import main``.

    ``main`` imports both modules; executing each afresh while the default
    artifact is broken must succeed, and the failure must wait for a caller.
    """
    _execute_fresh_copy(module_name)

    with pytest.raises(StageCorrespondenceError, match="is not valid JSON"):
        _execute_fresh_copy("seed_stages").stage_definitions()


@pytest.mark.asyncio
async def test_seed_startup_data_runs_stages_before_practices(
    db_session: AsyncSession,
) -> None:
    """Pin the stages → practices → content seeder ordering."""
    call_log: list[str] = []

    async def _track_stages(_session: AsyncSession) -> int:
        call_log.append("stages")
        return 0

    async def _track_practices(_session: AsyncSession) -> int:
        call_log.append("practices")
        return 0

    async def _track_content(_session: AsyncSession) -> int:
        call_log.append("content")
        return 0

    with (
        patch("main.seed_stages", new=_track_stages),
        patch("main.seed_practices", new=_track_practices),
        patch("main.seed_content", new=_track_content),
    ):
        await _seed_startup_data(db_session)

    assert call_log == ["stages", "practices", "content"]


def test_content_status_logs_error_when_nothing_vendored(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Issue #397: a content-less deploy is loud at boot, not at first open."""
    empty = tmp_path / "empty"
    empty.mkdir()
    monkeypatch.setenv("CONTENT_DIR", str(empty))
    reset_content_repository_for_tests()
    caplog.set_level(logging.ERROR, logger="main")
    try:
        _log_content_status()
    finally:
        reset_content_repository_for_tests()
    assert any("content_missing_or_invalid" in r.getMessage() for r in caplog.records)


def test_content_status_logs_pin_when_content_vendored(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    root = tmp_path / "content"
    root.mkdir()
    (root / "manifest.json").write_text(
        json.dumps({"schema_version": "1.0.0", "chapters": [], "site_resources": []})
    )
    (root / "CONTENT_VERSION").write_text(
        "sha: " + "c" * 40 + "\nsynced_at: 2026-06-10T00:00:00+00:00\ndigest: sha256:x\n"
    )
    monkeypatch.setenv("CONTENT_DIR", str(root))
    reset_content_repository_for_tests()
    caplog.set_level(logging.INFO, logger="main")
    try:
        _log_content_status()
    finally:
        reset_content_repository_for_tests()
    loaded = [r.getMessage() for r in caplog.records if "content_loaded" in r.getMessage()]
    assert loaded
    assert "c" * 40 in loaded[0]
    assert "chapters=0" in loaded[0]


def test_botmason_provider_logged_at_boot(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Issue #402: the active LLM provider is observable at startup."""
    monkeypatch.setenv("BOTMASON_PROVIDER", "openai")
    monkeypatch.setenv("ENV", "development")
    caplog.set_level(logging.INFO, logger="main")
    _log_botmason_provider()
    messages = [r.getMessage() for r in caplog.records]
    assert any("botmason_provider" in m and "openai" in m for m in messages)


def test_stub_in_production_is_not_an_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Since ADR 0009 phase (a) no configured provider answers a keyless request.

    So ``stub`` in production is no longer a forgotten setting: every
    deployment refuses a keyless app-provider request alike, and saying
    otherwise would tell an operator to set a key nothing reads.
    """
    monkeypatch.setenv("BOTMASON_PROVIDER", "stub")
    monkeypatch.setenv("ENV", "production")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    caplog.set_level(logging.INFO, logger="main")
    _log_botmason_provider()
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert not any("botmason_stub_in_production" in r.getMessage() for r in caplog.records)


def test_a_server_llm_api_key_is_reported_unused_by_name_only(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A deployment still carrying ``LLM_API_KEY`` is told nothing reads it (#3067)."""
    secret = "sk-ant-sentinel-server-key-never-logged"  # pragma: allowlist secret
    monkeypatch.setenv("BOTMASON_PROVIDER", "anthropic")
    monkeypatch.setenv("LLM_API_KEY", secret)
    caplog.set_level(logging.INFO, logger="main")
    _log_botmason_provider()
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("llm_api_key_unused" in m for m in warnings), warnings
    assert all(secret not in r.getMessage() for r in caplog.records)


def test_stub_in_development_does_not_warn(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setenv("BOTMASON_PROVIDER", "stub")
    monkeypatch.setenv("ENV", "development")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    caplog.set_level(logging.INFO, logger="main")
    _log_botmason_provider()
    warnings = [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert warnings == []


@pytest.mark.asyncio
async def test_seed_complete_logs_carry_seeder_name_and_count(
    db_session: AsyncSession,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Success logs must be verifiable from the boot log text alone.

    ``extra={...}`` fields don't render through a plain formatter, so a
    bare ``seed_complete`` message is indistinguishable from another
    seeder's — the deploy-verification contract in docs/content.md needs
    the seeder name and inserted count in the message itself.
    """
    caplog.set_level(logging.INFO, logger="main")
    await _seed_startup_data(db_session)

    messages = [r.getMessage() for r in caplog.records if "seed_complete" in r.getMessage()]
    assert any("seeder=stages" in m and "inserted=10" in m for m in messages), messages
    assert any("seeder=content" in m for m in messages), messages


@pytest.mark.asyncio
@pytest.mark.usefixtures("production_journal_key", "production_email_config")
async def test_lifespan_completes_in_production_without_gumroad_config(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A production deploy with no Gumroad credentials must still come up.

    Failing the boot here takes the whole deploy down (the health probe
    never passes) over an integration that is merely inert until it is
    configured. The degraded state is announced instead.
    """
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    # A real production process: the suite's stub test seam is never armed there.
    monkeypatch.delenv(STUB_SEAM_ENV_VAR, raising=False)
    for name in _GUMROAD_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    caplog.set_level(logging.WARNING, logger="main")

    async with _isolated_factory_patch(), lifespan(app):
        pass

    assert any(_GUMROAD_UNCONFIGURED_MARKER in r.getMessage() for r in caplog.records)


@pytest.mark.asyncio
@pytest.mark.usefixtures("production_journal_key", "production_email_config")
async def test_lifespan_still_fails_fast_on_partial_gumroad_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Half-configured Gumroad credentials in production must still abort the boot."""
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    # A real production process: the suite's stub test seam is never armed there.
    monkeypatch.delenv(STUB_SEAM_ENV_VAR, raising=False)
    monkeypatch.setenv(_GUMROAD_API_TOKEN_ENV, _GUMROAD_TOKEN_SENTINEL)
    monkeypatch.delenv(_GUMROAD_WEBHOOK_SECRET_ENV, raising=False)

    with pytest.raises(RuntimeError, match=_GUMROAD_WEBHOOK_SECRET_ENV):
        async with _isolated_factory_patch(), lifespan(app):
            pass


@pytest.mark.asyncio
async def test_lifespan_configures_app_logging(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Boot must leave the root logger with a real handler.

    Uvicorn only configures its own ``uvicorn.*`` loggers; without this,
    every app INFO record (seed results, content pin, access log) is
    silently dropped in production and deploys cannot be verified.
    """
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    remove_app_log_handlers_for_tests()
    try:
        async with _isolated_factory_patch(), lifespan(app):
            pass
        handlers = [
            h for h in logging.getLogger().handlers if getattr(h, "_adepthood_app_handler", False)
        ]
        assert handlers, "lifespan must install the app log handler"
    finally:
        remove_app_log_handlers_for_tests()


@pytest.mark.asyncio
async def test_the_recovery_loop_resumes_abandoned_corpus_sorts() -> None:
    """A sort a deploy interrupted is finished by the recovery loop, not left running.

    One pass of the loop must offer the stale runs to
    :func:`services.corpus_sort_run.resume_corpus_sort_runs`, on the same
    factory and vault resolver the other recovery steps use; the pass is cut
    short at its sleep so the test sees exactly one iteration.
    """
    seen: list[tuple[object, object]] = []

    async def _recorded(factory: object, resolve: object) -> None:
        seen.append((factory, resolve))

    async def _stop_after_one_pass(_seconds: float) -> None:
        raise asyncio.CancelledError

    with (
        patch("main.resume_vault_activations", new=AsyncMock()),
        patch("main.reconcile_vault_teardowns", new=AsyncMock()),
        patch("main.resume_voice_draft_retractions", new=AsyncMock()),
        patch("main.resume_detached_withdrawal_notes", new=AsyncMock()),
        patch("main.resume_journal_vault_landings", new=AsyncMock()),
        patch("main.resume_vault_pipeline_runs", new=AsyncMock()),
        patch("main.resume_corpus_sort_runs", new=_recorded),
        patch("main.resume_bulk_import_runs", new=AsyncMock()),
        patch("main.finish_quiet_upload_runs", new=AsyncMock()),
        patch("main.resend_owed_journal_entries", new=AsyncMock()),
        patch("main.ingest_vault_access_logs", new=AsyncMock()),
        patch("main.advance_operator_grants", new=AsyncMock()),
        patch("main.asyncio.sleep", new=_stop_after_one_pass),
        pytest.raises(asyncio.CancelledError),
    ):
        await _recover_provisioning_until_shutdown()

    assert seen == [(main_module.async_session_factory, main_module.resolve_creek_vault_client)]


@pytest.mark.asyncio
async def test_shutdown_stops_background_corpus_sorts(monkeypatch: pytest.MonkeyPatch) -> None:
    """A rollover cancels sort drivers so their rows stay running and resumable."""
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    closed = AsyncMock()

    with patch("main.close_corpus_sort_tasks", new=closed):
        async with _isolated_factory_patch(), lifespan(app):
            closed.assert_not_awaited()

    closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_shutdown_records_vault_contacts_once_nothing_more_can_dial(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deploy between a vault call and the next tick still owes its log a copy (#4151)."""
    monkeypatch.setenv("SKIP_STARTUP_SEED", "1")
    order: list[str] = []

    async def _closed() -> None:
        order.append("journal writes closed")

    async def _recorded(_factory: object) -> None:
        order.append("contacts recorded")

    with (
        patch("main.close_deferred_journal_writes", new=_closed),
        patch("main.record_contacts", new=_recorded),
    ):
        async with _isolated_factory_patch(), lifespan(app):
            pass

    assert order == ["journal writes closed", "contacts recorded"]
