"""Score the notes and letters a real model writes for the synthetic corpus (#3074).

This paid, networked lane is opt-in and is never scheduled. It makes two to
three provider calls for each case in ``tests/reflection_eval/corpus.py``. Run
it explicitly, naming a new folder for the results (pytest empties it first):

    LIVE_RESONANCE_CHECK=1 BOTMASON_PROVIDER=anthropic LLM_API_KEY=sk-ant-... \
        python -m pytest tests/live/test_reflection_quality.py -m live -q --no-cov -rA \
        --basetemp=/a/new/folder

It writes the content-free scores, a blinded packet for human reviewers, and the
key that names the model in a folder of its own. It measures and gates nothing:
which rules block a release is still to be decided, so a rule that fires is
counted, never failed.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from tests.live.reflection_lane import measure, write_measurement
from tests.live.resonance_lane import (
    KEY_ENV,
    OPT_IN_ENV,
    PROVIDER_ENV,
    provider_is_unreachable,
    resolve_live_resonance_api_key,
)
from tests.reflection_eval.corpus import CASES
from tests.reflection_eval.harness import ObservedBotmasonLLM, scores_for

pytestmark = pytest.mark.live


@pytest.mark.asyncio
async def test_a_real_model_is_scored_on_every_case(tmp_path: Path) -> None:
    """Every case is answered by the configured provider and scored; the files are kept."""
    api_key = resolve_live_resonance_api_key(os.environ)
    if api_key is None:
        pytest.skip(f"live resonance lane is opt-in; set {OPT_IN_ENV}=1 and {KEY_ENV}")
    label = os.environ[PROVIDER_ENV]
    measured = await measure(label, lambda _case: ObservedBotmasonLLM(api_key))
    files = write_measurement(measured.report, tmp_path)
    done = len(measured.report.runs)
    sys.stdout.write(
        f"reflection quality: {done} of {len(CASES)} cases\n"
        f"  scores:                 {files.scores}\n"
        f"  packet (for reviewers): {files.packet}\n"
        f"  key (not for them):     {files.key}\n"
    )
    if measured.failure is not None:
        if provider_is_unreachable(measured.failure):
            pytest.skip(f"real provider was unreachable after {done} of {len(CASES)} cases")
        raise measured.failure
    assert len(scores_for(measured.report, label)) == len(CASES)
