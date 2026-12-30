"""Only one module records which side answered a margin note or its letter (#3100).

``marginalia.source``, ``source_provider``, ``source_model``, ``essay_source``,
``receipt_version`` and the two ``own_key`` columns mean something together: a
note a vault answered was answered by ``creek``, never by ``stub``. Each
column has its own CHECK and none ties them to one another, so what keeps a row consistent is that
:mod:`services.inference_provenance` stamps them all from one receipt, and that
receipts are built only in :mod:`services.marginalia`. These AST checks turn red
when a second writer of either appears.

``source`` is an ordinary word. Assigning an attribute of that name on some
other object is reported too, because a syntax tree cannot tell the two apart.
Name that attribute something else rather than allowing its module here.
"""

from __future__ import annotations

import ast
import re
from collections.abc import Iterator
from pathlib import Path

import pytest

from models.marginalia import Marginalia

_SRC = Path(__file__).resolve().parents[2] / "src"

#: The columns a receipt is stamped into.
_COLUMNS = frozenset(
    {
        "source",
        "source_provider",
        "source_model",
        "source_own_key",
        "essay_source",
        "essay_own_key",
        "receipt_version",
    }
)

#: The one module that stamps them.
_WRITER = "services/inference_provenance.py"

#: The one module that decides which source goes with which provider.
_RECEIPT_BUILDER = "services/marginalia.py"

#: Taking a letter away clears what it records with it. No other column may be
#: cleared on its own: that would leave the rest describing nobody.
_CLEARABLE = frozenset({"essay_source", "essay_own_key"})

#: Hand-written SQL that changes the table.
_RAW_WRITE = re.compile(r"\b(?:update|insert\s+into)\s+\"?marginalia\b", re.IGNORECASE)


def _is_marginalia(node: ast.AST) -> bool:
    """True for the model's own name, bare or through a module."""
    name = node.attr if isinstance(node, ast.Attribute) else getattr(node, "id", None)
    return name == Marginalia.__name__


def _called(call: ast.Call) -> str | None:
    """The last name of what ``call`` calls."""
    if isinstance(call.func, ast.Attribute):
        return call.func.attr
    return call.func.id if isinstance(call.func, ast.Name) else None


def _changes_marginalia(call: ast.Call) -> bool:
    """True for ``Marginalia(...)`` and for ``.values(...)`` on a statement about it."""
    if _is_marginalia(call.func):
        return True
    return (
        isinstance(call.func, ast.Attribute)
        and call.func.attr == "values"
        and any(
            isinstance(inner, ast.Call) and any(map(_is_marginalia, inner.args))
            for inner in ast.walk(call.func.value)
        )
    )


def _named_values(call: ast.Call) -> Iterator[tuple[str | None, ast.expr]]:
    """Each column ``call`` sets and its value; ``None`` where the name cannot be read."""
    for keyword in call.keywords:
        yield keyword.arg, keyword.value
    for argument in call.args:
        if not isinstance(argument, ast.Dict):
            yield None, argument
            continue
        for key, value in zip(argument.keys, argument.values, strict=True):
            is_text = isinstance(key, ast.Constant) and isinstance(key.value, str)
            yield getattr(key, "value" if is_text else "attr", None), value


def _writes_provenance(column: str | None, value: ast.expr) -> bool:
    """True when setting ``column`` to ``value`` could record a source, or hides whether it does."""
    clears = isinstance(value, ast.Constant) and value.value is None
    return column is None or (column in _COLUMNS and not (clears and column in _CLEARABLE))


def _call_writes(call: ast.Call) -> bool:
    """True when ``call`` sets a provenance column."""
    if _changes_marginalia(call):
        return any(_writes_provenance(*pair) for pair in _named_values(call))
    if _called(call) == "setattr":
        return any(
            isinstance(arg, ast.Constant) and arg.value in _COLUMNS for arg in call.args[1:2]
        )
    # Rows handed to ``execute`` beside a bare insert would never be seen here.
    return _called(call) == "insert" and any(map(_is_marginalia, call.args))


def _is_write(node: ast.AST) -> bool:
    """True when ``node`` records provenance, whichever way it is spelled."""
    if isinstance(node, ast.Attribute):
        return node.attr in _COLUMNS and isinstance(node.ctx, ast.Store)
    if isinstance(node, ast.Constant):
        return isinstance(node.value, str) and _RAW_WRITE.search(node.value) is not None
    return isinstance(node, ast.Call) and _call_writes(node)


def _modules() -> list[tuple[str, ast.Module]]:
    """Every source module by its path under ``src``."""
    return [
        (path.relative_to(_SRC).as_posix(), ast.parse(path.read_text(), filename=str(path)))
        for path in sorted(_SRC.rglob("*.py"))
    ]


def test_only_one_module_stamps_provenance() -> None:
    """A second writer must call ``stamp_note`` or ``stamp_letter`` instead."""
    offenders = [
        f"{module}:{getattr(node, 'lineno', 0)}"
        for module, tree in _modules()
        if module != _WRITER
        for node in ast.walk(tree)
        if _is_write(node)
    ]
    assert offenders == [], f"Provenance is written outside {_WRITER}: {offenders}"


def test_only_one_module_builds_receipts() -> None:
    """What the writer stamps is paired where receipts are built, so that is one place too."""
    builders = {
        module
        for module, tree in _modules()
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and _called(node) == "InferenceReceipt"
    }
    assert builders == {_RECEIPT_BUILDER}


def test_the_guard_sees_the_writer_it_allows() -> None:
    """Non-vacuity: every column still exists and is found where it is stamped today."""
    assert set(Marginalia.model_fields) >= _COLUMNS
    writer = ast.parse((_SRC / _WRITER).read_text())
    stamped = {
        node.attr
        for node in ast.walk(writer)
        if isinstance(node, ast.Attribute) and _is_write(node)
    }
    assert stamped == _COLUMNS


@pytest.mark.parametrize(
    "planted",
    [
        "row.source = 'creek_vault'",
        "row.source_provider, row.kind = 'stub', 'theme'",
        "row.source = None",
        "row.receipt_version += 1",
        "Marginalia(note='n', source='creek_vault', source_provider='stub')",
        "models.Marginalia(source_model='m')",
        "Marginalia(**fields)",
        "update(Marginalia).where(owned).values(essay_source='demo')",
        "update(Marginalia).values({'source_provider': 'stub'})",
        "update(Marginalia).values({Marginalia.source: 'demo'})",
        "update(Marginalia).values(fields)",
        "insert(Marginalia)",
        "setattr(row, 'source', 'demo')",
        "text('UPDATE marginalia SET source = :s')",
    ],
)
def test_a_planted_second_writer_is_caught(planted: str) -> None:
    """Each way of writing the columns turns the guard red."""
    assert any(map(_is_write, ast.walk(ast.parse(planted))))


@pytest.mark.parametrize(
    "harmless",
    [
        "update(Marginalia).values(essay=None, essay_source=None)",
        "Marginalia(note='n', kind='theme')",
        "MarginaliaResponse(essay_source=note.essay_source)",
        "update(PromotedQuote).values(source='highlight')",
        "seen = row.source",
        "setattr(goal, 'title', 'demo')",
    ],
)
def test_reading_clearing_and_other_tables_are_left_alone(harmless: str) -> None:
    """The guard reports writers, not readers, removals or unrelated rows."""
    assert not any(map(_is_write, ast.walk(ast.parse(harmless))))
