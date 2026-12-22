"""Tests for review_substance.jq, which tells a review from a placeholder (#3551).

The rule decides two things: whether claude-code-review.yml may post what the
model returned, and whether pr-ready.sh may count a posted verdict. Each case
runs the real file through jq, because the regexes are the rule.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent
_DEFINITIONS = _HERE / "review_substance.jq"
_REVIEW_WORKFLOW = _HERE.parents[1] / ".github" / "workflows" / "claude-code-review.yml"

pytestmark = pytest.mark.skipif(shutil.which("jq") is None, reason="needs jq on PATH")


def _evaluate(definition: str, text: str) -> bool:
    """Run one definition from the file on ``text`` and return its answer."""
    program = f"{_DEFINITIONS.read_text(encoding='utf-8')}\n{definition}"
    result = subprocess.run(
        ["jq", program],
        input=json.dumps(text),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(result.stdout)


def _review_template() -> str:
    """Return the review template exactly as the workflow's prompt gives it."""
    text = _REVIEW_WORKFLOW.read_text(encoding="utf-8")
    start = text.index("              ## Summary\n")
    end = text.index('            - "verdict":', start)
    return textwrap.dedent(text[start:end])


@pytest.mark.parametrize(
    "text",
    [
        "test",
        "Test.",
        "",
        "  \n\n",
        "...",
        "TODO",
        "N/A",
        "This is a test review.",
        "Review goes here",
        "Lorem ipsum dolor sit amet",
        "LGTM",
        "Verdict: LGTM",
        "<summary here>",
        "[insert review]",
        "{{ review_markdown }}",
        "<!-- a real sentence nobody can see -->",
        "## Summary\n\n## Strengths\n",
        "## Summary\nTODO\n## Problems\n- None\n",
    ],
)
def test_text_that_says_nothing_has_no_substance(text: str) -> None:
    """Filler, empty structure and echoes of the verdict are not a review."""
    assert _evaluate("has_substance", text) is False


@pytest.mark.parametrize(
    "text",
    [
        "Docs-only typo fix; nothing blocks.",
        "Tests cover both arms.",
        "No issues found.",
        "## Summary\nRenames one helper.\n\n## Problems\nNone\n",
        "**Verdict:** LGTM - the lock is now released on every path",
        "- `foo` is never closed",
        "Corrige une faute de frappe.",
        "修正了拼写错误",
    ],
)
def test_a_short_real_review_has_substance(text: str) -> None:
    """Length is not the test: one sentence of the reviewer's own is enough."""
    assert _evaluate("has_substance", text) is True


def test_the_workflow_template_left_unfilled_has_no_substance() -> None:
    """Every prompt the workflow's template offers is recognised as a prompt.

    Read from the workflow, so rewording a prompt there without updating the
    list here fails instead of letting an untouched template pass as a review.
    """
    template = _review_template()

    assert "## Documentation" in template
    assert _evaluate("has_substance", template) is False
    assert _evaluate("has_substance", f"{template}\nThe retry loop never exits.") is True


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("test\n\n## Verdict: LGTM\n\ntest", True),
        ("## Summary\n\n## Strengths\n\n## Verdict: LGTM\n", True),
        ("## Verdict: LGTM\n", False),
        ("LGTM\n\n## Verdict: LGTM\n", False),
        ("## Summary\nRenames one helper.\n\n## Verdict: LGTM\n", False),
    ],
)
def test_a_bare_verdict_is_a_sign_off_and_a_padded_one_is_a_placeholder(
    body: str, expected: bool
) -> None:
    """A person may sign off with the verdict alone; filler around it is not a review."""
    assert _evaluate("is_placeholder_review", body) is expected
