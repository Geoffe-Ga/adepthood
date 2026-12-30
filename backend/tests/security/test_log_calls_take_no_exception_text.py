"""No log call in ``backend/src`` is handed an exception's text (#3064, C12).

The root handler withholds the message of every exception *object* it meets --
as ``exc_info``, as a ``%``-argument, as the message itself
(``observability.ContentFreeFormatter``). It cannot do that for text somebody
has already taken out of one: ``str(exc)`` in an argument, ``{exc}`` in an
f-string or ``exc.args`` in ``extra`` is by then an ordinary string, and an
exception's message may quote whatever it failed on. So the text must not be
taken out in the first place, and this module reads every log call to see that
it is not.

**What counts.** Inside the arguments of any call to a logging method, and for
any name an ``except ... as`` clause binds or a parameter annotates as an
exception: converting it to text (``str``, ``repr``, ``ascii``, ``format``, an
f-string, ``"...".format``, ``"..." % exc``) or reading an attribute that holds
its text (:data:`_TEXT_ATTRIBUTES`). So does ``traceback.format_exc`` and its
kin, and a local name assigned from any of these.

**What stays allowed.** The exception itself as an argument or ``exc_info``,
which the formatter reduces to its type; ``type(exc)`` and ``type(exc).__name__``;
and a field a class declares for the purpose, such as ``exc.status_code``.

**What it cannot see.** It reads syntax. Text taken out in one function and
logged by another, or an exception held under a name nothing marks as one, is
not followed. The failure-path suites are what catch those, at the sinks.
"""

from __future__ import annotations

import ast
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Final

import pytest

SRC: Final = Path(__file__).resolve().parents[2] / "src"

_LOG_METHODS: Final = frozenset(
    {"debug", "info", "warning", "warn", "error", "exception", "critical", "fatal", "log"}
)
_TEXT_BUILTINS: Final = frozenset({"str", "repr", "ascii", "format"})
#: Attributes that hold an exception's own words, or a vendor's reply quoted in it.
_TEXT_ATTRIBUTES: Final = frozenset(
    {"args", "message", "msg", "detail", "body", "response", "doc", "statement", "params", "orig"}
)
#: ``traceback`` functions whose result ends in ``Type: message``.
_TRACEBACK_TEXT: Final = frozenset({"format_exc", "format_exception", "format_exception_only"})
_EXCEPTION_SUFFIXES: Final = ("Exception", "Error", "ExceptionGroup")

#: The one place text is taken out on purpose: the Sentry SDK's own account of an
#: unusable DSN, which describes configuration, with the DSN itself redacted. The
#: comparison is exact, so an entry whose call is gone fails as surely as a new call.
_ALLOWED: Final = frozenset({"sentry.py: redact_text(str(exc), (dsn,))"})

_Function = ast.FunctionDef | ast.AsyncFunctionDef


def _own_nodes(scope: ast.AST) -> Iterator[ast.AST]:
    """Every node of ``scope`` that is not inside a function nested in it."""
    pending = list(ast.iter_child_nodes(scope))
    while pending:
        node = pending.pop()
        yield node
        if not isinstance(node, _Function):
            pending.extend(ast.iter_child_nodes(node))


def _scopes(tree: ast.Module) -> list[ast.AST]:
    """The module and every function in it: each a place names are bound."""
    return [tree, *(node for node in ast.walk(tree) if isinstance(node, _Function))]


def _names_an_exception(annotation: ast.expr) -> bool:
    """Whether ``annotation`` mentions an exception class, alone or in a union."""
    return any(
        name.endswith(_EXCEPTION_SUFFIXES)
        for node in ast.walk(annotation)
        for name in [getattr(node, "id", ""), getattr(node, "attr", "")]
    )


def _annotated_exceptions(scope: ast.AST) -> set[str]:
    """The parameters of ``scope`` whose annotation names an exception class."""
    if not isinstance(scope, _Function):
        return set()
    parameters = [*scope.args.posonlyargs, *scope.args.args, *scope.args.kwonlyargs]
    return {
        parameter.arg
        for parameter in parameters
        if parameter.annotation is not None and _names_an_exception(parameter.annotation)
    }


def _exception_names(scope: ast.AST) -> set[str]:
    """Every name ``scope`` holds an exception under."""
    caught = {
        node.name
        for node in _own_nodes(scope)
        if isinstance(node, ast.ExceptHandler) and node.name is not None
    }
    return caught | _annotated_exceptions(scope)


def _called(call: ast.Call) -> str:
    """The last name of what ``call`` calls, or an empty string when it has none."""
    if isinstance(call.func, ast.Attribute):
        return call.func.attr
    return call.func.id if isinstance(call.func, ast.Name) else ""


def _names(nodes: Iterable[ast.AST], names: set[str]) -> bool:
    """Whether any of ``nodes`` is itself one of ``names``."""
    return any(isinstance(node, ast.Name) and node.id in names for node in nodes)


def _call_takes_text(call: ast.Call, exceptions: set[str]) -> bool:
    """Whether ``call`` turns an exception into text."""
    name = _called(call)
    arguments = [*call.args, *(keyword.value for keyword in call.keywords)]
    return name in _TRACEBACK_TEXT or (name in _TEXT_BUILTINS and _names(arguments, exceptions))


def _percent_takes_text(node: ast.BinOp, exceptions: set[str]) -> bool:
    """Whether ``node`` is ``"..." % exc``, alone or among a tuple's values."""
    values = node.right.elts if isinstance(node.right, ast.Tuple) else [node.right]
    return isinstance(node.op, ast.Mod) and _names(values, exceptions)


def _takes_text(node: ast.AST, exceptions: set[str]) -> bool:
    """Whether this one node reads an exception's text."""
    if isinstance(node, ast.Call):
        return _call_takes_text(node, exceptions)
    if isinstance(node, ast.BinOp):
        return _percent_takes_text(node, exceptions)
    if isinstance(node, ast.Attribute):
        return node.attr in _TEXT_ATTRIBUTES and _names([node.value], exceptions)
    return isinstance(node, ast.FormattedValue) and _names([node.value], exceptions)


def _carries_text(expression: ast.AST, exceptions: set[str], texts: set[str]) -> bool:
    """Whether anything in ``expression`` reads an exception's text, or a name holding it."""
    return any(
        _takes_text(node, exceptions) or _names([node], texts) for node in ast.walk(expression)
    )


def _text_names(scope: ast.AST, exceptions: set[str]) -> set[str]:
    """The names ``scope`` assigns an exception's text to."""
    return {
        target.id
        for node in _own_nodes(scope)
        if isinstance(node, ast.Assign) and _carries_text(node.value, exceptions, set())
        for target in node.targets
        if isinstance(target, ast.Name)
    }


def _logged_values(scope: ast.AST) -> Iterator[ast.AST]:
    """Every value handed to a logging method in ``scope``."""
    for node in _own_nodes(scope):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in _LOG_METHODS
        ):
            yield from node.args
            yield from (keyword.value for keyword in node.keywords)


def logged_exception_text(source: str) -> list[str]:
    """The log-call arguments in ``source`` that carry an exception's text, as written."""
    found: list[str] = []
    for scope in _scopes(ast.parse(source)):
        exceptions = _exception_names(scope)
        texts = _text_names(scope, exceptions)
        found.extend(
            ast.unparse(value)
            for value in _logged_values(scope)
            if _carries_text(value, exceptions, texts)
        )
    return found


def test_no_log_call_is_given_an_exceptions_text() -> None:
    """Every log call in the app hands over the exception, its type, or nothing of it."""
    found = {
        f"{path.relative_to(SRC)}: {argument}"
        for path in SRC.rglob("*.py")
        for argument in logged_exception_text(path.read_text(encoding="utf-8"))
    }

    assert sorted(found) == sorted(_ALLOWED)


_CAUGHT: Final = "try:\n    work()\nexcept ValueError as exc:\n    "


@pytest.mark.parametrize(
    "statement",
    [
        'logger.warning("failed: %s", str(exc))',
        'logger.warning("failed: %s", repr(exc))',
        'logger.warning(f"failed: {exc}")',
        'logger.warning(f"failed: {exc!r}")',
        'logger.warning("failed: {}".format(exc))',
        'logger.warning("failed: %s" % exc)',
        'logger.warning("%s failed: %s" % (name, exc))',
        'logger.warning("failed", extra={"reason": str(exc)})',
        'logger.warning("failed", extra={"reason": exc.args[0]})',
        'logger.error("failed: %s", traceback.format_exc())',
        'logging.getLogger("x").log(30, "failed: %s", str(exc)[:80])',
        'reason = str(exc)\n    logger.warning("failed: %s", reason)',
    ],
)
def test_the_scan_sees_exception_text_in_a_log_call(statement: str) -> None:
    """Negative control: each way of taking the text out is found."""
    assert logged_exception_text(_CAUGHT + statement)


@pytest.mark.parametrize("annotation", ["CreekVaultError", "BaseException | None", "vault.Error"])
def test_the_scan_follows_an_exception_a_function_is_given(annotation: str) -> None:
    """A helper that takes the exception as a parameter is held to the same rule."""
    source = f'def note(error: {annotation}) -> None:\n    logger.info("x: %s", str(error))\n'

    assert logged_exception_text(source) == ["str(error)"]


@pytest.mark.parametrize(
    "statement",
    [
        'logger.warning("failed: %s", exc)',
        'logger.error("failed", exc_info=exc)',
        'logger.exception("failed")',
        'logger.warning("failed: %s", type(exc).__name__)',
        'logger.warning(f"failed: {type(exc).__name__}")',
        'logger.warning("failed", extra={"status": exc.status_code})',
        'logger.warning("failed: %s", str(count))',
        "raise RuntimeError(str(exc)) from exc",
    ],
)
def test_the_scan_leaves_content_free_log_calls_alone(statement: str) -> None:
    """What the formatter neutralises, a type, a declared field: none of it is a finding."""
    assert logged_exception_text(_CAUGHT + statement) == []
