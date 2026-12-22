"""The settings that turn a stalled test into a named failure stay together (#4088).

``faulthandler_exit_on_timeout`` ends the process of a test that stalls, which
under ``-n`` kills an xdist worker. By default xdist starts a replacement and,
with ``--dist loadfile``, runs the same test again. A test that stalls again
then leaves a run that never ends, so CI showed a 90-minute job and no test
name. ``--max-worker-restart=0`` ends the run at the first dead worker.

This reads the settings instead of crashing a worker for real: xdist can still
be sending work to a worker that dies at once, so such a run fails at random.
"""

from __future__ import annotations

import shlex
import tomllib
from pathlib import Path

_PYPROJECT = Path(__file__).resolve().parents[2] / "pyproject.toml"


def test_a_stalled_test_ends_its_worker_and_a_dead_worker_ends_the_run() -> None:
    options = tomllib.loads(_PYPROJECT.read_text())["tool"]["pytest"]["ini_options"]

    assert options["faulthandler_timeout"] > 0
    assert options["faulthandler_exit_on_timeout"] is True
    assert "--max-worker-restart=0" in shlex.split(options["addopts"])
