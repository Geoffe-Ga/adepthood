"""The gate: every connection held across an outbound call is one the census names.

Enforced in both directions. Set equality against the written census makes this
red the moment a route reaches a new outbound call with its connection held, and
red again when a site is fixed and its row is left standing. A separate
assertion refuses every unresolved verdict and pins the two remaining, reasoned
atomicity exceptions. An exception cannot omit its pool cost: the evidence gate
rejects an ``ALLOWED`` row that names only what the hold buys.

Every assertion here guards its own observation before it makes it. A walk
pointed at the wrong directory reads nothing, finds nothing, and agrees with an
empty census -- so the floors come first, derived from what the tree actually
measures rather than set low enough to never complain.
"""

from __future__ import annotations

import ast
from collections.abc import Iterable
from functools import cache
from pathlib import Path

from main import app
from tests.architecture.pool_hold import (
    DIAL_METHODS,
    TRANSPORT_LIBRARIES,
    PoolHoldAnalysis,
    analyse_tree,
    backend_source_root,
)
from tests.architecture.pool_hold_census import (
    CLEAR,
    DEAD_MODULES,
    HELD,
    Verdict,
    evidence_problems,
    expected_findings,
)

# Measured against this tree: 242 modules, 1535 functions, 130 routes. The
# floors sit just under each, so a path change that dropped a directory fails
# here rather than reading as a clean tree, while ordinary pruning does not.
# Setting them far below the real count -- the mistake this replaces used a
# floor of 50 against 242 -- means a walk can lose most of the source and still
# pass.
_FEWEST_MODULES_WORTH_TRUSTING = 230
_FEWEST_FUNCTIONS_WORTH_TRUSTING = 1450
_FEWEST_ROUTES_WORTH_TRUSTING = 120

# Every module that imports a library capable of opening a socket. Named for
# what it measures rather than for what it is about: importing is checkable and
# reaching the network is not, and the two are not the same set. ``routers.auth``
# is here because it imports ``jwt`` to encode and decode tokens locally, and it
# never fetches anything; the three OIDC modules below are here because they
# reach a provider through the same library. Overstating the name is how the set
# came to be asserted complete while three modules that genuinely dial were
# missing from it.
#
# Frozen so a new import arrives as a question -- is this a transport the
# analysis must model? -- rather than as silence.
_MODULES_IMPORTING_A_TRANSPORT = frozenset(
    {
        "domain.entitlements",
        "integrations.gumroad",
        "services.botmason",
        # The async provisioning client dials Creek only through httpx; its
        # request helpers release the injected database session first.
        "services.creek_provisioning_client",
        "services.creek_vault_client",
        # Split out of the client (#3513). The budgets import httpx for its
        # ``Timeout`` type; the failure classifier and the pipeline answers read
        # an ``httpx.Response`` they are handed. None of the three sends.
        "services.creek_vault_departures",
        "services.creek_vault_failures",
        "services.creek_vault_pipeline_answers",
        # Optional recommendation operation delegates to the same authorized sender.
        "services.creek_vault_readings",
        # The agent-activity read (#3535) and the transport exception sets it
        # shares with the client import httpx for its response type and its
        # exception classes. The read dials only through the client's own
        # authorized transport, which it is handed; its one route commits the
        # request's transaction before the vault is called.
        "services.creek_vault_activity_wire",
        "services.creek_vault_call_errors",
        # The owner-export read (#3579) imports httpx for its response type, as
        # the activity read does, and dials only through the client's own
        # authorized transport, which it is handed; its one route commits the
        # request's transaction before the vault is called.
        "services.creek_vault_export_wire",
        # The pipeline-status read (#3775) imports httpx for its response type,
        # as the export read does, and dials only through the client's own
        # authorized transport, which it is handed; its one route commits the
        # request's transaction before the vault is called.
        "services.creek_vault_pipeline_status_wire",
        # The two praxis reads (#3908) import httpx for the response type, as
        # the status read does, and dial only through the client's own
        # authorized transport, which they are handed; both routes dial before
        # they read the caller's rows, on a session the resolver committed.
        "services.creek_vault_praxis_wire",
        # The access-log read (#3886) imports httpx for the response type and
        # dials only through the client's authorized transport, handed to it;
        # the ingest commits its read of the stored head before it dials.
        "services.creek_vault_access_log_wire",
        # The bundle upload (#3884) imports httpx for the response type and
        # dials only through the client's authorized transport, handed to it;
        # its route holds the account barrier and commits after the vault answers.
        "services.creek_vault_upload_bundle_wire",
        # The staged-upload job poll (#4006) imports httpx for the response type
        # and dials only through the client's authorized transport, handed to it;
        # the recovery step commits its read of the pending rows, and of the
        # account's stored connection, before it dials.
        "services.creek_vault_upload_staged_wire",
        # The completion check (#4159) imports httpx for the response type and
        # dials only through the client's authorized transport, handed to it;
        # both routes that detect commit before the check is asked for.
        "services.creek_vault_completions_wire",
        # The voice pass (#3816) imports httpx for the response type and dials
        # only through the client's own pipeline sender, handed to it; the
        # vault pipeline step commits its read of the run before it dials.
        "services.creek_vault_voice_profiles_wire",
        # Operator grants (#3887) import ``jwt`` to sign the Creek operator-grant
        # token locally, as ``services.oauth_tokens`` does: no request leaves.
        # The owner's email goes through the injected sender, after the
        # grant's events are committed.
        "services.vault_operator_grants",
        # Reads a refused writer key off a reflection or letter response
        # (contract 0.28). It imports httpx for the response type alone and
        # never sends anything: the client hands it an answer already received.
        "services.creek_vault_key_rejected",
        # Reads contract 0.52's ``stale_revision`` refusal of a journal write
        # (#3917). Like the module above, it imports httpx for the response type
        # alone and never sends anything.
        "services.creek_vault_journal_revision",
        "services.creek_vault_pinned_transport",
        # Reads contract 0.57's ``document_exists`` refusal of an upload (#3869),
        # importing httpx for the response type alone; it never sends anything.
        "services.creek_vault_upload_if_exists",
        "services.creek_vault_url_resolution",
        "services.email",
        # These three reach a provider through PyJWKClient rather than through an
        # obvious HTTP client, so they read as local signature checks. They were
        # missing while this set was asserted to name every module that reaches
        # the network -- an assertion that was simply false.
        "services.oauth_apple",
        "services.oauth_google",
        "services.oidc",
        # Verifies Workshop sessions (ADR 0016) with keys fetched through the
        # bounded client in ``services.oidc``. It holds no database session, and
        # its callers verify before their first query.
        "services.clerk_sessions",
        # Verifies the account service's notes (ADR 0017) through the same key
        # fetch. Its one caller, dependencies.habit_goblin, verifies the note
        # before the dependency that opens the session.
        "services.workshop_assertions",
        # Trades a Workshop sign-in's one-time code over httpx (#4058). Of its two
        # callers, routers.workshop_link commits the request's transaction first
        # and routers.workshop_sign_in has not made a query yet.
        "services.clerk_sign_in",
        # Encodes and decodes tokens with the same library; never fetches.
        "routers.auth",
        # Signs and reads the OAuth consent ticket with PyJWT, locally, under a
        # derived HMAC key; never fetches (#3532).
        "services.oauth_authorization",
        # Fetches an agent's client metadata document over httpx, through the
        # pinning transport. Its one caller, services.oauth_clients, commits the
        # request's transaction before calling it (#3532).
        "services.oauth_metadata_fetch",
        # Signs agent access tokens with PyJWT, locally, under the configured
        # ES256 key; never fetches (#3533).
        "services.oauth_tokens",
        # The Habit Goblin transport owns no database session. Its proxy router
        # imports httpx only to translate upstream failures, and every handler
        # derives identity from auth before calling the injected service client.
        "services.habit_goblin_client",
        "routers.habit_goblin",
    }
)

# Methods declared on a watched protocol that do not dial: each reads cached
# handshake state and none takes a coroutine. Listed so that a verb added to
# one of those protocols later belongs to exactly one of two sets, and adding it
# to neither is a red test asking which.
_PROTOCOL_METHODS_THAT_DO_NOT_DIAL = frozenset(
    {"is_available", "offers_completion_checks", "supports"}
)

_WATCHED_PROTOCOLS = frozenset(DIAL_METHODS.values())

# Every class in the tree that implements a watched protocol. Frozen because the
# analysis treats a dial verb as a dial on *any* receiver -- it cannot name the
# injected client from the call site -- and that is only sound while each verb
# belongs to one family. A new class defining ``complete`` or ``handshake`` fails
# here, asking whether it is a member or a collision.
_CLASSES_IMPLEMENTING = {
    "domain.reading_recommendations.ReadingRecommendationClient": frozenset(
        {
            "domain.reading_recommendations.ReadingRecommendationClient",
            "services.creek_vault_client.HttpCreekVaultClient",
        }
    ),
    "domain.creek_vault.CreekVaultClient": frozenset(
        {
            "domain.creek_vault.CreekVaultClient",
            "domain.creek_vault.CreekVaultPipelineClient",
            "services.creek_vault_client.HttpCreekVaultClient",
            "services.creek_vault_client.LocalFallbackCreekVaultClient",
        }
    ),
    "domain.creek_vault.CreekVaultPipelineClient": frozenset(
        {
            "domain.creek_vault.CreekVaultPipelineClient",
            "services.creek_vault_client.HttpCreekVaultClient",
            "services.creek_vault_client.LocalFallbackCreekVaultClient",
        }
    ),
    "domain.creek_vault.CreekVaultExportClient": frozenset(
        {
            "domain.creek_vault.CreekVaultExportClient",
            "domain.creek_vault.CreekVaultPipelineClient",
            "services.creek_vault_client.HttpCreekVaultClient",
            "services.creek_vault_client.LocalFallbackCreekVaultClient",
        }
    ),
    "domain.vault_praxis.CreekVaultPraxisClient": frozenset(
        {
            "domain.vault_praxis.CreekVaultPraxisClient",
            "domain.creek_vault.CreekVaultPipelineClient",
            "services.creek_vault_client.HttpCreekVaultClient",
            "services.creek_vault_client.LocalFallbackCreekVaultClient",
        }
    ),
    "domain.vault_access_log.CreekVaultAccessLogClient": frozenset(
        {
            "domain.vault_access_log.CreekVaultAccessLogClient",
            "domain.creek_vault.CreekVaultPipelineClient",
            "services.creek_vault_client.HttpCreekVaultClient",
            "services.creek_vault_client.LocalFallbackCreekVaultClient",
        }
    ),
    "domain.vault_upload_bundle.CreekVaultUploadBundleClient": frozenset(
        {
            "domain.vault_upload_bundle.CreekVaultUploadBundleClient",
            "services.creek_vault_client.HttpCreekVaultClient",
        }
    ),
    "domain.vault_completions.ChecksCompletions": frozenset(
        {
            "domain.vault_completions.ChecksCompletions",
            "services.creek_vault_client.HttpCreekVaultClient",
        }
    ),
    "services.email.EmailSender": frozenset(
        {
            "services.email.CaptureEmailSender",
            "services.email.ConsoleEmailSender",
            "services.email.EmailSender",
            "services.email.RecordingEmailSender",
            "services.email.ResendEmailSender",
            "services.email.SmtpEmailSender",
        }
    ),
    "domain.resonance.ResonanceLLM": frozenset(
        {
            "domain.resonance.CarefulReading",
            "domain.resonance.ResonanceLLM",
            "services.creek_vault_completions.VaultDetectionLLM",
            "services.creek_vault_reflect.VaultResonanceLLM",
            "services.marginalia.BotmasonResonanceLLM",
        }
    ),
}

# How the census divides today. Written down so that reclassifying a row --
# calling a defect deliberate, or calling the analyser wrong -- is a number that
# changes in the diff rather than a word that changes inside a paragraph.
_ROWS_BY_VERDICT = {Verdict.KNOWN: 0, Verdict.ALLOWED: 1, Verdict.MISMODELLED: 0}
_ALLOWED_HOLDS_AFTER_ENFORCEMENT = 1

# Mapping writes that reach the storage without calling ``__setitem__`` in
# CPython, and so slip a dependency override past the runtime observer's hook.
# ``pop`` and ``clear`` are absent deliberately: they remove providers rather
# than install unwrapped ones.
_MAPPING_WRITES_THAT_SKIP_SETITEM = frozenset({"update", "setdefault"})

# The backend test tree, and how much of it the sweep above must read. Measured
# at 362 modules; the floor sits under that for the same reason every other floor
# in this file does.
_TEST_ROOT = Path(__file__).resolve().parents[1]
_FEWEST_TEST_MODULES_WORTH_TRUSTING = 340


@cache
def _analysis() -> PoolHoldAnalysis:
    """Return an analysis of the application's own source tree.

    Cached because the tree does not change while the file runs and every test
    below asks it something: reparsing 242 modules a dozen times would make this
    file the slowest thing in the suite for no answer it does not already have.
    """
    return analyse_tree(backend_source_root())


def _routes_the_application_serves() -> set[str]:
    """Return every route in the application's own schema, as ``VERB /path``."""
    return {
        f"{method.upper()} {path}"
        for path, operations in app.openapi()["paths"].items()
        for method in operations
    }


def _methods_declared_on(analysis: PoolHoldAnalysis, protocols: Iterable[str]) -> set[str]:
    """Return the method names declared on the named classes."""
    owners = set(protocols)
    return {
        qualified.rpartition(".")[2]
        for qualified in analysis.tree.functions
        if qualified.rpartition(".")[0] in owners
    }


def _modules_importing_a_transport(analysis: PoolHoldAnalysis) -> set[str]:
    """Return every module that imports a library able to open a socket."""
    found = set()
    for module, tree in analysis.tree.modules.items():
        for node in ast.walk(tree):
            if _imports_a_transport(node):
                found.add(module)
                break
    return found


def _imports_a_transport(node: ast.AST) -> bool:
    """Report whether one import statement brings in a transport library."""
    if isinstance(node, ast.Import):
        return any(alias.name.partition(".")[0] in TRANSPORT_LIBRARIES for alias in node.names)
    if isinstance(node, ast.ImportFrom) and node.module:
        return node.module.partition(".")[0] in TRANSPORT_LIBRARIES
    return False


def test_the_analyser_reads_the_whole_tree_before_it_says_anything() -> None:
    """A walk that read nothing agrees with any census, so measure it first.

    This is the assertion that makes every other one in the file mean something.
    An empty answer from a walk pointed at a directory that no longer exists is
    indistinguishable from a clean codebase, and the difference is exactly these
    three numbers.
    """
    analysis = _analysis()

    assert analysis.tree.modules_read >= _FEWEST_MODULES_WORTH_TRUSTING, (
        f"read only {analysis.tree.modules_read} modules under {backend_source_root()}"
    )
    assert analysis.tree.functions_read >= _FEWEST_FUNCTIONS_WORTH_TRUSTING, (
        f"indexed only {analysis.tree.functions_read} functions"
    )
    assert len(analysis.route_handlers()) >= _FEWEST_ROUTES_WORTH_TRUSTING, (
        f"found only {len(analysis.route_handlers())} routes"
    )


def test_every_route_the_application_serves_is_one_this_analysis_examined() -> None:
    """The population must be the application's, not a parallel one of the analyser's own.

    A census over 'the routes a decorator sweep happened to find' can be complete
    and still be about the wrong set. Comparing against the schema the
    application publishes is what turns the sweep's answer into a claim about the
    running service -- and it is what catches a router prefix read wrongly, which
    would otherwise show up only as census rows nobody could locate.
    """
    served = _routes_the_application_serves()
    examined = {entry.route for entry in _analysis().route_handlers()}

    assert served, "the application published no routes; this comparison proves nothing"
    assert examined == served


def test_the_census_accounts_for_every_connection_held_across_an_outbound_call() -> None:
    """Every route reaching a dial with its connection held is a row somebody wrote down.

    Red in two directions, and the second is the one that keeps this a census
    rather than a suppression file. A new site that no row names fails here. So
    does a row that names a site the analyser no longer finds -- which is what
    happens when somebody fixes a hold and leaves its paragraph behind, and it is
    the only mechanism that makes the list shrink.
    """
    found = _analysis().findings()

    assert found, "the analysis found no outbound call anywhere; it is measuring nothing"
    assert found == expected_findings()


def test_the_routes_the_census_calls_clear_hold_nothing_across_a_dial() -> None:
    """A census listing only failures cannot say whether an unlisted site was examined.

    So the clear rows are asserted rather than described. Four of them were fixed
    by changes that live in a shared helper rather than in the handler, which
    means a reader of the handler cannot tell they are safe -- and a reader of a
    prose list cannot tell whether the prose is still true.
    """
    analysis = _analysis()

    still_holding = {
        entry.route: [(site.holder, site.dial) for site in analysis.dials_held_open(entry.handler)]
        for entry in CLEAR
        if analysis.dials_held_open(entry.handler)
    }

    assert {(entry.route, entry.handler) for entry in CLEAR} <= {
        (entry.route, entry.handler) for entry in analysis.route_handlers()
    }, "a clear row names a route its handler does not serve, or a handler that has gone"
    assert not still_holding


def test_the_module_the_census_calls_dead_is_reached_by_no_route() -> None:
    """Dead code is carried as dead, not as an exemption.

    An exemption implies a site that runs. This one has no production caller and
    takes no session, so it could not hold a connection if it had one -- and
    saying so here is what stops it being quietly re-added to the live population
    if something ever imports it.
    """
    analysis = _analysis()

    reached = {
        module
        for module in DEAD_MODULES
        for entry in analysis.route_handlers()
        if any(
            site.holder.startswith(f"{module}.") for site in analysis.dials_held_open(entry.handler)
        )
    }

    assert DEAD_MODULES, "the census names no dead module; this check read nothing"
    assert analysis.route_handlers(), "no routes were examined, so nothing could have reached it"
    assert set(DEAD_MODULES) <= set(analysis.tree.modules), (
        "the census names a dead module that is no longer in the tree; strike the row"
    )
    assert not reached


def test_every_census_row_backs_its_verdict_with_the_evidence_it_claims() -> None:
    """An exemption is bought with a passing assertion, never with prose.

    The rule that matters is the last one the checker applies: a row calling the
    analyser wrong must name a runtime test at the same dial that carries no
    expected-failure marker. Anyone can write a paragraph explaining why a site
    is fine. Only a green test at the seam says so.
    """
    assert HELD, "there is nothing to check; the census is empty"
    assert evidence_problems() == []


def test_the_census_divides_as_it_says_it_does() -> None:
    """Reclassifying a row is a number in the diff, not a word inside a paragraph.

    The soft spot in any census is that silencing a site costs one line. It
    cannot be made impossible, but it can be made visible: moving a row from
    defect to deliberate changes a count here, in a place a reviewer reads,
    rather than only a word in prose they skim.
    """
    tally = {verdict: sum(row.verdict is verdict for row in HELD) for verdict in Verdict}

    assert tally == _ROWS_BY_VERDICT
    assert sum(tally.values()) == len(HELD)


def test_no_unresolved_connection_hold_remains_after_enforcement() -> None:
    """Enforcement permits only the one fully reasoned atomicity exception.

    Set equality stops a new unexamined hold; this assertion is the other half:
    a row already known to the census cannot remain indefinitely as a report.
    ``evidence_problems`` separately requires every allowed row to name its cost.
    """
    assert HELD, "there is no held-call population to enforce"
    unresolved = [row.key for row in HELD if row.verdict is not Verdict.ALLOWED]

    assert not unresolved, f"unresolved connection holds remain: {unresolved}"
    assert len(HELD) == _ALLOWED_HOLDS_AFTER_ENFORCEMENT


def test_no_module_takes_up_a_transport_without_a_decision_about_it() -> None:
    """A new transport must arrive as a decision, because inference cannot find it.

    The dial model is a finite table. A module that imports a socket library the
    table does not cover can reach the network invisibly, and no amount of call
    graph fixes that. Freezing the set turns the invisible case into a red test
    naming the module and asking what it does with it.

    What this proves is narrow and worth stating: that no module has quietly
    picked up a library able to dial. It does not prove the members dial, nor
    that a member which dials is modelled -- ``services.oidc`` reaches its
    provider through a callable this analysis cannot follow, and is in the set
    all the same.
    """
    touching = _modules_importing_a_transport(_analysis())

    assert touching, "no module imports a transport library; this check read nothing"
    assert touching == _MODULES_IMPORTING_A_TRANSPORT


def test_no_verb_is_added_to_a_watched_protocol_without_a_decision_about_it() -> None:
    """A new protocol method is a dial or it is not, and it may not be neither.

    This is the largest structural gap the design admits: a method is not a dial
    until somebody adds it to the table, so a vault client that grew a
    ``charge()`` would simply not be seen. Requiring every method on a watched
    protocol to be in one of two named sets does not close the gap for a *new*
    protocol -- nothing static can -- but it does close it for the protocols
    already known to dial, which is where this repository actually grows verbs.
    """
    analysis = _analysis()

    declared = _methods_declared_on(analysis, _WATCHED_PROTOCOLS)
    undecided = declared - set(DIAL_METHODS) - _PROTOCOL_METHODS_THAT_DO_NOT_DIAL

    assert declared, "found no methods on the watched protocols; this check read nothing"
    assert not undecided, (
        f"{sorted(undecided)} added to a protocol the analysis watches: say whether each dials"
    )


def test_no_dial_verb_is_defined_outside_the_family_that_declares_it() -> None:
    """A dial name is matched on any receiver, so the name has to belong to one family.

    ``handshake`` is treated as an outbound call wherever it is called, because
    the receiver is usually an injected client the analysis cannot name from the
    call site. That is only sound while every ``handshake`` in the tree is a vault
    client's. A second, unrelated ``handshake`` would turn the table into a source
    of false positives -- and false positives are what get a static gate deleted,
    so the tree is asked rather than assumed.
    """
    analysis = _analysis()

    strangers = {
        verb: sorted(
            owner
            for owner in analysis.tree.methods_by_name.get(verb, set())
            if owner.rpartition(".")[0] not in _CLASSES_IMPLEMENTING[protocol]
        )
        for verb, protocol in DIAL_METHODS.items()
    }

    assert all(analysis.tree.methods_by_name.get(verb) for verb in DIAL_METHODS), (
        "a dial verb is declared nowhere in the tree; the table names something that left"
    )
    assert {verb: owners for verb, owners in strangers.items() if owners} == {}


def test_every_class_the_dial_table_expects_is_still_in_the_tree() -> None:
    """The frozen implementation lists have to name real classes, or they guard nothing.

    A list of classes that no longer exist admits every stranger by accident,
    because a subset check against a set of ghosts is satisfied by anything that
    is also a ghost.
    """
    analysis = _analysis()

    missing = {
        implementation
        for family in _CLASSES_IMPLEMENTING.values()
        for implementation in family
        if implementation not in analysis.tree.classes
    }

    assert _CLASSES_IMPLEMENTING, "the implementation table is empty"
    assert not missing


def test_no_test_installs_a_dependency_override_by_a_route_the_observer_cannot_see() -> None:
    """The runtime observer wraps overrides on their way in, and only one way in is hooked.

    Its instrumenting mapping intercepts item assignment. ``dict.update`` and
    ``dict.setdefault`` reach the underlying storage without going through it in
    CPython, so a provider installed by either arrives unwrapped -- and an
    unwrapped vault client or email sender records nothing at all, which reads
    exactly like a site that released its connection.

    No test does this today. Saying so here is what keeps it true, and this is
    the natural place: the observer cannot notice its own blind spot from inside,
    and a reading of the source can.
    """
    offenders = sorted(
        f"{path.relative_to(_TEST_ROOT)}:{line}"
        for path in sorted(_TEST_ROOT.rglob("*.py"))
        for line in _lines_bypassing_the_override_hook(path)
    )
    read = sum(1 for _ in _TEST_ROOT.rglob("*.py"))

    assert read >= _FEWEST_TEST_MODULES_WORTH_TRUSTING, f"read only {read} test modules"
    assert not offenders, (
        f"{offenders} install a dependency override without passing the observer's hook; "
        "assign the item instead"
    )


def _lines_bypassing_the_override_hook(path: Path) -> list[int]:
    """Return the lines in one module that mutate ``dependency_overrides`` unhooked."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return [
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and _skips_setitem(node.func)
    ]


def _skips_setitem(callee: ast.expr) -> bool:
    """Report whether a callee writes to ``dependency_overrides`` without item assignment."""
    if not isinstance(callee, ast.Attribute):
        return False
    if callee.attr not in _MAPPING_WRITES_THAT_SKIP_SETITEM:
        return False
    return isinstance(callee.value, ast.Attribute) and callee.value.attr == "dependency_overrides"
