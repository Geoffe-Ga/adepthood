"""The access log's hash chain, re-checked exactly as Creek writes it (#3886).

Creek-Vault#2210 hashes each access-log row's canonical JSON (sorted keys, no
whitespace, ASCII escapes) and chains each row to the previous one's digest.
These tests hold :mod:`domain.vault_access_log` to the vendored 0.54 example,
whose ``prev`` values and head were computed by the producer, so a spelling
that differs by one byte from Creek's fails here rather than as a false
"history changed" warning in front of a writer.
"""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime
from itertools import pairwise
from pathlib import Path
from typing import Any, Final

from domain.vault_access_log import (
    GENESIS_HASH,
    VaultAccessHead,
    VaultAccessOutcome,
    VaultAccessRow,
    VaultOperatorReason,
    canonical_line,
    chain_extends,
    row_hash,
)

_EXAMPLE: Final = (
    Path(__file__).parent.parent
    / "fixtures"
    / "creek_access_log_v054"
    / "examples"
    / "access-log"
    / "success.json"
)


def _published() -> dict[str, Any]:
    """The producer's success cell, as published."""
    loaded: dict[str, Any] = json.loads(_EXAMPLE.read_bytes())
    return loaded


def _row(raw: dict[str, Any]) -> VaultAccessRow:
    """One published row as the domain value the wire parser builds."""
    reason = raw.get("operator_reason")
    return VaultAccessRow(
        seq=raw["seq"],
        at=datetime.strptime(raw["at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC),
        consumer=raw["consumer"],
        tool=raw["tool"],
        outcome=VaultAccessOutcome(raw["outcome"]),
        returns_content=raw["returns_content"],
        on_behalf_of=raw["on_behalf_of"],
        prev=raw["prev"],
        operator_reason=None if reason is None else VaultOperatorReason(reason),
    )


def _rows() -> list[VaultAccessRow]:
    """Every published row, in ``seq`` order."""
    return [_row(raw) for raw in _published()["rows"]]


def test_each_row_hashes_to_the_next_rows_prev_and_the_last_to_the_head() -> None:
    """The producer's own chain re-checks byte for byte, operator row included."""
    rows = _rows()
    head = _published()["head"]

    assert rows[0].prev == GENESIS_HASH
    for earlier, later in pairwise(rows):
        assert row_hash(earlier) == later.prev
    assert row_hash(rows[-1]) == head["hash"]


def test_the_canonical_line_omits_operator_reason_unless_the_row_carries_one() -> None:
    """Absent, never null, on every row not written under an operator grant."""
    app_row, *_, grant_row = _rows()

    assert "operator_reason" not in canonical_line(app_row)
    assert '"operator_reason":"owner_requested_support"' in canonical_line(grant_row)


def test_the_canonical_line_escapes_non_ascii_as_creek_does() -> None:
    """``ensure_ascii``: a consumer outside ASCII is spelled with escapes."""
    row = replace(_rows()[2], consumer="café-agent")

    assert '"consumer":"caf\\u00e9-agent"' in canonical_line(row)


def test_a_page_from_genesis_extends_an_empty_head() -> None:
    """An account with nothing stored accepts the log from its first row."""
    assert chain_extends(VaultAccessHead.genesis(), _rows())


def test_a_page_after_a_stored_head_extends_it() -> None:
    """Rows 3 and 4 continue from a stored head at row 2."""
    rows = _rows()
    head = VaultAccessHead(seq=2, hash=row_hash(rows[1]))

    assert chain_extends(head, rows[2:])


def test_an_empty_page_extends_any_head() -> None:
    """Nothing new is nothing broken."""
    assert chain_extends(VaultAccessHead(seq=9, hash="a" * 64), [])


def test_a_page_whose_first_prev_is_not_the_stored_hash_does_not_extend() -> None:
    """A rewritten history before the stored head shows as a foreign first ``prev``."""
    rows = _rows()
    head = VaultAccessHead(seq=2, hash="f" * 64)

    assert not chain_extends(head, rows[2:])


def test_a_gap_in_seq_does_not_extend() -> None:
    """A deleted row is a skipped ``seq``, even when the hashes were recomputed."""
    rows = _rows()
    head = VaultAccessHead(seq=1, hash=row_hash(rows[0]))
    rewritten = replace(rows[2], prev=row_hash(rows[0]))

    assert not chain_extends(head, [rewritten])


def test_a_tampered_row_inside_the_page_breaks_the_link_to_its_successor() -> None:
    """Changing one field of row 3 makes row 4's ``prev`` stop matching."""
    rows = _rows()
    tampered = replace(rows[2], tool="creek.reflect")

    assert not chain_extends(VaultAccessHead.genesis(), [*rows[:2], tampered, rows[3]])


def test_genesis_is_seq_zero_and_zeroes() -> None:
    """The head of an empty log, as Creek's empty cell publishes it."""
    assert VaultAccessHead.genesis() == VaultAccessHead(seq=0, hash="0" * 64)
