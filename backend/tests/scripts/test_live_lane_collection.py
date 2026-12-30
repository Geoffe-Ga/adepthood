"""The opt-in resonance lane never reads as "skipped" to the live model check.

``.github/workflows/live-model-check.yml`` runs ``pytest tests/live -m live``
and treats any ``skipped`` in its log as "the provider was unreachable, no
verdict". The resonance yield (#2816) and reflection quality (#3074) lanes also
live under ``tests/live`` with the ``live`` marker, but are armed only by
``LIVE_RESONANCE_CHECK``. If one skipped while unarmed, every scheduled model
check would report a false "no verdict" even when the catalogue reconciled
cleanly. ``tests/live/conftest.py`` deselects them at collection instead; these
tests drive that exact command.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

import pytest

from tests.live.resonance_lane import KEY_ENV, OPT_IN_ENV, PROVIDER_ENV

_BACKEND_DIR = Path(__file__).resolve().parents[2]
#: Each paid lane module and how many tests it holds.
_LANES = pytest.mark.parametrize(
    ("module", "tests"),
    [("test_resonance_yield.py", "3"), ("test_reflection_quality.py", "1")],
)
_KEY = "sk-live-test-key"


def _run_lane(module: str, overrides: Mapping[str, str], *extra: str) -> str:
    """Run the lane module with the workflow's flags; return the output."""
    env = {
        key: value
        for key, value in os.environ.items()
        if key not in {OPT_IN_ENV, PROVIDER_ENV, KEY_ENV}
    }
    env.update(overrides)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            f"tests/live/{module}",
            "-m",
            "live",
            "-q",
            "--no-cov",
            # The repo's addopts carry another -q, and -qq hides the summary
            # line this test reads; clear them so "deselected"/"skipped" print.
            "-o",
            "addopts=",
            *extra,
        ],
        capture_output=True,
        text=True,
        check=False,
        env=env,
        cwd=_BACKEND_DIR,
    )
    return result.stdout + result.stderr


@_LANES
def test_unarmed_resonance_lane_is_deselected_not_skipped(module: str, tests: str) -> None:
    """Unarmed, the lane is deselected and nothing in the run says "skipped"."""
    output = _run_lane(module, {})

    assert f"{tests} deselected" in output
    assert "skipped" not in output


@_LANES
def test_armed_resonance_lane_is_collected(module: str, tests: str) -> None:
    """Armed, all of the lane's scenarios are collected for a real run."""
    output = _run_lane(
        module, {OPT_IN_ENV: "1", PROVIDER_ENV: "openai", KEY_ENV: _KEY}, "--collect-only"
    )

    assert re.search(rf"\b{tests} tests? collected\b", output)
    assert "deselected" not in output
