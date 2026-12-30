"""Measure one model over the synthetic corpus and write what a reviewer needs.

Everything the paid lane does around its provider calls lives here, so the
ordinary suite can prove it with scripted doubles
(``tests/test_reflection_quality_lane_guard.py``).
"""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path

from services.botmason import LLMProviderError
from tests.reflection_eval.corpus import CASES, EvalCase
from tests.reflection_eval.harness import (
    LLMFactory,
    ScoresReport,
    blind_packet,
    run_corpus,
    to_content_free_json,
    write_review_files,
)

#: Bytes of randomness behind the reviewers' opaque model ids.
_SEED_BYTES = 16


@dataclass(frozen=True)
class Measurement:
    """What was measured, and the provider failure that cut it short, if one did."""

    report: ScoresReport
    failure: LLMProviderError | None = None


@dataclass(frozen=True)
class MeasurementFiles:
    """Where one measurement was written."""

    scores: Path
    packet: Path
    key: Path


async def measure(
    label: str, factory: LLMFactory, cases: Sequence[EvalCase] = CASES
) -> Measurement:
    """Run ``cases`` one at a time, stopping at the first provider failure.

    Cases already answered were paid for, so they are returned with the failure
    rather than lost to it.
    """
    report = await run_corpus({}, ())
    for case in cases:
        try:
            measured = await run_corpus({label: factory}, (case,))
        except LLMProviderError as exc:
            return Measurement(report, exc)
        report = replace(report, runs=(*report.runs, *measured.runs))
    return Measurement(report)


def write_measurement(report: ScoresReport, directory: Path) -> MeasurementFiles:
    """Write the content-free scores, the blinded packet and, apart from it, its key."""
    files = MeasurementFiles(
        scores=directory / "scores" / "scores.json",
        packet=directory / "for_reviewers" / "packet.json",
        key=directory / "not_for_reviewers" / "key.json",
    )
    files.scores.parent.mkdir(parents=True)
    files.scores.write_text(to_content_free_json(report), encoding="utf-8")
    packet, key = blind_packet(report, seed=secrets.token_hex(_SEED_BYTES))
    write_review_files(packet, key, packet_path=files.packet, key_path=files.key)
    return files
