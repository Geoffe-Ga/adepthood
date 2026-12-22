"""A test that keeps killing its worker must end the run and be named (#4088).

``backend/pyproject.toml`` ends the process of a test that stalls for five
minutes. Under ``-n`` that kills an xdist worker, and with ``--dist loadfile``
xdist hands the same test to another worker. When it dies there too, the run
waits for ever, so CI saw a 90-minute job and no test name. This runs the
repo's own ``addopts`` over a miniature suite holding such a test.
"""

from __future__ import annotations

import subprocess
import sys
import tomllib
from pathlib import Path

_PYPROJECT = Path(__file__).resolve().parents[2] / "pyproject.toml"
# The run ends in about two seconds; without the option it never does.
_RUN_ENDS_WITHIN_SECONDS = 60
_HEALTHY_FILES = 6
_PYTEST_TESTS_FAILED = 1


def test_a_test_that_always_kills_its_worker_is_named_and_the_run_ends(tmp_path: Path) -> None:
    options = tomllib.loads(_PYPROJECT.read_text())["tool"]["pytest"]["ini_options"]
    (tmp_path / "pytest.ini").write_text(f"[pytest]\naddopts = {options['addopts']}\n")
    for index in range(_HEALTHY_FILES):
        (tmp_path / f"test_healthy_{index}.py").write_text("def test_ok():\n    pass\n")
    (tmp_path / "test_deadly.py").write_text(
        "import os\n\ndef test_before():\n    pass\n\ndef test_dies():\n    os._exit(1)\n"
        "\ndef test_after():\n    pass\n"
    )

    run = subprocess.run(
        [sys.executable, "-m", "pytest", "-n", "2", "--dist", "loadfile", str(tmp_path)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=_RUN_ENDS_WITHIN_SECONDS,
        check=False,
    )

    assert run.returncode == _PYTEST_TESTS_FAILED, run.stdout + run.stderr
    assert "crashed while running 'test_deadly.py::test_dies'" in run.stdout
