"""The draft incident runbook names only controls that exist (#3075).

A runbook is read in the worst hour, by someone who will do exactly what it
says. A variable it names that the code never reads, or an endpoint that 404s,
is worse than no runbook: it costs the minutes it was written to save. So every
control the runbook names is checked against the source and the deployment
reference, every scenario it cites is checked against the tabletop module, and
the switch registry, the credentials the server holds and the tabletop drills
are checked against the runbook in the other direction.

What the owner decided (#3268) is pinned beside what he has not: a decided value
must be filled in, and an undecided one must still read ``[OPERATOR]``.
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path
from typing import Final

import pytest

from main import app
from privacy.recipients import RECIPIENTS, RecipientId
from services.encryption_inventory import encrypted_columns
from services.privacy_suspension import PRIVACY_SUSPENSION_SWITCHES
from tests.support.frontend_constants import MS_PER_SECOND, frontend_constant

_REPO: Final = Path(__file__).resolve().parents[3]
_RUNBOOK: Final = _REPO / "docs" / "ops" / "privacy-incident-response.md"
_DEPLOYMENT: Final = _REPO / "DEPLOYMENT.md"
_SECURITY_MD: Final = _REPO / "frontend" / "SECURITY.md"
_SRC: Final = _REPO / "backend" / "src"
_PLATFORM_ACCESS: Final = _REPO / "docs" / "ops" / "platform-access.md"
_CLAIM_LEDGER: Final = _REPO / "docs" / "legal" / "claim-ledger.json"
_TABLETOP: Final = Path(__file__).resolve().parent / "test_tabletop.py"

_DRAFT_MARKER: Final = "Draft — owner ratification required"
_DRAFT_WINDOW_LINES: Final = 5
#: Backticked environment-variable names. Requiring an underscore keeps
#: severity labels and placeholders (``SEV1``, ``OPERATOR``) out.
_ENV_TOKEN: Final = re.compile(r"`([A-Z][A-Z0-9]*_[A-Z0-9_]+)`")
_ADMIN_ROUTE: Final = re.compile(r"`(GET|POST|PUT|PATCH|DELETE) (/admin/[^`\s]*)`")
_TABLETOP_CITATION: Final = re.compile(r"test_tabletop::(\w+)")
_CLAIM_ROW: Final = re.compile(r"^\| (C\d{2}) \|(.*)$", re.MULTILINE)
#: The claims #3075 names, then the vault-access claims the ledger gained since.
_EXPECTED_CLAIMS: Final = frozenset(
    {*(f"C{n:02d}" for n in range(4, 14)), "C21", *(f"C{n}" for n in range(24, 30))}
)
_MIN_ENV_TOKENS: Final = 8
#: Environment variables that hold a credential, by how this codebase names them.
_CREDENTIAL_NAME: Final = re.compile(
    r"(?:[A-Z][A-Z0-9]*_)+(?:KEY|KEYS|SECRET|TOKEN|PASSWORD|AUTH_FILE)"
)
#: The server's own provider key: read by nothing since #3067, so there is
#: nothing to rotate or seal. The runbook names it only to say so.
_UNREAD_KEY: Final = "LLM_API_KEY"
_ROLE_ROW: Final = re.compile(
    r"^\| (?:Privacy owner|Incident lead|Notification reviewer)[^|]*\|([^|]*)\|([^|]*)\|$",
    re.MULTILINE,
)
_ROLE_COUNT: Final = 3
_SEVERITY_ROW: Final = re.compile(r"^\| SEV-\d \|.*\|([^|]*)\|$", re.MULTILINE)
_SEVERITY_COUNT: Final = 3
_UNDECIDED: Final = "[OPERATOR]"


def _runbook() -> str:
    return _RUNBOOK.read_text(encoding="utf-8")


def _section(number: int) -> str:
    """One numbered section of the runbook, as one line of prose."""
    _, _, rest = _runbook().partition(f"\n## {number}. ")
    assert rest, f"the runbook has no section {number}"
    return " ".join(rest.partition("\n## ")[0].split())


def _tabletop_tests() -> set[str]:
    """Every drill the tabletop module defines."""
    module = ast.parse(_TABLETOP.read_text(encoding="utf-8"))
    return {
        node.name
        for node in module.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
        and node.name.startswith("test_")
    }


def _source_string_literals() -> set[str]:
    """Every string constant anywhere under ``backend/src``."""
    found: set[str] = set()
    for path in _SRC.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        found.update(
            node.value
            for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str)
        )
    return found


def _live_routes() -> set[tuple[str, str]]:
    """Every ``(METHOD, path)`` the running app serves, from its own OpenAPI render."""
    paths: dict[str, dict[str, object]] = app.openapi()["paths"]
    return {(method.upper(), path) for path, operations in paths.items() for method in operations}


def test_runbook_exists_and_is_marked_draft() -> None:
    """Nobody can mistake it for a ratified commitment."""
    head = _runbook().splitlines()[:_DRAFT_WINDOW_LINES]
    assert any(_DRAFT_MARKER in line for line in head), head


def test_runbook_names_only_real_controls() -> None:
    """Variables, admin routes and tabletop tests the runbook names all exist."""
    text = _runbook()
    deployment = _DEPLOYMENT.read_text(encoding="utf-8")
    literals = _source_string_literals()

    env_vars = set(_ENV_TOKEN.findall(text))
    assert len(env_vars) >= _MIN_ENV_TOKENS, sorted(env_vars)
    unread = sorted(var for var in env_vars if var not in literals)
    undocumented = sorted(var for var in env_vars if f"| `{var}` |" not in deployment)
    assert unread == [], f"runbook names variables the code never reads: {unread}"
    assert undocumented == [], f"runbook names variables DEPLOYMENT.md lacks: {undocumented}"

    routes = set(_ADMIN_ROUTE.findall(text))
    assert routes, "the runbook names no admin probe: the parse itself is broken"
    missing = sorted(f"{m} {p}" for m, p in routes if (m, p) not in _live_routes())
    assert missing == [], f"runbook names admin routes that do not exist: {missing}"

    switches = {switch.env_var for switch in PRIVACY_SUSPENSION_SWITCHES}
    assert switches <= env_vars, f"switches the runbook never names: {switches - env_vars}"

    cited = set(_TABLETOP_CITATION.findall(text))
    assert cited == _tabletop_tests(), "the runbook's drills and the tabletop's differ"


def test_every_claim_row_names_an_existing_control() -> None:
    """Each claim in scope has a row, and each row's control is a checked one."""
    rows = dict(_CLAIM_ROW.findall(_runbook()))
    assert set(rows) == _EXPECTED_CLAIMS
    ledger = json.loads(_CLAIM_LEDGER.read_text(encoding="utf-8"))["claims"]
    assert set(rows) <= {claim["id"] for claim in ledger}

    for claim, rest in rows.items():
        control = rest.split("|")[1]
        assert _ENV_TOKEN.search(control) or "`GET /admin/" in control, (
            f"{claim}'s control names no variable or admin probe: {control!r}"
        )


def test_the_owner_and_his_response_targets_are_filled_in() -> None:
    """#3268: Geoff holds the three roles and answers in 24 / 48 / 72 hours, best effort."""
    roles = _ROLE_ROW.findall(_runbook())
    assert len(roles) == _ROLE_COUNT
    assert all(who.strip() == "Geoff" for who, _ in roles), roles

    ownership = _section(0)
    assert "acknowledge a report within 24 hours" in ownership
    assert "assess it within 48 hours" in ownership
    assert "by 72 hours when notice is required" in ownership
    assert "best effort" in ownership
    assert "There is no staffed on-call rotation and no 24/7 coverage" in ownership
    assert "72 hours" in _section(6)


def test_what_the_owner_has_not_decided_still_says_so() -> None:
    """No address, jurisdiction or threshold is invented on his behalf (#3268)."""
    assert all(reach.strip() == _UNDECIDED for _, reach in _ROLE_ROW.findall(_runbook()))
    targets = _SEVERITY_ROW.findall(_runbook())
    assert len(targets) == _SEVERITY_COUNT
    assert all(_UNDECIDED in target for target in targets), targets
    assert f"stays pending past {_UNDECIDED}" in _section(5)
    assert f"Jurisdiction and wording: {_UNDECIDED}" in _section(6)


def test_a_backfill_never_resumes_on_its_own() -> None:
    """#3268: no automatic resume; an affected person can grant consent again."""
    side_effects = _section(9)
    assert "There is no automatic resume" in side_effects
    assert "can grant consent again" in side_effects
    assert _UNDECIDED not in side_effects


def test_every_credential_the_server_holds_can_be_revoked_from_the_runbook() -> None:
    """A leaked credential the runbook forgets is one nobody rotates (#3075)."""
    held = {name for name in _source_string_literals() if _CREDENTIAL_NAME.fullmatch(name)}
    assert "SECRET_KEY" in held
    revocation = _section(4)
    missing = sorted(name for name in held if f"`{name}`" not in revocation)
    assert missing == [], f"§4 says nothing about: {missing}"

    # Credentials the database keeps for a writer are lost with the journal key.
    stored = {c.table for c in encrypted_columns() if c.column == "api_key"}
    assert stored
    unnamed = sorted(table for table in stored if f"`{table}`" not in revocation)
    assert unnamed == [], f"§4 says nothing about the credentials stored in: {unnamed}"


def test_no_one_is_told_to_rotate_a_key_nothing_reads() -> None:
    """``LLM_API_KEY`` is unread since #3067, so swapping it contains nothing."""
    assert f"`{_UNREAD_KEY}`) is read by nothing" in _section(4)
    sealed = " ".join(_PLATFORM_ACCESS.read_text(encoding="utf-8").split())
    _, _, rule = sealed.partition("**Secrets are sealed.**")
    rule = rule.partition("A sealed value")[0]
    assert rule
    assert _UNREAD_KEY not in rule


_SWITCHED: Final = frozenset(
    {
        RecipientId.OPENAI,
        RecipientId.ANTHROPIC,
        RecipientId.CREEK_VAULT_CONNECTED,
        RecipientId.CREEK_VAULT_DEPLOYMENT,
    }
)


@pytest.mark.parametrize("document", [_RUNBOOK, _DEPLOYMENT], ids=lambda path: path.name)
def test_the_two_switches_are_not_said_to_stop_every_recipient(document: Path) -> None:
    """Any other dialled recipient of content is named with what stops it instead."""
    text = " ".join(document.read_text(encoding="utf-8").split())
    assert "zero external egress of content" not in text

    beyond = {
        name
        for row in RECIPIENTS.values()
        if row.carries_content and row.dial_sites and row.id not in _SWITCHED
        for name in row.endpoint_env_vars
    }
    assert beyond == {"HABIT_GOBLIN_URL"}
    assert all(f"unset `{name}`" in text for name in beyond)


def test_the_direct_page_read_window_is_named_with_its_bound() -> None:
    """#3187: a read admitted just before the switch still reaches the vendor."""
    controls = _section(2)
    bound_ms = frontend_constant("TRANSCRIBE_PROVIDER_DEADLINE_MS") + frontend_constant(
        "TRANSCRIBE_SERVER_MARGIN_MS"
    )
    assert "`POST /journal/transcribe-page/direct-admission`" in controls
    assert f"{bound_ms // MS_PER_SECOND} seconds" in controls
    assert "`frontend/src/api/byokDirect.ts`" in controls


def test_security_md_cites_no_phantom_on_call() -> None:
    """The developer guide no longer pages an on-call that does not exist."""
    text = " ".join(_SECURITY_MD.read_text(encoding="utf-8").split())

    assert "page the on-call" not in text
    assert "docs/ops/privacy-incident-response.md" in text
