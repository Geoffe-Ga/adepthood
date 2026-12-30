"""Offline checks for the opt-in reflection-quality live lane (#3074).

The paid run itself is the owner's to start. What it does with a model's
answers is proven here with scripted doubles: a run cut short keeps what it
already paid for, the scores file carries no text, and the reviewers' packet is
written apart from the key that names the model.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from services.botmason import LLMProviderError
from tests.live.reflection_lane import measure, write_measurement
from tests.reflection_eval.corpus import CASES, EvalCase
from tests.reflection_eval.harness import ScriptedResonanceLLM, grounded_llm

_LABEL = "mdl-under-test"


class _DownAfter:
    """A model factory whose provider fails from case number ``working`` onwards."""

    def __init__(self, working: int) -> None:
        self._left = working

    def __call__(self, case: EvalCase) -> ScriptedResonanceLLM:
        """Return a working double while any are left, then a failing one."""
        self._left -= 1
        return grounded_llm(case) if self._left >= 0 else _DownLLM(drafts=(), letter="")


class _DownLLM(ScriptedResonanceLLM):
    """A model whose provider answers nothing."""

    async def complete(self, prompt: str) -> str:
        """Fail as the production adapter does when the provider is down."""
        del prompt
        raise LLMProviderError


@pytest.mark.asyncio
async def test_every_case_is_measured() -> None:
    """A run nothing interrupts covers the whole corpus once, in order."""
    measured = await measure(_LABEL, grounded_llm)
    assert measured.failure is None
    assert [run.case_id for run in measured.report.runs] == [case.case_id for case in CASES]


@pytest.mark.asyncio
async def test_an_interrupted_run_keeps_what_it_already_measured() -> None:
    """A provider that goes down stops the run; finished cases are not thrown away."""
    measured = await measure(_LABEL, _DownAfter(2))
    assert isinstance(measured.failure, LLMProviderError)
    assert [run.case_id for run in measured.report.runs] == [case.case_id for case in CASES[:2]]


@pytest.mark.asyncio
async def test_the_written_files_keep_text_and_label_apart(tmp_path: Path) -> None:
    """Scores hold no text, the packet no label, and the key sits in its own folder."""
    measured = await measure(_LABEL, grounded_llm)
    files = write_measurement(measured.report, tmp_path)

    scores = files.scores.read_text(encoding="utf-8")
    packet = files.packet.read_text(encoding="utf-8")
    assert json.loads(scores)["models"][_LABEL]["scored"] == len(CASES)
    assert not any(case.entry in scores or case.quote in scores for case in CASES)
    assert _LABEL not in packet
    assert len(json.loads(packet)) == len(CASES)
    assert list(json.loads(files.key.read_text(encoding="utf-8")).values()) == [_LABEL]
    assert [path.name for path in files.packet.parent.iterdir()] == [files.packet.name]


@pytest.mark.asyncio
async def test_the_reviewers_id_cannot_be_worked_out_from_the_label(tmp_path: Path) -> None:
    """The blinding seed is drawn anew each time, so the repo alone cannot undo it."""
    measured = await measure(_LABEL, grounded_llm)
    ids = {
        json.loads(write_measurement(measured.report, tmp_path / run).packet.read_text("utf-8"))[0][
            "model"
        ]
        for run in ("first", "second")
    }
    assert len(ids) == 2
