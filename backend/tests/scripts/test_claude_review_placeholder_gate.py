"""claude-code-review.yml publishes a review only when it says something (#3551).

A run once returned ``test`` for both the review and the rationale of an LGTM.
The step posted it, and an LGTM comment is what clears a merge. These run the
workflow's real ``Post review`` block under bash with a stub ``gh``, so what is
checked is whether a comment is posted, not how the check is spelled. The rule
itself is pinned in ``scripts/ralph/test_review_substance.py``.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from tests.workflow_text import step_run_command

_REPO_ROOT = Path(__file__).resolve().parents[3]
_WORKFLOW = _REPO_ROOT / ".github" / "workflows" / "claude-code-review.yml"
_SUBSTANCE = _REPO_ROOT / "scripts" / "ralph" / "review_substance.jq"
_STEP = "Post review"
_PR = 3549

# Ceiling for one run of the step, which makes only stubbed calls.
_STEP_TIMEOUT_SECONDS = 30

_REAL_REVIEW = "## Summary\nRenames one helper; no behavior changes."
_REAL_RATIONALE = "Nothing blocks the merge."

# The stub ``gh``: serves the shared rule from the default branch only, and
# records the body of any comment posted. RULE_FAILS makes that read fail as an
# unreachable GitHub would.
_GH_STUB = r"""#!/usr/bin/env bash
case "$*" in
  "api repos/Geoffe-Ga/adepthood/contents/scripts/ralph/review_substance.jq?ref=main "*)
    if [ -n "${RULE_FAILS:-}" ]; then echo "gh: HTTP 502" >&2; exit 1; fi
    cat "$SUBSTANCE" ;;
  "pr comment "*) cat "${@: -1}" > posted.md ;;
  *) echo "unexpected gh call: $*" >&2; exit 97 ;;
esac
"""


def _post_review(
    tmp_path: Path, *, review: str, rationale: str, rule_fails: bool = False
) -> tuple[subprocess.CompletedProcess[str], str | None]:
    """Run the ``Post review`` block on one structured output.

    Args:
        tmp_path: Scratch directory for the stub and the step's files.
        review: The ``review_markdown`` the model returned.
        rationale: The ``verdict_rationale`` the model returned.
        rule_fails: Make reading the shared rule fail.

    Returns:
        The finished step, and the comment it posted (``None`` when it posted none).
    """
    bash = shutil.which("bash")
    if bash is None:
        pytest.fail("bash is required to exercise the review step")
    stubs = tmp_path / "bin"
    stubs.mkdir()
    gh = stubs / "gh"
    gh.write_text(_GH_STUB)
    gh.chmod(0o755)
    structured = {
        "verdict": "LGTM",
        "verdict_rationale": rationale,
        "reviewed_pr_number": _PR,
        "review_markdown": review,
    }
    result = subprocess.run(
        [bash, "-e", "-c", step_run_command(_WORKFLOW.read_text(encoding="utf-8"), _STEP)],
        cwd=tmp_path,
        env={
            "PATH": f"{stubs}{os.pathsep}{os.environ.get('PATH', '')}",
            "SUBSTANCE": str(_SUBSTANCE),
            "RULE_FAILS": "1" if rule_fails else "",
            "PR_NUMBER": str(_PR),
            "REPO": "Geoffe-Ga/adepthood",
            "DEFAULT_BRANCH": "main",
            "STRUCTURED": json.dumps(structured),
        },
        check=False,
        capture_output=True,
        text=True,
        timeout=_STEP_TIMEOUT_SECONDS,
    )
    posted = tmp_path / "posted.md"
    return result, posted.read_text(encoding="utf-8") if posted.exists() else None


@pytest.mark.parametrize(
    ("review", "rationale", "named"),
    [
        ("test", "test", "review_markdown"),
        ("", _REAL_RATIONALE, "review_markdown"),
        ("## Summary\n\n## Problems\n", _REAL_RATIONALE, "review_markdown"),
        (_REAL_REVIEW, "TODO", "verdict_rationale"),
    ],
)
def test_a_placeholder_fails_the_check_and_posts_nothing(
    tmp_path: Path, review: str, rationale: str, named: str
) -> None:
    """Either field being filler reddens the check, names the field, and posts no verdict."""
    result, posted = _post_review(tmp_path, review=review, rationale=rationale)

    assert result.returncode != 0
    assert f"::error::Claude review returned no usable {named}" in result.stdout
    assert posted is None


def test_a_short_real_review_is_posted_with_its_verdict(tmp_path: Path) -> None:
    """One real sentence in each field is a review, and is published unchanged."""
    result, posted = _post_review(tmp_path, review=_REAL_REVIEW, rationale=_REAL_RATIONALE)

    assert result.returncode == 0, result.stderr
    assert posted == f"{_REAL_REVIEW}\n\n\n## Verdict: LGTM\n\n{_REAL_RATIONALE}\n"


def test_an_unreadable_rule_fails_closed_and_shows_why(tmp_path: Path) -> None:
    """A review that could not be checked is not posted, and is not called a placeholder."""
    result, posted = _post_review(
        tmp_path, review=_REAL_REVIEW, rationale=_REAL_RATIONALE, rule_fails=True
    )

    assert result.returncode != 0
    assert "HTTP 502" in result.stderr
    assert "no usable" not in result.stdout
    assert posted is None
