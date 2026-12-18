"""The rules for the second address agents may ask for: Habit Goblin's (ADR 0015, #4026).

Adepthood's authorization server was built for one kind of address, a person's
own vault. Habit Goblin's Adepthood-facing MCP address is a second kind. These
tests hold the rules that keep the two apart: the address exists only when the
deployment configures it, it takes habit permissions and nothing else, a vault
address takes none of them, and only listed accounts may use it.
"""

from __future__ import annotations

import pytest

from services import habit_goblin_agents as agents
from services import oauth_authorization as rules
from tests.helpers.oauth import CHALLENGE, HABIT_GOBLIN_RESOURCE

_VAULT = "https://v-ada.vaults.example/mcp"
_VAULT_SCOPES = ["vault:read", "vault:desk", "vault:journal", "vault:pipeline", "offline_access"]


def _query(resource: str, scope: str) -> dict[str, str]:
    return {
        "response_type": "code",
        "client_id": "cl_x",
        "redirect_uri": "http://127.0.0.1:3118/callback",
        "code_challenge": CHALLENGE,
        "code_challenge_method": "S256",
        "state": "xyz",
        "scope": scope,
        "resource": resource,
    }


@pytest.fixture
def configured(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deployment that has switched the Habit Goblin address on."""
    monkeypatch.setenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, HABIT_GOBLIN_RESOURCE)


# --- the address -----------------------------------------------------------------


def test_no_address_is_configured_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    """An unset variable is the feature switched off."""
    monkeypatch.delenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, raising=False)
    assert rules.habit_goblin_resource() is None


def test_the_configured_address_is_normalised_like_any_resource(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stray slash or capital in configuration must not make every token's ``aud`` miss."""
    monkeypatch.setenv(
        rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, " HTTPS://Goblin.Example/workshop/habit/mcp/ "
    )
    assert rules.habit_goblin_resource() == "https://goblin.example/workshop/habit/mcp"


@pytest.mark.parametrize(
    "value",
    ["", "   ", "not a url", "http://goblin.example/mcp", "https://goblin.example/mcp?x=1"],
)
def test_an_unusable_address_is_the_feature_switched_off(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    """Plain ``http`` to another machine, or a query, is refused: closed, not half-open."""
    monkeypatch.setenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, value)
    assert rules.habit_goblin_resource() is None


# --- what the metadata says --------------------------------------------------------


def test_the_metadata_names_habit_permissions_only_when_the_address_is_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deployment without the address advertises exactly what it did before."""
    monkeypatch.delenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, raising=False)
    off = rules.authorization_server_metadata("https://api.example")
    assert off["scopes_supported"] == _VAULT_SCOPES

    monkeypatch.setenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, HABIT_GOBLIN_RESOURCE)
    on = rules.authorization_server_metadata("https://api.example")
    assert on["scopes_supported"] == [
        "vault:read",
        "vault:desk",
        "vault:journal",
        "vault:pipeline",
        "habits:read",
        "habits:write",
        "offline_access",
    ]


# --- which permissions fit which address -------------------------------------------


@pytest.mark.usefixtures("configured")
@pytest.mark.parametrize(
    "scope",
    ["habits:read", "habits:write", "habits:read habits:write", "habits:read offline_access"],
)
def test_the_habit_address_takes_habit_permissions(scope: str) -> None:
    """Reading, logging, and staying connected are the whole of what it can be asked for."""
    request = rules.read_authorization_request(_query(HABIT_GOBLIN_RESOURCE, scope))
    assert isinstance(request, rules.AuthorizationRequest)
    assert request.resource == HABIT_GOBLIN_RESOURCE
    assert request.scope == scope


@pytest.mark.usefixtures("configured")
@pytest.mark.parametrize(
    "scope",
    ["vault:read", "vault:read habits:read", "offline_access", "vault:journal habits:write"],
)
def test_the_habit_address_takes_nothing_else(scope: str) -> None:
    """No token for Habit Goblin may carry a permission over somebody's writing."""
    refused = rules.read_authorization_request(_query(HABIT_GOBLIN_RESOURCE, scope))
    assert refused is rules.AuthorizationError.INVALID_SCOPE


@pytest.mark.usefixtures("configured")
@pytest.mark.parametrize("scope", ["habits:read", "vault:read habits:write"])
def test_a_vault_address_takes_no_habit_permission(scope: str) -> None:
    """Nor may a vault's token carry a permission over habits."""
    refused = rules.read_authorization_request(_query(_VAULT, scope))
    assert refused is rules.AuthorizationError.INVALID_SCOPE


@pytest.mark.parametrize("resource", [HABIT_GOBLIN_RESOURCE, _VAULT])
def test_habit_permissions_are_refused_everywhere_while_the_address_is_off(
    monkeypatch: pytest.MonkeyPatch, resource: str
) -> None:
    """Switched off, the new permissions cannot be asked for at any address."""
    monkeypatch.delenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, raising=False)
    refused = rules.read_authorization_request(_query(resource, "habits:read"))
    assert refused is rules.AuthorizationError.INVALID_SCOPE


def test_vault_requests_read_exactly_as_before(monkeypatch: pytest.MonkeyPatch) -> None:
    """The existing flow is untouched whether or not the address is configured."""
    for value in ("", HABIT_GOBLIN_RESOURCE):
        monkeypatch.setenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, value)
        request = rules.read_authorization_request(_query(_VAULT, "vault:read offline_access"))
        assert isinstance(request, rules.AuthorizationRequest)
        assert request.scopes == ("vault:read", "offline_access")


# --- who may use it ------------------------------------------------------------------


def test_nobody_is_in_the_pilot_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    """Other people's accounts change nothing until they are listed."""
    monkeypatch.delenv(agents.PILOT_USER_IDS_ENV_VAR, raising=False)
    assert agents.pilot_user_ids() == frozenset()
    assert not agents.account_in_pilot(1)


@pytest.mark.usefixtures("configured")
def test_the_pilot_is_the_listed_accounts(monkeypatch: pytest.MonkeyPatch) -> None:
    """A comma-separated list of account ids, spaces forgiven."""
    monkeypatch.setenv(agents.PILOT_USER_IDS_ENV_VAR, " 7, 12 ")
    assert agents.pilot_user_ids() == frozenset({7, 12})
    assert agents.account_in_pilot(7)
    assert not agents.account_in_pilot(8)


def test_a_list_admits_nobody_while_the_address_is_off(monkeypatch: pytest.MonkeyPatch) -> None:
    """Both settings are needed; either one alone leaves the feature off."""
    monkeypatch.delenv(rules.HABIT_GOBLIN_RESOURCE_ENV_VAR, raising=False)
    monkeypatch.setenv(agents.PILOT_USER_IDS_ENV_VAR, "7")
    assert not agents.account_in_pilot(7)


@pytest.mark.parametrize("value", ["7,geoff", "0", "-3", "7,,9", "*"])
def test_a_list_that_cannot_be_read_admits_nobody(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    """A typo closes the door; it never opens it to everyone."""
    monkeypatch.setenv(agents.PILOT_USER_IDS_ENV_VAR, value)
    assert agents.pilot_user_ids() == frozenset()


def test_a_list_too_long_to_be_a_pilot_admits_nobody(monkeypatch: pytest.MonkeyPatch) -> None:
    """Past the bound it is a rollout, and that is a different decision."""
    too_many = ",".join(str(n) for n in range(1, agents.MAX_PILOT_ACCOUNTS + 2))
    monkeypatch.setenv(agents.PILOT_USER_IDS_ENV_VAR, too_many)
    assert agents.pilot_user_ids() == frozenset()
