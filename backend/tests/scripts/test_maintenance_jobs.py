"""The three maintenance programs run as one-off jobs on the platform (#3998).

An operator used to run the key-rotation sweep, restore suppression and the
retention dry run from their own machine, with the production database URL (and,
for the sweep, the journal key) in their shell. Each now runs as a one-off job:
a temporary service built from the backend image, with the backend's variables,
whose start command is the program. Nothing but the job's own deploy log is
read, so the contract pinned here is what that log needs:

* the image ships every program, and each starts from the shipped layout alone,
  so no program imports a script the image leaves out;
* a run that cannot reach the database exits non-zero and names the failure by
  class only -- never the connection string, its host, or the key;
* every entry point installs content-free output before it runs, so an
  exception nobody anticipated prints its class, never its message.

What each program prints on a seeded run is pinned in
``tests/security/test_maintenance_job_sentinels.py``.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest
from cryptography.fernet import Fernet

import observability
from scripts import journal_encryption_sweep, restore_suppression, retention_sweep
from services.restore_suppression import TombstoneSet
from tests.helpers.telemetry_canaries import SHORT_CANARY, assert_no_canary

_BACKEND = Path(__file__).resolve().parents[2]
_DOCKERFILE = _BACKEND / "Dockerfile"

#: Every file the one-off jobs need under ``/app/scripts`` in the image.
_PROGRAMS = ("retention_sweep", "journal_encryption_sweep", "restore_suppression")
_REQUIRED_SCRIPT_FILES = frozenset({"__init__.py", *(f"{name}.py" for name in _PROGRAMS)})

#: ``COPY <sources...> scripts/`` -- the sources may span continuation lines.
_COPY_TO_SCRIPTS = re.compile(r"^COPY\s+((?:[^\n]*\\\n)*[^\n]*?)\s+scripts/\s*$", re.MULTILINE)

#: Long enough for a cold interpreter to import the models and fail one connect.
_SUBPROCESS_TIMEOUT_SECONDS = 120

#: Connection-string parts that must never reach a job's log.
_CANARY_USER = f"user{SHORT_CANARY.lower()}"
_CANARY_PASSWORD = f"pw{SHORT_CANARY}"  # pragma: allowlist secret
_CANARY_DATABASE = f"db{SHORT_CANARY.lower()}"
_LOOPBACK = "127.0.0.1"


def _shipped_script_files() -> set[str]:
    """The file names the Dockerfile copies into ``/app/scripts``."""
    text = _DOCKERFILE.read_text(encoding="utf-8")
    sources = " ".join(match.replace("\\\n", " ") for match in _COPY_TO_SCRIPTS.findall(text))
    return {Path(source).name for source in sources.split()}


def test_the_image_ships_every_maintenance_program() -> None:
    """A program the image leaves out cannot be a job's start command."""
    missing = sorted(_REQUIRED_SCRIPT_FILES - _shipped_script_files())
    assert not missing, f"backend/Dockerfile does not ship {missing} into scripts/"


def test_the_image_ships_no_other_script() -> None:
    """The rest of ``backend/scripts`` is operator and CI tooling, kept out of the image."""
    assert _shipped_script_files() == _REQUIRED_SCRIPT_FILES


@pytest.fixture
def image_layout(tmp_path: Path) -> Path:
    """``/app`` as the image lays it out: ``src`` and the shipped scripts only."""
    root = tmp_path / "app"
    root.mkdir()
    (root / "src").symlink_to(_BACKEND / "src", target_is_directory=True)
    scripts = root / "scripts"
    scripts.mkdir()
    for name in _shipped_script_files():
        shutil.copy2(_BACKEND / "scripts" / name, scripts / name)
    return root


def _job_environment(app_root: Path, database_url: str, **extra: str) -> dict[str, str]:
    """The variables a job holds: the image's ``PYTHONPATH`` and what it references."""
    return {
        "PATH": os.environ.get("PATH", ""),
        "PYTHONPATH": str(app_root / "src"),
        "DATABASE_URL": database_url,
        **extra,
    }


def _run_job(
    app_root: Path, argv: list[str], env: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    """Run ``python -m <argv>`` as a job does: from ``/app``, with no terminal."""
    return subprocess.run(
        [sys.executable, "-m", *argv],
        cwd=app_root,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=_SUBPROCESS_TIMEOUT_SECONDS,
        check=False,
    )


@pytest.mark.parametrize("program", _PROGRAMS)
def test_each_program_starts_from_the_shipped_layout(image_layout: Path, program: str) -> None:
    """``python -m scripts.<name>`` resolves every import inside the image."""
    result = _run_job(
        image_layout,
        [f"scripts.{program}", "--help"],
        _job_environment(image_layout, "sqlite+aiosqlite:///:memory:"),
    )
    assert result.returncode == 0, result.stderr


@pytest.fixture
def closed_port() -> int:
    """A loopback port nothing listens on, so a connect is refused at once."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind((_LOOPBACK, 0))
        return int(probe.getsockname()[1])


def _unreachable_url(port: int) -> str:
    return f"postgresql://{_CANARY_USER}:{_CANARY_PASSWORD}@{_LOOPBACK}:{port}/{_CANARY_DATABASE}"


def _empty_tombstones(directory: Path) -> Path:
    path = directory / "tombstones.json"
    empty = TombstoneSet(accounts=(), entries=(), intimate=(), obligations=())
    path.write_text(json.dumps(empty.to_json()), encoding="utf-8")
    return path


def _job_argv(command: str, tmp: Path) -> list[str]:
    """One program's database-reaching command line, as a job's start command gives it."""
    commands = {
        "audit": ["scripts.journal_encryption_sweep", "audit"],
        "reencrypt": ["scripts.journal_encryption_sweep", "reencrypt"],
        "export": ["scripts.restore_suppression", "export", "--out", str(tmp / "fresh.json")],
        "reapply": [
            "scripts.restore_suppression",
            "reapply",
            "--in",
            str(_empty_tombstones(tmp)),
            "--restore-id",
            "restore-of-backup-20270101",
        ],
        "retention": ["scripts.retention_sweep", "--dry-run"],
    }
    return commands[command]


@pytest.mark.parametrize(
    ("command", "expected_exit"),
    [
        ("audit", journal_encryption_sweep.EXIT_DATABASE),
        ("reencrypt", journal_encryption_sweep.EXIT_DATABASE),
        ("export", restore_suppression.EXIT_REFUSED),
        ("reapply", restore_suppression.EXIT_REFUSED),
        ("retention", retention_sweep.EXIT_STORE_FAILED),
    ],
)
def test_an_unreachable_database_fails_by_class_name_only(
    image_layout: Path, closed_port: int, tmp_path: Path, command: str, expected_exit: int
) -> None:
    """A failed connect is a non-zero exit with no connection string, host or key in the log."""
    argv = _job_argv(command, tmp_path)
    key = Fernet.generate_key().decode()
    env = _job_environment(image_layout, _unreachable_url(closed_port), JOURNAL_ENCRYPTION_KEYS=key)

    result = _run_job(image_layout, argv, env)

    log = result.stdout + result.stderr
    assert result.returncode == expected_exit, log
    for leaked in (_CANARY_PASSWORD, _CANARY_USER, _CANARY_DATABASE, _LOOPBACK, key, "Traceback"):
        assert leaked not in log, f"{leaked!r} reached the job's log"
    assert "ConnectionRefusedError" in log


def _raise_canary() -> None:
    raise RuntimeError(SHORT_CANARY)


def test_the_content_free_cli_hook_withholds_an_uncaught_message(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """After ``configure_cli_logging`` an uncaught exception prints its class, never its text."""
    monkeypatch.setattr(sys, "excepthook", sys.__excepthook__)
    try:
        observability.configure_cli_logging()
        try:
            _raise_canary()
        except RuntimeError as exc:
            sys.excepthook(type(exc), exc, exc.__traceback__)
    finally:
        observability.remove_app_log_handlers_for_tests()

    err = capsys.readouterr().err
    assert "RuntimeError" in err
    assert_no_canary(err, SHORT_CANARY)


@pytest.mark.parametrize(
    "module",
    [journal_encryption_sweep, restore_suppression, retention_sweep],
    ids=lambda module: module.__name__.rsplit(".", 1)[-1],
)
def test_every_entry_point_installs_content_free_output_first(
    module: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``main`` makes output content-free before it runs anything."""
    order: list[str] = []

    def _configure() -> None:
        order.append("configured")

    monkeypatch.setattr(module, "configure_cli_logging", _configure)

    async def _run(*_args: object, **_kwargs: object) -> int:
        order.append("ran")
        return 0

    monkeypatch.setattr(module, "run", _run)

    assert module.main([]) == 0
    assert order == ["configured", "ran"]
