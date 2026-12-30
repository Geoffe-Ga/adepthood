"""A maintenance job's deploy log carries counts and status words only (#3998).

The key-rotation sweep, restore suppression and the retention sweep each run as
a one-off job on the platform, whose deploy log is readable by every project
member. Each is driven here against seeded rows that carry the synthetic
canaries of :mod:`tests.helpers.telemetry_canaries` -- in the content columns,
in an account's email, and as the journal keys themselves -- and everything the
run wrote is scanned: stdout, stderr and every log record, message and extras.

Nothing below may appear in that blob: row content, key material, an account's
email. A connection string never reaches these runs at all (the test session is
handed in); what a failed connect prints is pinned, in a real subprocess, in
``tests/scripts/test_maintenance_jobs.py``.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from domain.retention import LOGIN_ATTEMPT_RETENTION_DAYS
from models.login_attempt import LoginAttempt
from scripts import journal_encryption_sweep as sweep
from scripts import restore_suppression, retention_sweep
from services import journal_encryption as je
from tests.helpers.telemetry_canaries import SENTINEL_IDS, SENTINELS, SHORT_CANARY, assert_no_canary
from tests.support.encrypted_rows import ROW_FACTORIES, insert_row

_PASSWORD = "securepassword123"  # pragma: allowlist secret
_CANARY_EMAIL = f"{SHORT_CANARY.lower()}@example.com"
_EXTRA_DAYS = 2
#: A documentation-range address (RFC 5737), never a real client.
_DOC_IP = "203.0.113.77"


JobOutput = Callable[[], str]


@pytest.fixture
def job_output(capsys: pytest.CaptureFixture[str], caplog: pytest.LogCaptureFixture) -> JobOutput:
    """Read and clear everything a run wrote: both streams, and each record in full.

    Records are captured at INFO, the level a job logs at.
    """
    caplog.set_level(logging.INFO)

    def _read() -> str:
        captured = capsys.readouterr()
        records = "".join(f"{r.getMessage()} {r.__dict__!r}\n" for r in caplog.records)
        caplog.clear()
        return captured.out + captured.err + records

    return _read


def _constant(text: str) -> Callable[[str], str]:
    """A column-to-text writer that puts ``text`` in every encrypted column."""
    return lambda _column: text


def _assert_clean(blob: str, *secrets: str) -> None:
    for canary in SENTINELS:
        assert_no_canary(blob, canary)
    for secret in secrets:
        assert secret not in blob, "a job's log carried a secret"


@pytest.fixture
def _isolated_keys(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """No inherited key or production signal may decide an outcome here."""
    for name in (je.KEYS_ENV_VAR, *je.PRODUCTION_SIGNAL_ENV_VARS):
        monkeypatch.delenv(name, raising=False)
    je.reset_cache()
    yield
    je.reset_cache()


def _keys(monkeypatch: pytest.MonkeyPatch, *keys: str) -> None:
    monkeypatch.setenv(je.KEYS_ENV_VAR, ",".join(keys))
    je.reset_cache()


@pytest.mark.asyncio
@pytest.mark.usefixtures("_isolated_keys")
async def test_the_key_rotation_job_logs_no_content_and_no_key(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    job_output: JobOutput,
) -> None:
    """Audit, dry run, apply and re-audit over canary rows print counts and names only."""

    @asynccontextmanager
    async def _factory() -> AsyncIterator[AsyncSession]:
        yield db_session

    monkeypatch.setattr(sweep, "async_session_factory", _factory)
    old_key, new_key = Fernet.generate_key().decode(), Fernet.generate_key().decode()
    _keys(monkeypatch, old_key)
    for canary in SENTINELS:
        for table in ROW_FACTORIES:
            await insert_row(db_session, table, _constant(canary))
    await db_session.commit()
    _keys(monkeypatch, new_key, old_key)
    fingerprint = je.primary_key_fingerprint()

    assert await sweep.run(["audit"]) == sweep.EXIT_ROWS_REMAIN
    assert await sweep.run(["reencrypt"]) == sweep.EXIT_ROWS_REMAIN
    assert await sweep.run(["reencrypt", "--apply", "--primary-fingerprint", fingerprint]) == 0
    assert await sweep.run(["audit"]) == sweep.EXIT_CLEAN

    _assert_clean(job_output(), old_key, new_key)


@pytest.mark.asyncio
async def test_the_restore_suppression_jobs_log_no_account(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    job_output: JobOutput,
) -> None:
    """Export and reapply over an erased account print counts, never its email."""
    monkeypatch.setattr(restore_suppression, "async_session_factory", concurrent_session_factory)
    resp = await concurrent_async_client.post(
        "/auth/signup", json={"email": _CANARY_EMAIL, "password": _PASSWORD}
    )
    headers = {"Authorization": f"Bearer {resp.json()['token']}"}
    resp = await concurrent_async_client.request(
        "DELETE", "/users/me", json={"confirm_email": _CANARY_EMAIL}, headers=headers
    )
    assert resp.status_code == HTTPStatus.OK
    job_output()
    tombstones = tmp_path / "tombstones.json"

    assert await restore_suppression.run(["export", "--out", str(tombstones)]) == 0
    reapply = ["reapply", "--in", str(tombstones), "--restore-id", "restore-of-backup-20270101"]
    assert await restore_suppression.run(reapply) == 0
    assert await restore_suppression.run(reapply) == restore_suppression.EXIT_REFUSED

    blob = job_output()
    _assert_clean(blob, _CANARY_EMAIL)
    assert "accounts_absent=1" in blob


@pytest.mark.asyncio
@pytest.mark.parametrize("canary", SENTINELS, ids=SENTINEL_IDS)
async def test_the_retention_dry_run_logs_no_content(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    job_output: JobOutput,
    canary: str,
) -> None:
    """The dry run, then the apply, over a canary-carrying expired row print names and counts."""

    @asynccontextmanager
    async def _factory() -> AsyncIterator[AsyncSession]:
        yield db_session

    monkeypatch.setattr(retention_sweep, "async_session_factory", _factory)
    expired = datetime.now(UTC) - timedelta(days=LOGIN_ATTEMPT_RETENTION_DAYS + _EXTRA_DAYS)
    db_session.add(
        LoginAttempt(email=f"{canary}@example.com", ip_address=_DOC_IP, created_at=expired)
    )
    await db_session.commit()

    assert await retention_sweep.run(["--dry-run"]) == retention_sweep.EXIT_CLEAN
    assert await retention_sweep.run([]) == retention_sweep.EXIT_CLEAN

    assert_no_canary(job_output(), canary)
