"""The seeding documents name exactly the ways in that the app has (#2255).

Writing kept somewhere else reaches a vault through the capabilities the vault
advertises and Adepthood calls. ``DESIGN.md`` lists each source beside the
capability it needs, ``docs/your-data.md`` tells the person who owns the writing
how each one comes in, and ``NORTH-STAR.md`` says why there is a list at all.

These tests hold the three to the code. A source whose capability nothing calls
must be named as forthcoming, and the day something calls it the word has to go.
"""

from __future__ import annotations

import json
import re
from functools import cache
from pathlib import Path
from typing import Final

import pytest

from domain.creek_vault import CreekCapability
from domain.data_export import MANIFEST, Included
from models.upload_receipt import UploadReceipt
from services.creek_vault_handshake_parse import _CAPABILITY_BY_WIRE_NAME, _parse_capabilities

_REPO_ROOT: Final = Path(__file__).resolve().parents[2]
_SRC: Final = _REPO_ROOT / "backend" / "src"
_FIXTURES: Final = _REPO_ROOT / "backend" / "tests" / "fixtures"
_NORTH_STAR: Final = _REPO_ROOT / "NORTH-STAR.md"
_DESIGN: Final = _REPO_ROOT / "DESIGN.md"
_YOUR_DATA: Final = _REPO_ROOT / "docs" / "your-data.md"
_BOUNDARY_ADR: Final = _REPO_ROOT / "docs/adr/0004-creek-vault-http-application-boundary.md"
_SEED_TYPES: Final = _REPO_ROOT / "frontend/src/features/Seed/seedDocumentTypes.ts"

_DESIGN_SECTION: Final = "## How writing from elsewhere comes in"
_YOUR_DATA_SECTION: Final = "## Bringing in writing from elsewhere"

_NOW: Final = "now"
_FORTHCOMING: Final = "forthcoming"

#: The capabilities that carry a person's writing in from somewhere else.
_BRINGS_WRITING_IN: Final = frozenset(
    {
        CreekCapability.UPLOAD,
        CreekCapability.UPLOAD_BUNDLE,
        CreekCapability.DRIVE_CONNECTOR,
    }
)

#: Every other one. A capability missing from both sets fails a test below, so a
#: new way in cannot arrive without the documents being asked about it.
_DOES_NOT: Final = frozenset(
    {
        CreekCapability.HANDSHAKE,
        CreekCapability.JOURNAL,
        CreekCapability.JOURNAL_WITHDRAW,
        CreekCapability.SAVE,
        CreekCapability.CLASSIFY,
        CreekCapability.REFLECT,
        CreekCapability.WHEEL,
        CreekCapability.PIPELINE,
        CreekCapability.VOICE_DRAFTS,
        CreekCapability.LETTERS,
        CreekCapability.AGENT_ACTIVITY,
        CreekCapability.READING_RECOMMENDATIONS,
        CreekCapability.EXPORT,
        CreekCapability.PRAXIS,
        CreekCapability.ACCESS_LOG,
        CreekCapability.VOICE_PROFILES,
        CreekCapability.COMPLETION_CHECKS,
    }
)

#: The two modules that only give a capability its name. Appearing anywhere else
#: under ``src`` is being used.
_NAMING_MODULES: Final = frozenset(
    {"domain/creek_vault.py", "services/creek_vault_handshake_parse.py"}
)

_SEPARATOR_ROW: Final = re.compile(r"^[\s|:-]+$")
_CODE: Final = re.compile(r"`([^`]+)`")
_EXTENSION: Final = re.compile(r"`(\.[a-z]+)`")
_QUOTED_EXTENSION: Final = re.compile(r"'(\.[a-z]+)'")


def _section(document: Path, heading: str) -> str:
    """The text under ``heading``, up to the next heading of its level."""
    text = document.read_text(encoding="utf-8")
    assert f"\n{heading}\n" in text, f"{document.name} has no section {heading!r}"
    return re.split(r"\n## ", text.split(f"\n{heading}\n", 1)[1])[0]


def _table(section: str) -> list[list[str]]:
    """The body rows of the section's first table, as lists of cells."""
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in section.splitlines()
        if line.startswith("|") and not _SEPARATOR_ROW.match(line)
    ]
    return rows[1:]


def _documented_routes() -> list[tuple[str, frozenset[CreekCapability], str]]:
    """Each source in ``DESIGN.md``: its name, the capabilities it needs and its state."""
    return [
        (
            source,
            frozenset(_CAPABILITY_BY_WIRE_NAME[name] for name in _CODE.findall(capabilities)),
            state,
        )
        for source, _way_in, capabilities, state in _table(_section(_DESIGN, _DESIGN_SECTION))
    ]


@cache
def _used_capabilities() -> frozenset[CreekCapability]:
    """Every capability named by a module that does more than name it."""
    code = "\n".join(
        path.read_text(encoding="utf-8")
        for path in _SRC.rglob("*.py")
        if path.relative_to(_SRC).as_posix() not in _NAMING_MODULES
    )
    return frozenset(
        capability
        for capability in CreekCapability
        if re.search(rf"\bCreekCapability\.{capability.name}\b", code)
    )


def _advertised() -> frozenset[CreekCapability]:
    """What the vendored handshakes offer, read by the app's own parser."""
    documents = sorted(_FIXTURES.glob("creek_*/examples/capabilities/success.json"))
    assert documents
    found: set[CreekCapability] = set()
    for document in documents:
        raw = json.dumps(json.loads(document.read_text(encoding="utf-8")))
        for listed in re.findall(r'"capabilities": (\[[^\]]*\])', raw):
            found |= _parse_capabilities(json.loads(listed))
    return frozenset(found)


def test_every_capability_is_sorted_into_a_way_in_or_not() -> None:
    """A new capability has to be answered for here before the documents can be right."""
    assert set(CreekCapability) == _BRINGS_WRITING_IN | _DOES_NOT
    assert _BRINGS_WRITING_IN.isdisjoint(_DOES_NOT)


def test_design_lists_exactly_the_ways_in_a_vault_can_offer() -> None:
    """No way in is left out of the table, and none is invented."""
    documented = frozenset().union(*(needs for _, needs, _ in _documented_routes()))
    assert documented == _BRINGS_WRITING_IN
    assert documented <= _advertised()


def test_a_source_is_offered_only_when_the_app_uses_its_capability() -> None:
    """``now`` means something calls it; anything else is named as forthcoming."""
    for source, needs, state in _documented_routes():
        assert state == (_NOW if needs <= _used_capabilities() else _FORTHCOMING), source


def test_both_documents_list_the_same_sources() -> None:
    """The person's list and the maintainer's are one list, forthcoming ones included."""
    routes = _documented_routes()
    told = dict(_table(_section(_YOUR_DATA, _YOUR_DATA_SECTION)))
    assert list(told) == [source for source, _, _ in routes]
    for source, _, state in routes:
        assert ("forthcoming" in told[source].lower()) is (state == _FORTHCOMING), source


def test_histories_that_need_an_archive_say_so() -> None:
    """Chat and Discord histories come in only as an export the person asks for."""
    told = dict(_table(_section(_YOUR_DATA, _YOUR_DATA_SECTION)))
    for source in ("ChatGPT", "Claude", "Discord"):
        assert "export" in told[source]
        assert "`.zip`" in told[source]


def test_the_file_types_named_are_the_ones_the_app_sends() -> None:
    """The list a person reads is the picker's own, no type more and none fewer."""
    source = _SEED_TYPES.read_text(encoding="utf-8")
    groups = re.findall(
        r"SEED_(?:NOTE|ATTACHMENT)_EXTENSIONS: readonly string\[\] = \[(.*?)\]", source, re.DOTALL
    )
    sendable = {extension for group in groups for extension in _QUOTED_EXTENSION.findall(group)}
    assert sendable
    assert set(_EXTENSION.findall(_section(_YOUR_DATA, _YOUR_DATA_SECTION))) == sendable


def test_the_record_adepthood_keeps_is_named_as_the_export_names_it() -> None:
    """What Adepthood keeps of a file is a receipt with its name, and the page says so."""
    rule = MANIFEST["uploadreceipt"]
    assert isinstance(rule, Included)
    assert "filename" in UploadReceipt.model_fields
    page = _YOUR_DATA.read_text(encoding="utf-8")
    assert f"`{rule.key}`" in _section(_YOUR_DATA, _YOUR_DATA_SECTION)
    assert "never kept your filenames" not in page


@pytest.mark.parametrize("document", [_NORTH_STAR, _DESIGN, _YOUR_DATA])
def test_drive_is_never_mentioned_without_forthcoming(document: Path) -> None:
    """Google Drive is not offered yet, and no paragraph lets a reader think it is."""
    paragraphs = re.split(r"\n(?:\s*\n|(?=\|))", document.read_text(encoding="utf-8"))
    mentions = [paragraph for paragraph in paragraphs if "Google Drive" in paragraph]
    assert mentions
    assert all("forthcoming" in paragraph.lower() for paragraph in mentions)


def test_both_halves_can_be_found_from_the_boundary_record() -> None:
    """ADR 0004 points at the three documents and at Creek's half of the work."""
    record = _BOUNDARY_ADR.read_text(encoding="utf-8")
    for target in ("Creek-Vault#1523", "Creek-Vault#1528", "NORTH-STAR.md", "docs/your-data.md"):
        assert target in record
