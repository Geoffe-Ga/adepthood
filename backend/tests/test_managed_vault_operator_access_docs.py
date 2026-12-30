"""The public documents say plainly who can read a managed vault (#3890).

The owner decided on 2026-11-30 that a managed vault keeps working plaintext:
the people who run it can technically read it. The privacy policy and
``docs/your-data.md`` each say so in an "Operator access to a managed vault"
section, name each safeguard only once its claim-ledger entry is published
(the withheld sentences themselves are kept off every public surface by
``tests/scripts/test_managed_vault_safeguard_claims.py``), and give the limit
beside them. Neither document may say anything that reads as confidential,
sealed or operator-blind storage.
"""

from __future__ import annotations

from pathlib import Path
from typing import Final

import pytest

_REPO_ROOT: Final = Path(__file__).resolve().parents[2]
_PRIVACY_POLICY: Final = _REPO_ROOT / "docs" / "legal" / "privacy-policy.md"
_YOUR_DATA: Final = _REPO_ROOT / "docs" / "your-data.md"

_SECTION: Final = "## operator access to a managed vault"
_CORE: Final = "the people who run managed storage can technically read what is stored in it."
_WHO: Final = "fly, and anyone with enough access at adepthood or at creek"
_ONLY_ONCE_SHIPPED: Final = (
    "each safeguard against that access is named here only once it has shipped"
    " and been independently checked"
)
_NONE_YET: Final = "none has been yet."
_LIMIT: Final = "if you need storage that nobody else runs, you can run your own vault"

#: Phrases that would tell a reader a managed vault is sealed from the people
#: who run it, negated or not (#3890, #3057).
_BANNED: Final = (
    "confidential",
    "enclave",
    "end-to-end",
    "end to end",
    "zero-knowledge",
    "zero knowledge",
    "can't read",
    "can\N{RIGHT SINGLE QUOTATION MARK}t read",
    "cannot read",
    "operator-blind",
    "operator blind",
)
#: ``docs/your-data.md``'s section for people working on the code, which is not
#: about a vault ("the end-to-end test").
_MAINTAINERS: Final = "## for maintainers"


def _prose(text: str) -> str:
    return " ".join(text.lower().split())


def _section(document: Path, heading: str) -> str:
    text = document.read_text(encoding="utf-8").lower()
    start = text.index(heading)
    following = text.find("\n## ", start + len(heading))
    return _prose(text[start : len(text) if following == -1 else following])


@pytest.mark.parametrize("document", [_PRIVACY_POLICY, _YOUR_DATA], ids=lambda path: path.name)
def test_each_document_says_who_can_read_a_managed_vault(document: Path) -> None:
    section = _section(document, _SECTION)
    assert _CORE in section
    assert _WHO in section
    assert "it is not hidden from them" in section


@pytest.mark.parametrize("document", [_PRIVACY_POLICY, _YOUR_DATA], ids=lambda path: path.name)
def test_safeguards_are_named_only_once_shipped_and_the_limit_always(document: Path) -> None:
    section = _section(document, _SECTION)
    assert _ONLY_ONCE_SHIPPED in section
    assert _NONE_YET in section
    assert _LIMIT in section
    assert section.index(_CORE) < section.index(_ONLY_ONCE_SHIPPED) < section.index(_LIMIT)


def test_the_limit_does_not_claim_a_vault_you_run_is_unreadable() -> None:
    """Adepthood's server holds the address and key of a vault a person runs."""
    for document in (_PRIVACY_POLICY, _YOUR_DATA):
        section = _section(document, _SECTION)
        assert "nobody else can read" not in section
        assert "only you can read" not in section


def test_the_privacy_policy_says_nothing_sealed() -> None:
    text = _prose(_PRIVACY_POLICY.read_text(encoding="utf-8"))
    assert [phrase for phrase in _BANNED if phrase in text] == []


def test_your_data_says_nothing_sealed_outside_the_maintainers_notes() -> None:
    text = _YOUR_DATA.read_text(encoding="utf-8").lower()
    public = _prose(text[: text.index(_MAINTAINERS)])
    assert [phrase for phrase in _BANNED if phrase in public] == []


def test_the_vault_paragraph_points_to_the_operator_access_section() -> None:
    export = _prose(_YOUR_DATA.read_text(encoding="utf-8"))
    assert "provider-managed and operator-readable" in export
    assert "[operator access to a managed vault](#operator-access-to-a-managed-vault)" in export


def test_deletion_says_what_is_not_yet_settled_about_a_vault_s_backups() -> None:
    """Snapshot retention after deletion is Creek-Vault#2215, still open: no number is promised."""
    deletion = _section(_YOUR_DATA, "## deleting your account")
    assert "how long fly keeps copies of a managed vault's storage after it is deleted" in deletion
    assert "is not settled yet" in deletion
    assert "within n days" not in deletion
