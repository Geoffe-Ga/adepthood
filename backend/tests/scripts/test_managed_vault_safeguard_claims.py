"""Managed-vault safeguard sentences are ledger claims, withheld until they ship (#3890).

The owner decided on 2026-11-30 that a managed vault keeps working plaintext,
so public copy says plainly that the people who run managed storage can
technically read it. Each safeguard against that access (epic #3885) is a
sentence in ``docs/legal/claim-ledger.json``, gated on the sub-issues that
make it true. While a sentence is ``withheld`` it may appear on no public
surface: the publish gate in ``scripts/claim_certification.py`` sweeps the
app's shipped source and the public documents for it.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Final, cast

import pytest

from scripts import claim_certification as cert

_LEDGER: Final = cert.LEDGER_PATH

#: The five safeguard sentences, in the order #3890 lists them, with the
#: sub-issues of #3885 each depends on. A group is any-of; groups are all-of.
#: "Consent first" says the pass is the *only* way in, which stays false while
#: standing access exists, so it waits on the no-standing-access gates as well.
_NO_STANDING_ACCESS: Final = [["creek-vault#2214"], ["adepthood#3888"]]
_SAFEGUARDS: Final = {
    "C25": (
        "Nobody at Adepthood or Creek has an everyday way in.",
        _NO_STANDING_ACCESS,
    ),
    "C26": (
        (
            "The only way in is a time-limited pass that you give, or that we request with a"
            " reason; you are told before it opens, and a security emergency is the only"
            " exception, which still tells you at once."
        ),
        [["adepthood#3887"], *_NO_STANDING_ACCESS],
    ),
    "C27": (
        (
            "Every read of your Corpus is listed under Settings → Who has read your Corpus,"
            " and your device checks that the list has not been changed."
        ),
        [["adepthood#3886"], ["creek-vault#2210"]],
    ),
    "C28": (
        "Our logs and error reports record what failed, never what you wrote.",
        [["creek-vault#2211"], ["adepthood#3064"]],
    ),
    "C29": (
        "When you delete your vault, its backups are deleted within N days.",
        [["creek-vault#2215"]],
    ),
}


def _ledger() -> dict[str, Any]:
    return cast("dict[str, Any]", json.loads(_LEDGER.read_text(encoding="utf-8")))


def _claims() -> dict[str, dict[str, Any]]:
    return {claim["id"]: claim for claim in _ledger()["claims"]}


# ── The ledger entries ────────────────────────────────────────────────────────


@pytest.mark.parametrize("claim_id", sorted(_SAFEGUARDS))
def test_each_safeguard_is_a_withheld_ledger_claim(claim_id: str) -> None:
    sentence, gates = _SAFEGUARDS[claim_id]
    claim = _claims()[claim_id]
    assert claim["sentence"] == sentence
    assert claim["sentence_sha256"] == cert.sentence_digest(sentence)
    assert claim["required_gates"] == gates
    assert claim["status"] == cert.WITHHELD


def test_the_ledger_ends_with_the_five_safeguards() -> None:
    assert cert.CLAIM_IDS[-5:] == tuple(_SAFEGUARDS)
    assert len(cert.CLAIM_IDS) == 29


def test_no_safeguard_is_audited_true_while_its_gates_are_open() -> None:
    """Only the visible record has shipped, and it lists reads through the software only."""
    audit = {claim_id: _claims()[claim_id]["audit_status"] for claim_id in _SAFEGUARDS}
    assert audit == {
        "C25": "not_implemented",
        "C26": "not_implemented",
        "C27": "partially_true",
        "C28": "partially_true",
        "C29": "not_implemented",
    }


@pytest.mark.parametrize(
    "item", ["B01", "B24", "adepthood#3887", "creek-vault#2214", "adepthood#1"]
)
def test_a_gate_item_is_a_b_item_or_a_repo_qualified_issue(item: str) -> None:
    assert cert.is_gate_item(item)


@pytest.mark.parametrize(
    "item",
    ["B1", "B100", "#3887", "adepthood#", "adepthood#0", "other#12", "Adepthood#3887", ""],
)
def test_anything_else_is_not_a_gate_item(item: str) -> None:
    assert not cert.is_gate_item(item)


# ── Withheld sentences stay off every public surface ─────────────────────────


def test_no_withheld_sentence_is_on_a_public_surface() -> None:
    surfaces = cert.public_surfaces()
    assert "docs/legal/privacy-policy.md" in surfaces
    assert "docs/your-data.md" in surfaces
    assert "frontend/src/features/Settings/vaultCopy.ts" in surfaces
    assert not any("__tests__" in path or ".test." in path for path in surfaces)
    assert cert.withheld_sentence_problems(_ledger(), surfaces) == ()


def _surfaces(text: str) -> dict[str, str]:
    return {"frontend/src/copy.ts": "export const OK = 'Plain words.';", "docs/x.md": text}


def test_a_withheld_sentence_on_a_surface_fails_the_gate() -> None:
    text = "Intro.\n\nOur logs and error reports record what failed,\nnever what you wrote.\n"
    assert cert.withheld_sentence_problems(_ledger(), _surfaces(text)) == (
        "C28 is withheld but docs/x.md shows it",
    )


def test_the_sweep_sees_through_string_concatenation_and_quote_style() -> None:
    source = (
        "export const X =\n  'Nobody at Adepthood or Creek has an ' +\n  \"everyday way in.\";\n"
    )
    assert cert.withheld_sentence_problems(_ledger(), {"frontend/src/a.ts": source}) == (
        "C25 is withheld but frontend/src/a.ts shows it",
    )
    curly = "Your words aren't stored by me in a way I can access."
    assert cert.withheld_sentence_problems(_ledger(), {"docs/y.md": curly}) == (
        "C03 is withheld but docs/y.md shows it",
    )


def test_a_published_sentence_may_be_shown() -> None:
    ledger = _ledger()
    for claim in ledger["claims"]:
        if claim["id"] == "C28":
            claim["status"] = cert.PUBLISHED
    text = "Our logs and error reports record what failed, never what you wrote."
    assert cert.withheld_sentence_problems(ledger, _surfaces(text)) == ()


def test_a_malformed_ledger_is_reported_rather_than_swept() -> None:
    assert cert.withheld_sentence_problems({"claims": "nope"}, _surfaces("x")) == (
        "the ledger is malformed",
    )


def test_public_surfaces_reads_only_shipped_source_and_public_documents(tmp_path: Path) -> None:
    src = tmp_path / "frontend" / "src"
    (src / "features" / "__tests__").mkdir(parents=True)
    (src / "testing").mkdir()
    (src / "features" / "copy.ts").write_text("a", encoding="utf-8")
    (src / "features" / "Screen.tsx").write_text("b", encoding="utf-8")
    (src / "features" / "Screen.test.tsx").write_text("c", encoding="utf-8")
    (src / "features" / "__tests__" / "x.ts").write_text("d", encoding="utf-8")
    (src / "testing" / "fixture.ts").write_text("e", encoding="utf-8")
    (src / "features" / "notes.md").write_text("f", encoding="utf-8")
    (tmp_path / "docs" / "legal").mkdir(parents=True)
    for document in cert.PUBLIC_DOCUMENTS:
        (tmp_path / document).write_text("g", encoding="utf-8")
    surfaces = cert.public_surfaces(tmp_path)
    assert set(surfaces) == {
        "frontend/src/features/copy.ts",
        "frontend/src/features/Screen.tsx",
        *cert.PUBLIC_DOCUMENTS,
    }
