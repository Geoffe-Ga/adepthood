"""Each privacy promise the app makes names real claims and tests that exist (#3057).

``docs/legal/privacy-copy-inventory.json`` lists every privacy sentence the app
ships. ``frontend/src/__tests__/wiring/privacyCopyInventory.test.ts`` holds that
list to the app's source, word for word; this module holds what the list says
*about* each sentence to the claim ledger and to the test suites.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Final, NotRequired, TypedDict

import pytest

from tests.support.pytest_node_ids import NodeState, node_state


class _Promise(TypedDict):
    """One thing the app promises, the claims it leans on and what holds it."""

    says: str
    claims: list[str]
    evidence: list[str]


class _CopyRow(TypedDict):
    """One sentence the app ships, and the promises it makes or why it makes none."""

    file: str
    text: str
    promises: NotRequired[list[str]]
    no_promise: NotRequired[str]
    known_gap: NotRequired[str]


_REPO_ROOT: Final = Path(__file__).resolve().parents[3]
_INVENTORY: Final = json.loads(
    (_REPO_ROOT / "docs/legal/privacy-copy-inventory.json").read_text(encoding="utf-8")
)
_LEDGER: Final = json.loads(
    (_REPO_ROOT / "docs/legal/claim-ledger.json").read_text(encoding="utf-8")
)
_PROMISES: Final[dict[str, _Promise]] = _INVENTORY["promises"]
_COPY: Final[list[_CopyRow]] = _INVENTORY["copy"]

_SEPARATOR: Final = "::"


def _evidence_exists(evidence: str) -> bool:
    """Whether ``evidence`` names a running pytest test, or a titled test in a Jest file."""
    if evidence.startswith("backend/"):
        return node_state(evidence) is NodeState.PRESENT
    file, _, title = evidence.partition(_SEPARATOR)
    path = _REPO_ROOT / file
    return bool(title) and path.is_file() and title in path.read_text(encoding="utf-8")


@pytest.mark.parametrize("name", sorted(_PROMISES))
def test_each_promise_is_held_by_tests_that_exist(name: str) -> None:
    """A promise with no evidence, or with evidence nobody wrote, is not one to make."""
    promise = _PROMISES[name]
    assert set(promise) == set(_Promise.__annotations__)
    assert promise["says"]
    assert promise["evidence"]
    assert [node for node in promise["evidence"] if not _evidence_exists(node)] == []


def test_each_promise_leans_only_on_claims_in_the_ledger() -> None:
    """A claim id is the ledger's own, so its audit status can be looked up."""
    known = {claim["id"] for claim in _LEDGER["claims"]}
    named = {claim for promise in _PROMISES.values() for claim in promise["claims"]}
    assert named
    assert named <= known


@pytest.mark.parametrize("row", _COPY, ids=[row["text"][:40] for row in _COPY])
def test_each_sentence_names_its_promises_or_says_it_makes_none(row: _CopyRow) -> None:
    """Exactly one of the two, never blank, and only promises the list defines."""
    assert set(row) <= set(_CopyRow.__annotations__)
    assert ("promises" in row) is not ("no_promise" in row)
    assert row.get("promises") or row.get("no_promise")
    assert set(row.get("promises", [])) <= set(_PROMISES)


def test_every_promise_is_made_somewhere() -> None:
    """A promise no sentence makes is a row nobody maintains."""
    assert {name for row in _COPY for name in row.get("promises", [])} == set(_PROMISES)


@pytest.mark.parametrize(
    "evidence",
    [
        "backend/tests/test_intimate_privacy_guard.py::test_that_was_never_written",
        "frontend/src/features/Seed/__tests__/seedCopy.test.ts::a title nobody gave a test",
        "frontend/src/features/Seed/__tests__/seedCopy.test.ts",
        "frontend/src/nowhere.test.ts::anything",
    ],
)
def test_evidence_that_does_not_exist_is_caught(evidence: str) -> None:
    """The check above can fail."""
    assert not _evidence_exists(evidence)
