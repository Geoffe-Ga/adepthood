"""Derive, from the source, every path that hands stored account content outward.

Why this exists
===============

The first site list for the per-account egress barrier was produced by walking
FastAPI's route table for ``dependencies.creek_vault.get_creek_vault_client``.
That walk can only ever find **vault** egress. Two routes hand this account's
stored journal body to a cloud language model and resolve no vault client at
all, so they were invisible to it -- and therefore invisible to the totality
gate built on top of it, which listed them as covered while nothing checked
that they were. A census that names a site it does not cover is worse than one
that omits it, because the omission at least reads as a gap.

So the site list is derived here instead, by two complementary methods, because
the two transports need different ones:

* **The model dial** is an ordinary function call, so it is found with a call
  graph over ``backend/src``: names are resolved through each module's own
  imports, and the search runs from every route handler down to a leaf.
* **The vault dial** is a method call on an injected client, which no name-based
  graph can resolve. Those are recognised at the leaf instead, by the protocol's
  own transmitting method names (:data:`VAULT_EGRESS_METHODS`) -- and the route
  table walk in ``tests/security/test_egress_barrier_totality.py`` remains as
  the independent second opinion on which routes can resolve one at all.

What it answers
===============

Two questions, and the second is the one no previous artefact could ask:

1. :func:`egress_reaching_routes` -- which routes can transmit at all. This is
   the input to the totality gate: every one of them is barriered or excluded
   with a written reason.
2. :func:`unbarriered_egress_paths` -- whether a given entry point reaches a
   dial along a path that is *not* inside ``hold_account``. This is what makes
   the claim "this route is barriered" checkable rather than merely written
   down. Deleting the barrier from any one site makes this function report that
   site's path, which is the whole point: the previous gate measured route-table
   membership and would have stayed green.

And one more, because the nesting order is a deadlock and prose cannot enforce
it: :func:`inverted_nesting_sites` finds any site where the per-entry serializer
is taken *outside* the account barrier. Account outermost, entry innermost,
everywhere.

What it does not answer
=======================

It is a static over-approximation of reachability and an under-approximation of
nothing: a call it cannot resolve is a call it does not follow. Dynamic
dispatch through an object it cannot type is invisible, which is exactly why
the vault side is recognised by method name at the leaf rather than by
following the receiver. It also knows nothing about whether a barrier that is
lexically present actually orders anything -- that is what the concurrency
tests at the HTTP seam are for. The two are complements: this one is total and
shallow, those are deep and drive one path each.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from collections.abc import Mapping

_SRC_ROOT: Final = Path(__file__).resolve().parents[2] / "src"

#: The barrier's context manager, by the name every call site spells it with.
HOLD_ACCOUNT: Final = "hold_account"

#: The keyword that decides what the barrier does when its lock connection
#: cannot be opened, and the one value of it that keeps egress ordered.
#:
#: ``hold_account`` and ``VoiceDraftPrivacySerializer.hold`` take
#: ``on_unavailable: Literal["refuse", "proceed"]``. ``"refuse"`` fails closed:
#: the site raises rather than transmit unordered. ``"proceed"`` yields anyway,
#: which is correct for exactly one caller -- ``DELETE /users/me``, where
#: erasure must never be blocked and where nothing is transmitted (AC27) -- and
#: is *not* a barrier for anything that dials. A hold spelled that way orders
#: egress only while the lock happens to be reachable, so this module will not
#: certify it.
ON_UNAVAILABLE: Final = "on_unavailable"
REFUSES_WHEN_UNAVAILABLE: Final = "refuse"

#: Context managers that take the barrier on the caller's behalf, mapped to the
#: function that actually takes it.
#:
#: One entry, and it is not a convenience. The vault pass tick installs its
#: ordering through a :class:`~contextvars.ContextVar` so that each dial is
#: ordered separately -- a tick holding one account's barrier for a whole step
#: would make that account's own next journal write, and its own deletion, wait
#: out a step nobody in that request asked for. The
#: indirection is therefore load-bearing, and it is also exactly the shape that
#: lets a registry lie: ``_ordered_dial`` could stop taking the barrier and this
#: mapping would go on claiming it does. So the mapping is *asserted* -- see
#: ``test_egress_barrier_totality.py``'s check that each named implementation
#: really does take ``hold_account`` lexically, in the same module.
INDIRECT_BARRIER_HOLDERS: Final[dict[str, tuple[str, str]]] = {
    "_ordered_dial": ("services.creek_vault_pipeline", "_order_one_detached_dial"),
}

#: The per-entry serializer's, under both names it is reachable by. Taking one
#: of these *outside* :data:`HOLD_ACCOUNT` is the inversion that deadlocks.
ENTRY_SERIALIZER_HOLDERS: Final[frozenset[str]] = frozenset(
    {"voice_draft_privacy", "journal_vault_mutations"}
)

#: Function-shaped egress leaves, as ``(module, name)``. The single cloud
#: language-model seam in the tree: every provider SDK call is behind it.
EGRESS_FUNCTIONS: Final[frozenset[tuple[str, str]]] = frozenset(
    {("services.botmason", "generate_response")}
)

#: Method-shaped egress leaves, recognised by attribute name because their
#: receiver is an injected client no static pass can type.
#:
#: ``complete`` is the ``domain.resonance.ResonanceLLM`` protocol's only verb --
#: the seam both the cloud adapter and the vault-backed adapter implement. The
#: rest are ``domain.creek_vault.CreekVaultClient``'s *transmitting* verbs.
#: ``handshake``, ``wheel``, ``is_available`` and ``supports`` are deliberately
#: absent: they send nothing of the account's, which is the same reason
#: ``GET /stages/wheel`` is excluded from the barrier; invitations now also
#: transmit source excerpts through the protected recommendation operation.
#:
#: The two withdrawal verbs -- ``withdraw_journal_entry`` and
#: ``delete_voice_draft`` -- are present although they only ever *reduce* what
#: Creek holds. They carry an identifier derived from this account's rows, they
#: are already inside the holds their routes take, and a leaf set that admitted
#: judgement calls about which writes "count" is a leaf set somebody will argue
#: with. Every write verb, no exceptions.
VAULT_EGRESS_METHODS: Final[frozenset[str]] = frozenset(
    {
        "complete",
        "ingest",
        "upload",
        "upload_bundle",
        "withdraw_journal_entry",
        "upsert_voice_draft",
        "delete_voice_draft",
        "classify",
        "classify_corpus",
        "link_corpus",
        "reflect",
        "recommend_reading",
        "pipeline_job",
    }
)

_HTTP_VERBS: Final[frozenset[str]] = frozenset({"get", "post", "put", "patch", "delete"})


@dataclass(frozen=True, slots=True)
class Site:
    """One resolvable function in the tree, as ``services.foo`` plus ``bar``."""

    module: str
    name: str

    def __str__(self) -> str:
        """``module.name``, the spelling every assertion message uses."""
        return f"{self.module}.{self.name}"


@dataclass(frozen=True, slots=True)
class Route:
    """One HTTP operation, as the route table spells it."""

    method: str
    path: str

    def __str__(self) -> str:
        """``POST /journal/``, the spelling every assertion message uses."""
        return f"{self.method} {self.path}"


def _module_name(path: Path) -> str:
    """The dotted name ``path`` is imported under, relative to ``src``."""
    relative = path.relative_to(_SRC_ROOT).with_suffix("")
    parts = [part for part in relative.parts if part != "__init__"]
    return ".".join(parts)


def _source_modules() -> dict[str, ast.Module]:
    """Every module under ``src``, parsed once and keyed by dotted name."""
    return {
        _module_name(path): ast.parse(path.read_text(encoding="utf-8"))
        for path in sorted(_SRC_ROOT.rglob("*.py"))
    }


def _function_defs(tree: ast.Module) -> dict[str, ast.FunctionDef | ast.AsyncFunctionDef]:
    """Top-level function definitions in one module, by name.

    Methods are deliberately not indexed. Nothing needs to descend into one: the
    two method-shaped seams that matter -- the language-model adapter's
    ``complete`` and the vault client's verbs -- are leaves, recognised by name
    at the call rather than followed into a body.
    """
    return {
        node.name: node
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


def _imported_names(tree: ast.Module) -> dict[str, Site]:
    """Where each name this module imported actually comes from."""
    bindings: dict[str, Site] = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.ImportFrom) or node.module is None:
            continue
        for alias in node.names:
            bindings[alias.asname or alias.name] = Site(node.module, alias.name)
    return bindings


def _imported_modules(tree: ast.Module) -> dict[str, str]:
    """Every name this module bound to another *module*, as a dotted module name.

    Both spellings, because the one the walk was blind to is the one this tree
    actually uses: ``from services import corpus_ingest`` binds a module under
    an ``ImportFrom``, and ``corpus_ingest.ingest_journal_entry(...)`` is then an
    attribute call that no alias table keyed on function names can resolve.
    ``routers/journal.py``, ``routers/botmason.py`` and ``main.py`` all import
    this way, so a graph blind to it stops walking at the first such call and
    reports the paths beyond it as absent rather than as unfollowed.
    """
    bindings: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                bindings[alias.asname or alias.name] = alias.name
        elif isinstance(node, ast.ImportFrom) and node.module is not None:
            for alias in node.names:
                bindings[alias.asname or alias.name] = f"{node.module}.{alias.name}"
    return bindings


def _dotted(expression: ast.expr) -> str | None:
    """``a.b.c`` as a string, for a plain name chain, and ``None`` for anything else."""
    if isinstance(expression, ast.Name):
        return expression.id
    if isinstance(expression, ast.Attribute):
        prefix = _dotted(expression.value)
        return None if prefix is None else f"{prefix}.{expression.attr}"
    return None


class SourceGraph:
    """A name-resolved call graph over ``backend/src``.

    Built once per process (see :func:`source_graph`) because parsing the tree
    is the expensive part and nothing here mutates.
    """

    def __init__(self, modules: dict[str, ast.Module] | None = None) -> None:
        """Index one set of parsed modules: ``src`` by default, or a given one.

        The parameter is what lets this machinery be driven against a known
        answer. Every check built on it reports "no gaps" when it has silently
        stopped working, which is indistinguishable from a clean tree unless
        something drives it over source whose gaps are known in advance.
        """
        self._modules = _source_modules() if modules is None else modules
        self._functions = {module: _function_defs(tree) for module, tree in self._modules.items()}
        self._imports = {module: _imported_names(tree) for module, tree in self._modules.items()}
        self._module_imports = {
            module: _imported_modules(tree) for module, tree in self._modules.items()
        }

    @classmethod
    def from_sources(cls, sources: Mapping[str, str]) -> SourceGraph:
        """A graph over source text keyed by dotted module name, for the controls."""
        return cls({name: ast.parse(text) for name, text in sources.items()})

    @property
    def modules(self) -> dict[str, ast.Module]:
        """Every parsed module, keyed by the dotted name it is imported under."""
        return self._modules

    def body_of(self, site: Site) -> ast.FunctionDef | ast.AsyncFunctionDef | None:
        """The definition ``site`` names, or ``None`` when it is not a function here."""
        return self._functions.get(site.module, {}).get(site.name)

    def resolve(self, module: str, name: str) -> Site | None:
        """Where ``name``, as written inside ``module``, is defined.

        Local definitions win over imports, which is Python's own rule and the
        one that keeps a module's private helper from being mistaken for a
        same-named import somewhere else.
        """
        if name in self._functions.get(module, {}):
            return Site(module, name)
        imported = self._imports.get(module, {}).get(name)
        if imported is None:
            return None
        if self.body_of(imported) is not None:
            return imported
        return imported if (imported.module, imported.name) in EGRESS_FUNCTIONS else None

    def resolve_call(self, module: str, call: ast.Call) -> Site | None:
        """Where the function ``call`` names is defined, under either spelling.

        A bare name resolves through this module's own definitions and its alias
        imports; ``module.name(...)`` resolves through the modules this one
        imported, which is the idiom a name-only table cannot see.
        """
        if isinstance(call.func, ast.Attribute):
            qualified = self._module_qualified(module, call.func)
            if qualified is not None:
                return qualified
        return self.resolve(module, _called_name(call.func))

    def _module_qualified(self, module: str, func: ast.Attribute) -> Site | None:
        """The site ``<module>.<name>(...)`` names, when the receiver is a module."""
        receiver = _dotted(func.value)
        if receiver is None:
            return None
        head, _, rest = receiver.partition(".")
        bound = self._module_imports.get(module, {}).get(head)
        qualified = f"{bound}.{rest}" if bound is not None and rest else bound
        for candidate in (receiver, qualified):
            if candidate is not None and candidate in self._modules:
                return Site(candidate, func.attr)
        return None

    def route_handlers(self) -> dict[Route, Site]:
        """Every ``@router.<verb>`` operation in ``routers``, by route.

        Paths are assembled from the router's own ``prefix=`` so they read the
        way the route table spells them, which is how the totality gate's
        classification is keyed.
        """
        found: dict[Route, Site] = {}
        for module, tree in self._modules.items():
            if not module.startswith("routers."):
                continue
            prefix = _router_prefix(tree)
            for node in tree.body:
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                for method, path in _route_decorations(node):
                    found[Route(method, f"{prefix}{path}")] = Site(module, node.name)
        return found


def _router_prefix(tree: ast.Module) -> str:
    """The ``prefix=`` this module's router was built with, or the empty string."""
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        for keyword in node.keywords:
            if keyword.arg == "prefix" and isinstance(keyword.value, ast.Constant):
                return str(keyword.value.value)
    return ""


def _route_decorations(
    node: ast.FunctionDef | ast.AsyncFunctionDef,
) -> list[tuple[str, str]]:
    """The ``(METHOD, path)`` pairs one function is registered under."""
    found: list[tuple[str, str]] = []
    for decorator in node.decorator_list:
        if not isinstance(decorator, ast.Call):
            continue
        target = decorator.func
        if not isinstance(target, ast.Attribute) or target.attr not in _HTTP_VERBS:
            continue
        if not isinstance(target.value, ast.Name) or target.value.id != "router":
            continue
        if decorator.args and isinstance(decorator.args[0], ast.Constant):
            found.append((target.attr.upper(), str(decorator.args[0].value)))
    return found


@cache
def source_graph() -> SourceGraph:
    """The one parsed graph, shared by every check in this module."""
    return SourceGraph()


def _fails_closed(call: ast.Call) -> bool:
    """Whether this call refuses, rather than proceeds, when the lock is unavailable.

    Fail-closed is the default, so a call that names the keyword at all has to
    name it as the literal :data:`REFUSES_WHEN_UNAVAILABLE` to keep its
    certification. Anything else -- ``"proceed"``, a variable, a ``**`` spread
    that could carry either -- is unprovable from the source this module reads,
    and a gate that cannot prove a barrier orders egress must not certify that
    it does.
    """
    for keyword in call.keywords:
        if keyword.arg is None:
            # ``**spread``: the keyword may or may not be in there.
            return False
        if keyword.arg != ON_UNAVAILABLE:
            continue
        return (
            isinstance(keyword.value, ast.Constant)
            and keyword.value.value == REFUSES_WHEN_UNAVAILABLE
        )
    return True


def _holds_account(item: ast.withitem, *, detached: bool = False) -> bool:
    """Whether this ``with`` item takes the account egress barrier at all.

    Directly always; through one of the indirections in
    :data:`INDIRECT_BARRIER_HOLDERS` **only on a detached walk**, and that
    condition is the whole of :func:`unbarriered_egress_paths`'s honesty.
    ``_ordered_dial()`` returns a :func:`~contextlib.nullcontext` whenever the
    ``_DETACHED_DIAL`` context variable is unset -- which is every request path,
    since :func:`services.vault_pass_tick._advance_one` is the only thing that
    sets it. Crediting it on a request path let a handler reach the
    vault pipeline with no ``hold_account`` anywhere and be certified as
    barriered by a context manager that does nothing.

    Taking the lock is not the same question as ordering egress: a
    ``on_unavailable="proceed"`` hold still takes it when it can, and so still
    participates in the lock ordering :func:`_inversions_at` reasons about.
    :func:`_orders_egress` is the narrower question, and it is the one every
    certification asks.
    """
    expression = item.context_expr
    if not isinstance(expression, ast.Call):
        return False
    name = _called_name(expression.func)
    return name == HOLD_ACCOUNT or (detached and name in INDIRECT_BARRIER_HOLDERS)


def _orders_egress(item: ast.withitem, *, detached: bool = False) -> bool:
    """Whether this ``with`` item orders egress for the region it opens.

    :func:`_holds_account` and a fail-closed spelling, together. Separated
    because the two questions come apart exactly once, at ``DELETE /users/me``,
    and that one site is deliberately fail-open: erasure only ever reduces
    exposure, so it must proceed when the lock connection will not open. Any
    *egress* site spelled the same way would transmit unordered on that same
    failure, which is the whole thing this walk exists to report.
    """
    if not _holds_account(item, detached=detached):
        return False
    expression = item.context_expr
    return isinstance(expression, ast.Call) and _fails_closed(expression)


def takes_barrier_lexically(site: Site, *, graph: SourceGraph | None = None) -> bool:
    """Whether ``site``'s own body opens an egress-ordering ``async with hold_account(...)``.

    Direct only -- no indirection is followed -- because this is the check that
    keeps :data:`INDIRECT_BARRIER_HOLDERS` honest, and a check that accepted the
    indirection it is verifying would accept anything. A fail-open spelling is
    refused here for the same reason :func:`_orders_egress` refuses it: this is
    the second reading of ``hold_account`` in the module, and two readings that
    disagreed would leave the gate crediting through whichever one was laxer.
    """
    body = (graph if graph is not None else source_graph()).body_of(site)
    if body is None:
        return False
    return any(
        isinstance(node, ast.AsyncWith) and any(_orders_egress(item) for item in node.items)
        for node in ast.walk(body)
    )


def _holds_entry(item: ast.withitem) -> bool:
    """Whether this ``with`` item is the per-entry serializer's hold."""
    expression = item.context_expr
    if not isinstance(expression, ast.Call) or not isinstance(expression.func, ast.Attribute):
        return False
    receiver = expression.func.value
    return (
        expression.func.attr == "hold"
        and isinstance(receiver, ast.Name)
        and receiver.id in ENTRY_SERIALIZER_HOLDERS
    )


def _called_name(func: ast.expr) -> str:
    """The trailing name of a call target, so ``a.b.c()`` reads as ``c``."""
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def _is_egress_leaf(call: ast.Call) -> bool:
    """Whether this call is itself a dial, by either transport."""
    return isinstance(call.func, ast.Attribute) and call.func.attr in VAULT_EGRESS_METHODS


def _unbarriered_calls(node: ast.AST, *, detached: bool = False) -> list[ast.Call]:
    """Every call in ``node`` that is *not* inside an egress-ordering ``hold_account``.

    Descent stops at a barriered region rather than recursing into it, because
    the barrier is held for the whole dynamic extent of its body: anything that
    region reaches is covered, however deep. What counts as barriered is
    :func:`_orders_egress`, not the bare name -- a fail-open hold covers nothing
    the moment the lock connection will not open.
    """
    found: list[ast.Call] = []
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.AsyncWith) and any(
            _orders_egress(item, detached=detached) for item in child.items
        ):
            # The items themselves still run outside the hold they establish.
            for item in child.items:
                found.extend(_unbarriered_calls(item, detached=detached))
            continue
        if isinstance(child, ast.Call):
            found.append(child)
        found.extend(_unbarriered_calls(child, detached=detached))
    return found


def _all_calls(node: ast.AST) -> list[ast.Call]:
    """Every call anywhere in ``node``, barriered or not."""
    return [child for child in ast.walk(node) if isinstance(child, ast.Call)]


def _leaf_name(graph: SourceGraph, module: str, call: ast.Call) -> str | None:
    """The egress leaf this call *is*, or ``None`` when it is not one."""
    if isinstance(call.func, ast.Attribute) and call.func.attr in VAULT_EGRESS_METHODS:
        return f".{call.func.attr}()"
    resolved = graph.resolve_call(module, call)
    if resolved is not None and (resolved.module, resolved.name) in EGRESS_FUNCTIONS:
        return str(resolved)
    return None


@dataclass(frozen=True, slots=True)
class _Walk:
    """One traversal's fixed settings and its accumulating result.

    A value object rather than five parameters threaded through the recursion:
    only ``site``, ``trail`` and ``seen`` change between frames, and the rest
    being visibly immutable is what makes the ``barriered_only`` switch readable
    at the two call sites that set it.
    """

    graph: SourceGraph
    barriered_only: bool
    detached: bool
    found: list[tuple[str, ...]]


def _search(walk: _Walk, site: Site, trail: tuple[str, ...], seen: frozenset[Site]) -> None:
    """Depth-first walk from ``site`` to every egress leaf, recording each trail."""
    body = walk.graph.body_of(site)
    if body is None:
        return
    calls = (
        _unbarriered_calls(body, detached=walk.detached)
        if walk.barriered_only
        else _all_calls(body)
    )
    for call in calls:
        leaf = _leaf_name(walk.graph, site.module, call)
        if leaf is not None:
            walk.found.append((*trail, leaf))
            continue
        target = walk.graph.resolve_call(site.module, call)
        if target is None or target in seen or walk.graph.body_of(target) is None:
            continue
        _search(walk, target, (*trail, str(target)), seen | {target})


def _walked(
    entry: Site,
    *,
    barriered_only: bool,
    detached: bool = False,
    graph: SourceGraph | None = None,
) -> tuple[tuple[str, ...], ...]:
    """Every distinct trail from ``entry`` to a dial, under one traversal mode."""
    walk = _Walk(graph if graph is not None else source_graph(), barriered_only, detached, [])
    _search(walk, entry, (str(entry),), frozenset({entry}))
    return tuple(sorted(set(walk.found)))


def egress_paths(entry: Site, *, graph: SourceGraph | None = None) -> tuple[tuple[str, ...], ...]:
    """Every static path from ``entry`` to a dial, barriered or not."""
    return _walked(entry, barriered_only=False, graph=graph)


def unbarriered_egress_paths(
    entry: Site, *, detached: bool = False, graph: SourceGraph | None = None
) -> tuple[tuple[str, ...], ...]:
    """Every path from ``entry`` to a dial that no ``hold_account`` encloses.

    Empty is the property worth having, and it is the one a docstring claiming
    "this route is barriered" is asserting. Removing the barrier from any single
    site makes that site's path appear here.

    ``detached`` says whether this entry point installs the detached ordering
    (:data:`INDIRECT_BARRIER_HOLDERS`). It defaults to ``False`` because a
    request path never does, and the indirection is a
    :func:`~contextlib.nullcontext` there: a walk that credited it on a request
    path would certify a handler that takes no barrier at all.
    """
    return _walked(entry, barriered_only=True, detached=detached, graph=graph)


@cache
def _egress_reaching_handlers() -> tuple[tuple[Route, Site], ...]:
    """The walk behind :func:`egress_reaching_routes`, run once: its graph never changes."""
    handlers = source_graph().route_handlers()
    return tuple((route, handler) for route, handler in handlers.items() if egress_paths(handler))


def egress_reaching_routes() -> dict[Route, Site]:
    """Every route whose handler can reach a dial, by either transport."""
    return dict(_egress_reaching_handlers())


def inverted_nesting_sites(*, graph: SourceGraph | None = None) -> tuple[str, ...]:
    """Every place the per-entry serializer is taken outside the account barrier.

    Three shapes count, because each deadlocks and each is one edit away from the
    others: the serializer listed *before* ``hold_account`` in one ``async with``,
    an ``async with hold_account`` nested lexically inside a serializer hold, and
    a **call** made from inside a serializer hold to anything that takes the
    account barrier -- a helper, a service function, anything one frame down.
    Only the first two are visible in a single ``async with``, and the third is
    the one a refactor produces: moving the inner hold into a helper turns a
    caught inversion into an invisible one without changing what runs.
    """
    resolved = graph if graph is not None else source_graph()
    found: list[str] = []
    for module, tree in resolved.modules.items():
        for node in ast.walk(tree):
            if not isinstance(node, ast.AsyncWith):
                continue
            found.extend(_inversions_at(resolved, module, node))
    return tuple(sorted(set(found)))


def _reaches_account_barrier(graph: SourceGraph, site: Site, seen: frozenset[Site]) -> bool:
    """Whether ``site`` takes the account barrier itself or through anything it calls."""
    if takes_barrier_lexically(site, graph=graph):
        return True
    body = graph.body_of(site)
    if body is None:
        return False
    for call in _all_calls(body):
        target = graph.resolve_call(site.module, call)
        if target is None or target in seen:
            continue
        if _reaches_account_barrier(graph, target, seen | {target}):
            return True
    return False


def _barrier_taking_calls(graph: SourceGraph, module: str, node: ast.AsyncWith) -> list[Site]:
    """Every call inside ``node`` that reaches ``hold_account`` one frame down or further."""
    reached: list[Site] = []
    for call in _all_calls(node):
        target = graph.resolve_call(module, call)
        if target is None or target in reached:
            continue
        if _reaches_account_barrier(graph, target, frozenset({target})):
            reached.append(target)
    return reached


def _inversions_at(graph: SourceGraph, module: str, node: ast.AsyncWith) -> list[str]:
    """Inversions visible at one ``async with``, by any of the three shapes."""
    found: list[str] = []
    names = [_holds_account(item, detached=True) for item in node.items]
    entries = [_holds_entry(item) for item in node.items]
    if any(names) and any(entries) and entries.index(True) < names.index(True):
        found.append(
            f"{module}:{node.lineno} takes the entry serializer before the account barrier"
        )
    if any(entries) and not any(names):
        for inner in ast.walk(node):
            if inner is node or not isinstance(inner, ast.AsyncWith):
                continue
            if any(_holds_account(item, detached=True) for item in inner.items):
                found.append(
                    f"{module}:{inner.lineno} takes the account barrier inside an "
                    f"entry-serializer hold opened at line {node.lineno}"
                )
        found.extend(
            f"{module}:{node.lineno} calls {site}, which takes the account barrier, "
            f"from inside an entry-serializer hold"
            for site in _barrier_taking_calls(graph, module, node)
        )
    return found
