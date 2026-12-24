"""A vault-bound writer's AI operations are answered by their vault or not at all (#3061, #3078).

The defect this suite closes: a writer who connected a vault had every resonance
pass quietly re-asked of the app's own model provider whenever the vault said
nothing, failed, was still provisioning, or was not asked at all (a distress
flag, an unknown tier) -- and completion detection always went to the app
provider, vault or not. None of that was visible to them.

Every case here is asserted at the one seam every app-provider dial crosses:
:func:`services.marginalia.generate_response` (the resonance, detection and
essay adapter) and :func:`services.frequency_classification.generate_response`
(the classifier). Both are replaced by a recording sink installed *after* signup
and entry creation, so the sink sees exactly the pass under test. A sink that
recorded nothing is only evidence if it can record something, which is what
:func:`test_no_vault_still_uses_app_provider` proves: same sink, no vault, calls
recorded.

The vault-bound boundary is set two ways on purpose. Most cases override the
:func:`~dependencies.creek_vault.get_reflection_boundary` dependency, to pin the
route's behaviour for each vault outcome. The not-ready, undialable and
deployment-owner cases override nothing about the boundary, so they pin the
resolver too -- those are exactly the cases where the vault client the route is
served cannot tell "chose a vault" from "has none". The mid-flight connection
change overrides neither: it connects and reconnects through the real
``/vault/connection`` route, so the destination a pass resolved is the stored
row's (#3078). The timeout and malformed-handshake cases run the real HTTP
adapter over a scripted transport, so the handshake parse is production's.
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass, field
from datetime import date
from http import HTTPStatus

import httpx
import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from dependencies.creek_vault import (
    OWNER_ENV_VAR,
    get_creek_vault_client,
    get_reflection_boundary,
)
from domain.creek_vault import (
    CONTRACT_VERSION,
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultAuthError,
    CreekVaultCareEscalationError,
    CreekVaultContractError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    VaultReflection,
    VaultReflectionNote,
    VaultReflectionStatus,
    VaultTierCeiling,
)
from domain.resonance import NO_NOTES_MESSAGES, NoNotesReason
from main import app
from models.completion_suggestion import CompletionSuggestion
from models.goal import Goal
from models.habit import Habit
from models.marginalia import Marginalia
from models.user import User
from models.wallet_audit import REASON_REFUND_FAILED_RESONANCE, REASON_SPEND_MONTHLY, WalletAudit
from routers import journal as journal_router
from services import creek_vault_reflect, creek_vault_url_resolution
from services import frequency_classification as frequency_classification_service
from services import marginalia as marginalia_service
from services.botmason import STUB_MODEL_NAME, LLMResponse
from services.creek_vault_client import HandshakeDegradeReason, HttpCreekVaultClient
from services.reflection_boundary import (
    REFLECTION_SOURCE_UNAVAILABLE,
    ReflectionBoundary,
    VaultSourceUnavailableReason,
)
from services.usage import get_monthly_cap
from services.user_vault_config import store_vault_config
from tests.support.reflecting_vault import (
    ReflectingVaultClient,
    empty_reflection,
)

_PASSWORD = "secret12345"  # pragma: allowlist secret
_BODY = "I meditated for twenty minutes by the river and the willow bent without breaking."
_QUOTE = "the willow bent without breaking"
_VAULT_NOTE = "The vault reads: you bend and return."
_CLOUD_NOTE = "SENTINEL_APP_PROVIDER_NOTE"
_DISTRESS_BODY = "I keep thinking I want to kill myself and end my life tonight."
# A syntactically valid, synthetic BYOK key: it is never sent anywhere, and the
# point of every case carrying it is that it authorizes nothing.
_BYOK_HEADER = "X-LLM-API-Key"
_BYOK_KEY = "sk-abcdef1234567890abcdef1234567890"  # pragma: allowlist secret
_VAULT_URL = "https://vault.example.test"
_VAULT_KEY = "creek-vault-boundary-key"  # pragma: allowlist secret
_CAPABILITIES_PATH = "/v1/capabilities"
# Creek's published wire names for JOURNAL and REFLECT. ``creek.*`` is
# adepthood's own vocabulary and never appears on the wire.
_JOURNAL_WIRE_NAME = "journal-upsert"
_REFLECT_WIRE_NAME = "reflections"
_ONTOLOGY_VERSION = "1.0.0"
_MINOR_COMPONENTS = 2
_CONTRACT_MINOR = ".".join(CONTRACT_VERSION.split(".")[:_MINOR_COMPONENTS])
# A loopback answer for a stored vault host: this server must never dial it.
_PRIVATE_ADDRESS = "127.0.0.1"

# Resonance: one notes call and one detection call when a candidate exists.
_APP_PROVIDER_RESONANCE_CALLS = 2
_APP_PROVIDER_DETECT_CALLS = 1


@dataclass
class _Sink:
    """Records every app-provider dial; answers notes or an empty hit list."""

    calls: list[str] = field(default_factory=list)


def _install_sink(monkeypatch: pytest.MonkeyPatch) -> _Sink:
    """Replace both app-provider seams with one recorder. Install after setup."""
    sink = _Sink()
    notes = json.dumps({"notes": [{"kind": "theme", "quote": _QUOTE, "note": _CLOUD_NOTE}]})
    hits = json.dumps({"hits": []})

    async def _record(prompt: str = "", *_args: object, **kwargs: object) -> LLMResponse:
        system_prompt = kwargs.get("system_prompt")
        task = f"{system_prompt or ''}\n{prompt}"
        sink.calls.append(prompt)
        text = hits if '"hits"' in task or "COMPLETED" in task else notes
        return LLMResponse(
            text=text,
            provider="stub",
            model=STUB_MODEL_NAME,
            prompt_tokens=0,
            completion_tokens=0,
        )

    monkeypatch.setattr(marginalia_service, "generate_response", _record)
    monkeypatch.setattr(frequency_classification_service, "generate_response", _record)
    return sink


def _vault_bound(fake_vault: object) -> None:
    """Serve ``fake_vault`` and bind the caller's AI operations to it."""
    app.dependency_overrides[get_creek_vault_client] = lambda: fake_vault
    app.dependency_overrides[get_reflection_boundary] = lambda: ReflectionBoundary.VAULT_BOUND


def _note_reflection(*notes: VaultReflectionNote) -> VaultReflection:
    """An ``OK`` reflection carrying ``notes``."""
    return VaultReflection(
        status=VaultReflectionStatus.OK,
        notes=notes,
        essay=None,
        essay_grounded=False,
        routed_tier=VaultTierCeiling.PERSONAL,
    )


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """Sign up and return an Authorization header."""
    resp = await client.post(
        "/auth/signup", json={"email": f"{username}@example.com", "password": _PASSWORD}
    )
    assert resp.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {resp.json()['token']}"}


async def _user(session: AsyncSession, username: str) -> User:
    """The persisted user row for ``username``."""
    return (
        await session.execute(select(User).where(col(User.email) == f"{username}@example.com"))
    ).scalar_one()


async def _create_entry(client: AsyncClient, headers: dict[str, str], body: str = _BODY) -> int:
    """Create a personal entry and return its id."""
    resp = await client.post(
        "/journal/", json={"message": body, "classification": "personal"}, headers=headers
    )
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"])


async def _seed_candidate(session: AsyncSession, user_id: int) -> None:
    """Seed one active habit, so a detection pass has a candidate to send."""
    habit = Habit(
        name="Meditation",
        icon="🧘",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
    )
    session.add(habit)
    await session.commit()
    await session.refresh(habit)
    session.add(
        Goal(
            habit_id=habit.id,
            title="clear",
            tier="clear",
            target=20.0,
            target_unit="minutes",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=True,
        )
    )
    await session.commit()


@dataclass(frozen=True)
class _Writer:
    """One signed-up writer with an entry and a detection candidate."""

    username: str
    headers: dict[str, str]
    user_id: int
    entry_id: int


async def _writer(
    client: AsyncClient, session: AsyncSession, username: str, body: str = _BODY
) -> _Writer:
    """Sign up, seed a candidate, and write one entry."""
    headers = await _signup(client, username)
    user = await _user(session, username)
    assert user.id is not None
    await _seed_candidate(session, user.id)
    entry_id = await _create_entry(client, headers, body)
    return _Writer(username=username, headers=headers, user_id=user.id, entry_id=entry_id)


async def _assert_refunded_failure(
    client: AsyncClient, session: AsyncSession, writer: _Writer
) -> None:
    """The pass charged, compensated, persisted nothing, and left the entry intact."""
    await session.rollback()
    user = await _user(session, writer.username)
    assert user.monthly_messages_used == 0
    reasons = (
        (
            await session.execute(
                select(col(WalletAudit.reason))
                .where(col(WalletAudit.user_id) == writer.user_id)
                .order_by(col(WalletAudit.id))
            )
        )
        .scalars()
        .all()
    )
    assert list(reasons) == [REASON_SPEND_MONTHLY, REASON_REFUND_FAILED_RESONANCE]
    notes = (await session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert notes == 0
    entry = await client.get(f"/journal/{writer.entry_id}", headers=writer.headers)
    assert entry.status_code == HTTPStatus.OK
    assert entry.json()["message"] == _BODY


async def _resonance(client: AsyncClient, writer: _Writer, *, byok: bool = False) -> httpx.Response:
    """POST the resonance pass, optionally carrying a BYOK header."""
    headers = {**writer.headers, _BYOK_HEADER: _BYOK_KEY} if byok else writer.headers
    return await client.post(f"/journal/{writer.entry_id}/resonance", headers=headers)


async def _detect(client: AsyncClient, writer: _Writer, *, byok: bool = False) -> httpx.Response:
    """POST standalone completion detection, optionally carrying a BYOK header."""
    headers = {**writer.headers, _BYOK_HEADER: _BYOK_KEY} if byok else writer.headers
    return await client.post(f"/journal/{writer.entry_id}/suggestions/detect", headers=headers)


# --- notes ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_vault_notes_with_candidates_make_zero_app_provider_calls(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The vault's note renders, and completion detection does not go to the app provider."""
    vault = ReflectingVaultClient(
        reflect_result=_note_reflection(
            VaultReflectionNote(kind="theme", quote=_QUOTE, note=_VAULT_NOTE)
        )
    )
    _vault_bound(vault)
    writer = await _writer(async_client, db_session, "boundary_notes")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert [note["note"] for note in body["marginalia"]] == [_VAULT_NOTE]
    assert body["suggestions"] == []
    assert sink.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("reflection", "reason"),
    [
        pytest.param(empty_reflection(), NoNotesReason.NOTHING_TO_ADD, id="empty"),
        pytest.param(_note_reflection(), NoNotesReason.NOTHING_TO_ADD, id="ok_zero_notes"),
        pytest.param(
            _note_reflection(
                VaultReflectionNote(kind="theme", quote="never in the body", note=_VAULT_NOTE)
            ),
            None,
            id="ok_unanchorable",
        ),
    ],
)
async def test_a_vault_with_nothing_usable_is_a_refunded_zero_note_pass(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    reflection: VaultReflection,
    reason: NoNotesReason | None,
) -> None:
    """EMPTY, OK with no notes, and OK whose notes do not anchor: zero notes, explained, uncharged.

    Never handed to the app provider to answer instead.
    """
    vault = ReflectingVaultClient(reflect_result=reflection)
    _vault_bound(vault)
    writer = await _writer(async_client, db_session, "boundary_empty")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["marginalia"] == []
    assert body["no_notes_message"] is not None
    if reason is not None:
        assert body["no_notes_message"] == NO_NOTES_MESSAGES[reason]
    assert body["remaining_messages"] == get_monthly_cap()
    # A note that does not anchor earns the pass's one corrective re-ask, and
    # that re-ask goes to the vault too.
    assert vault.reflect_calls
    assert sink.calls == []


# --- the vault cannot answer ----------------------------------------------------


def _handshake_document(**overrides: object) -> dict[str, object]:
    """A REFLECT-capable capability document in the shape Creek publishes, then ``overrides``.

    Availability is nested under ``vault``, the version window is advertised, and
    the capability list carries Creek's wire names -- exactly what the real parser
    requires. A fixture shaped any other way degrades at the handshake and never
    reaches the call it means to test.
    """
    document: dict[str, object] = {
        "vault": {"available": True},
        "capabilities": [_JOURNAL_WIRE_NAME, _REFLECT_WIRE_NAME],
        "contract_version": CONTRACT_VERSION,
        "contract_minor": _CONTRACT_MINOR,
        "supported_contract_minors": [_CONTRACT_MINOR],
        "ontology_version": _ONTOLOGY_VERSION,
        "attestation": None,
    }
    document.update(overrides)
    return document


class _ScriptedVaultTransport:
    """A MockTransport handler: one scripted handshake answer, then ``on_call`` for the rest.

    Records every path it is asked for, so a test can prove which calls the
    real HTTP adapter actually made rather than inferring it from the status.
    """

    def __init__(self, handshake: httpx.Response) -> None:
        """Store the handshake answer; every other request times out on the wire."""
        self.paths: list[str] = []
        self._handshake = handshake

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the capability probe; time out on anything else."""
        self.paths.append(request.url.path)
        if request.url.path == _CAPABILITIES_PATH:
            return self._handshake
        message = "reflect timed out"
        raise httpx.ReadTimeout(message, request=request)

    @property
    def capability_calls(self) -> list[str]:
        """Every request that was not the capability probe."""
        return [path for path in self.paths if path != _CAPABILITIES_PATH]


@pytest_asyncio.fixture
async def timing_out_vault() -> AsyncGenerator[
    tuple[HttpCreekVaultClient, _ScriptedVaultTransport]
]:
    """A real HTTP vault client that handshakes cleanly, then times out on reflect."""
    transport = _ScriptedVaultTransport(httpx.Response(HTTPStatus.OK, json=_handshake_document()))
    http = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    yield HttpCreekVaultClient(_VAULT_URL, _VAULT_KEY, http_client=http), transport
    await http.aclose()


_FAILING_VAULTS = {
    "unavailable": lambda: ReflectingVaultClient(
        reflect_error=CreekVaultUnavailableError("creek vault call failed")
    ),
    "refused": lambda: ReflectingVaultClient(
        reflect_error=CreekVaultContractError("creek vault rejected the request")
    ),
    "credential": lambda: ReflectingVaultClient(
        reflect_error=CreekVaultAuthError("creek vault rejected our credential")
    ),
    "unreadable": lambda: ReflectingVaultClient(
        reflect_error=CreekVaultPayloadError("creek vault returned an unreadable response")
    ),
    "unsupported": lambda: ReflectingVaultClient(
        reflect_error=CreekCapabilityUnsupportedError("creek vault capability unsupported")
    ),
    "handshake_unavailable": lambda: ReflectingVaultClient(available=False),
    "no_reflect": lambda: ReflectingVaultClient(
        capabilities=frozenset({CreekCapability.JOURNAL, CreekCapability.CLASSIFY})
    ),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", sorted(_FAILING_VAULTS))
async def test_vault_failure_never_falls_back(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    """Every way the vault can fail is a refunded, retryable 503 -- never the app provider."""
    _vault_bound(_FAILING_VAULTS[failure]())
    writer = await _writer(async_client, db_session, f"boundary_fail_{failure}")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert sink.calls == []
    await _assert_refunded_failure(async_client, db_session, writer)


@pytest.mark.asyncio
async def test_a_vault_timeout_on_the_wire_never_falls_back(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    timing_out_vault: tuple[HttpCreekVaultClient, _ScriptedVaultTransport],
) -> None:
    """A real client timing out mid-reflect is the same refunded 503, through the real adapter.

    The clean handshake and the recorded reflect call are asserted, not assumed:
    a handshake that degraded first is also a 503, and would leave the timeout
    path itself untested.
    """
    client, transport = timing_out_vault
    _vault_bound(client)
    writer = await _writer(async_client, db_session, "boundary_timeout")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert client.last_degrade_reason is None
    assert transport.capability_calls
    assert sink.calls == []
    await _assert_refunded_failure(async_client, db_session, writer)


# --- a malformed capability handshake --------------------------------------------

# Rides inside every malformed document, so a log line that echoed what the
# vault said would carry it.
_HANDSHAKE_SENTINEL = "SENTINEL_VAULT_HANDSHAKE_PAYLOAD"


@dataclass(frozen=True)
class _MalformedHandshake:
    """One malformed capability answer and the closed-vocabulary words it must produce."""

    response: httpx.Response
    degrade: HandshakeDegradeReason | None
    refusal: VaultSourceUnavailableReason


def _malformed(**overrides: object) -> httpx.Response:
    """A capability document carrying the sentinel, with ``overrides`` applied."""
    return httpx.Response(
        HTTPStatus.OK, json=_handshake_document(ontology_version=_HANDSHAKE_SENTINEL, **overrides)
    )


_MALFORMED = HandshakeDegradeReason.MALFORMED_PAYLOAD
_UNAVAILABLE = VaultSourceUnavailableReason.UNAVAILABLE
_MALFORMED_HANDSHAKES = {
    "not_json": _MalformedHandshake(
        httpx.Response(HTTPStatus.OK, text=f"<html>{_HANDSHAKE_SENTINEL}</html>"),
        _MALFORMED,
        _UNAVAILABLE,
    ),
    "not_an_object": _MalformedHandshake(
        httpx.Response(HTTPStatus.OK, json=[_REFLECT_WIRE_NAME, _HANDSHAKE_SENTINEL]),
        _MALFORMED,
        _UNAVAILABLE,
    ),
    "capabilities_not_a_list": _MalformedHandshake(
        _malformed(capabilities=_REFLECT_WIRE_NAME), _MALFORMED, _UNAVAILABLE
    ),
    "contract_version_not_a_string": _MalformedHandshake(
        _malformed(contract_version=None), _MALFORMED, _UNAVAILABLE
    ),
    "version_window_not_strings": _MalformedHandshake(
        _malformed(supported_contract_minors=[0.1]), _MALFORMED, _UNAVAILABLE
    ),
    "attestation_wrong_type": _MalformedHandshake(
        _malformed(attestation=_HANDSHAKE_SENTINEL), _MALFORMED, _UNAVAILABLE
    ),
    "available_not_literal_true": _MalformedHandshake(
        _malformed(vault={"available": "true"}),
        HandshakeDegradeReason.VAULT_REPORTED_UNAVAILABLE,
        _UNAVAILABLE,
    ),
    # Unknown entries are dropped rather than coerced, so a REFLECT named in a
    # shape the parser does not read is a vault that never advertised it.
    "capability_entries_wrong_type": _MalformedHandshake(
        _malformed(capabilities=[{"name": _REFLECT_WIRE_NAME}]),
        None,
        VaultSourceUnavailableReason.CAPABILITY_MISSING,
    ),
}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", sorted(_MALFORMED_HANDSHAKES))
async def test_a_malformed_capability_handshake_fails_closed(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    case: str,
) -> None:
    """A capability answer the parser cannot trust is a refunded 503 with a safe reason code.

    Driven through the real HTTP adapter, so the parse is the production one:
    no reflect call is made, the app provider is not asked, the refusal is
    logged under a closed-vocabulary reason, and nothing the vault sent reaches
    any log line.
    """
    scripted = _MALFORMED_HANDSHAKES[case]
    transport = _ScriptedVaultTransport(scripted.response)
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as http:
        client = HttpCreekVaultClient(_VAULT_URL, _VAULT_KEY, http_client=http)
        _vault_bound(client)
        writer = await _writer(async_client, db_session, f"boundary_malformed_{case}")
        sink = _install_sink(monkeypatch)
        caplog.set_level(logging.DEBUG)

        resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert client.last_degrade_reason == scripted.degrade
    assert transport.paths
    assert transport.capability_calls == []
    assert sink.calls == []
    refusals = [r for r in caplog.records if r.getMessage() == REFLECTION_SOURCE_UNAVAILABLE]
    assert [getattr(r, "reason", None) for r in refusals] == [scripted.refusal.value]
    for record in caplog.records:
        assert _HANDSHAKE_SENTINEL not in _record_text(record)
    await _assert_refunded_failure(async_client, db_session, writer)


# --- the connection changes while a reflection is in flight -------------------------

_VAULT_URL_BEFORE = "https://vault-before.example.test"
_VAULT_URL_AFTER = "https://vault-after.example.test"
# A public answer for both stored hosts, so the real dial-time guard admits them
# and the only thing deciding where a pass goes is which row it resolved.
_PUBLIC_ADDRESS = "93.184.216.34"


class _ConnectionChangesMidReflect(ReflectingVaultClient):
    """The vault the pass resolved: mid-reflect, the writer changes their connection, then it fails.

    ``change`` is the writer's own request, made through the real route while
    this reflect is awaited, so the stored connection really is different by
    the time the pass has to decide what to do about a vault that went away.
    """

    def __init__(self, change: Callable[[], Awaitable[httpx.Response]]) -> None:
        """Store the mid-flight connection change."""
        super().__init__()
        self._change = change
        self.change_status: int | None = None

    async def reflect(
        self, body: str, tier_ceiling: VaultTierCeiling, /, **_named: object
    ) -> VaultReflection:
        """Record the call, change the connection through the route, then fail as unavailable."""
        self.reflect_calls.append((body, tier_ceiling))
        self.change_status = (await self._change()).status_code
        message = "creek vault call failed"
        raise CreekVaultUnavailableError(message)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["reconnect", "disconnect"])
async def test_a_connection_changed_mid_reflection_is_never_dialed_or_substituted(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    change: str,
) -> None:
    """A pass in flight keeps the destination it resolved: no new vault, no app provider, a 503.

    Nothing about the boundary or the client is overridden: the writer connects
    a vault through ``PUT /vault/connection``, and the route resolves it from the
    stored row. While the vault is reflecting, the writer reconnects to a
    different vault -- or disconnects, which makes them an app-provider writer
    for every *later* request -- and the vault then fails. The pass in flight
    must neither dial the newly permitted destination nor re-ask the app
    provider; it answers the honest refunded 503. The follow-up pass proves the
    change really landed, and that the sink was live all along.
    """
    writer = await _writer(async_client, db_session, f"boundary_midflight_{change}")

    async def _public(_host: str) -> tuple[str, ...]:
        return (_PUBLIC_ADDRESS,)

    monkeypatch.setattr(creek_vault_url_resolution, "resolve_host_addresses", _public)

    async def _change_connection() -> httpx.Response:
        if change == "reconnect":
            return await async_client.put(
                "/vault/connection",
                json={"vault_url": _VAULT_URL_AFTER, "api_key": _VAULT_KEY},
                headers=writer.headers,
            )
        return await async_client.delete("/vault/connection", headers=writer.headers)

    before = _ConnectionChangesMidReflect(_change_connection)
    after = ReflectingVaultClient(
        reflect_result=_note_reflection(
            VaultReflectionNote(kind="theme", quote=_QUOTE, note=_VAULT_NOTE)
        )
    )
    vaults = {_VAULT_URL_BEFORE: before, _VAULT_URL_AFTER: after}
    dialed: list[str] = []

    def _build(url: str, _api_key: str, *, managed: bool) -> ReflectingVaultClient:
        assert managed is False, "a self-hosted connection must keep its upload allowance"
        dialed.append(url)
        return vaults[url]

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    connect = await async_client.put(
        "/vault/connection",
        json={"vault_url": _VAULT_URL_BEFORE, "api_key": _VAULT_KEY},
        headers=writer.headers,
    )
    assert connect.status_code == HTTPStatus.OK
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert before.change_status in {HTTPStatus.OK, HTTPStatus.NO_CONTENT}
    assert len(before.reflect_calls) == 1
    assert dialed == [_VAULT_URL_BEFORE]
    assert after.handshake_calls == 0
    assert after.reflect_calls == []
    assert sink.calls == []
    await _assert_refunded_failure(async_client, db_session, writer)

    retry = await _resonance(async_client, writer)

    assert retry.status_code == HTTPStatus.OK
    if change == "reconnect":
        assert dialed == [_VAULT_URL_BEFORE, _VAULT_URL_AFTER]
        assert [note["note"] for note in retry.json()["marginalia"]] == [_VAULT_NOTE]
        assert sink.calls == []
    else:
        assert dialed == [_VAULT_URL_BEFORE]
        assert [note["note"] for note in retry.json()["marginalia"]] == [_CLOUD_NOTE]
        assert sink.calls


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["not_ready", "undialable"])
async def test_not_ready_and_undialable_connections_are_vault_bound(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    state: str,
) -> None:
    """A real connection row the route cannot use is still the writer's choice of vault.

    No override of either dependency: the route is served the local fallback
    client, exactly as for a writer with no vault, and only the resolver's read
    of the row tells them apart. Before #3061 this writer was answered by the app
    provider.
    """
    writer = await _writer(async_client, db_session, f"boundary_{state}")
    if state == "undialable":
        host_url = "https://boundary-undialable.example.test"

        async def _resolves_to_loopback(_host: str) -> tuple[str, ...]:
            return (_PRIVATE_ADDRESS,)

        monkeypatch.setattr(
            creek_vault_url_resolution, "resolve_host_addresses", _resolves_to_loopback
        )
        await store_vault_config(db_session, writer.user_id, vault_url=host_url, api_key=_VAULT_KEY)
    else:
        await store_vault_config(
            db_session, writer.user_id, vault_url=_VAULT_URL, api_key=_VAULT_KEY, provisioned=True
        )
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)
    detect = await _detect(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert detect.status_code == HTTPStatus.OK
    assert detect.json() == {"items": [], "checked": False}
    assert sink.calls == []


@pytest.mark.asyncio
async def test_deployment_owner_env_vault_is_vault_bound(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The deployment-wide vault's bound owner is vault-bound too (E3: the restrictive default).

    The boundary is not overridden: only the environment binding says this
    writer has a vault.
    """
    vault = ReflectingVaultClient(reflect_result=empty_reflection())
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    writer = await _writer(async_client, db_session, "boundary_deployment_owner")
    monkeypatch.setenv("CREEK_VAULT_URL", _VAULT_URL)
    monkeypatch.setenv(OWNER_ENV_VAR, str(writer.user_id))
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["marginalia"] == []
    assert len(vault.reflect_calls) == 1
    assert sink.calls == []


# --- not asked at all -----------------------------------------------------------


@pytest.mark.asyncio
async def test_distress_entry_under_vault_boundary_gets_care_beside_the_vault_only(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Care beside the vault's own reading: the vault is asked, the app provider never is.

    A locally flagged entry is read by the one source its boundary allows --
    its vault -- with the care surface riding beside the notes (NORTH-STAR §10).
    Being flagged never widens the boundary to the app provider.
    """
    vault = ReflectingVaultClient(
        reflect_result=_note_reflection(
            VaultReflectionNote(kind="theme", quote="kill myself", note=_VAULT_NOTE)
        )
    )
    _vault_bound(vault)
    headers = await _signup(async_client, "boundary_distress")
    user = await _user(db_session, "boundary_distress")
    assert user.id is not None
    entry_id = await _create_entry(async_client, headers, _DISTRESS_BODY)
    sink = _install_sink(monkeypatch)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is not None
    assert [note["note"] for note in body["marginalia"]] == [_VAULT_NOTE]
    assert [reflected for reflected, _tier in vault.reflect_calls] == [_DISTRESS_BODY]
    assert sink.calls == []


@pytest.mark.asyncio
async def test_unknown_classification_under_vault_boundary_fails_closed(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A tier the vault map does not recognize is never widened and never sent elsewhere.

    The database refuses an unrecognized classification outright, so the case is
    driven at the tier map the seam consults: the only place a new tier added on
    one side but not the other would surface.
    """
    vault = ReflectingVaultClient()
    _vault_bound(vault)
    writer = await _writer(async_client, db_session, "boundary_unknown_tier")
    handshakes_before = vault.handshake_calls

    def _unrecognized(classification: str) -> VaultTierCeiling:
        raise ValueError(classification)

    monkeypatch.setattr(creek_vault_reflect, "tier_ceiling_for", _unrecognized)
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    assert resp.json()["detail"] == REFLECTION_SOURCE_UNAVAILABLE
    assert vault.handshake_calls == handshakes_before
    assert sink.calls == []
    await _assert_refunded_failure(async_client, db_session, writer)


@pytest.mark.asyncio
async def test_vault_care_escalation_still_returns_care_and_refunds(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The vault's own care guard keeps its specialized path: care, refunded, no other model."""
    _vault_bound(ReflectingVaultClient(reflect_error=CreekVaultCareEscalationError()))
    writer = await _writer(async_client, db_session, "boundary_escalation")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is not None
    assert body["marginalia"] == []
    assert body["remaining_messages"] == get_monthly_cap()
    assert sink.calls == []


# --- standalone detection -------------------------------------------------------


@pytest.mark.asyncio
async def test_standalone_detect_under_vault_boundary_is_unchecked_and_silent(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``checked: false`` before any candidate is even read, and no app-provider dial."""
    _vault_bound(ReflectingVaultClient())
    writer = await _writer(async_client, db_session, "boundary_detect")

    async def _must_not_read(*_args: object, **_kwargs: object) -> object:
        msg = "a vault-bound detect read detection candidates"
        raise AssertionError(msg)

    monkeypatch.setattr(journal_router, "_detection_inputs", _must_not_read)
    sink = _install_sink(monkeypatch)

    resp = await _detect(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json() == {"items": [], "checked": False}
    suggestions = (
        await db_session.execute(select(func.count()).select_from(CompletionSuggestion))
    ).scalar_one()
    assert suggestions == 0
    assert sink.calls == []


# --- a BYOK key is not consent --------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["resonance", "detect"])
async def test_byok_header_does_not_authorize_fallback_under_vault_boundary(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    route: str,
) -> None:
    """The client attaches a stored key to every request; it pays for calls, it permits none."""
    _vault_bound(ReflectingVaultClient(reflect_result=empty_reflection()))
    writer = await _writer(async_client, db_session, f"boundary_byok_{route}")
    sink = _install_sink(monkeypatch)

    if route == "resonance":
        resp = await _resonance(async_client, writer, byok=True)
        assert resp.json()["marginalia"] == []
    else:
        resp = await _detect(async_client, writer, byok=True)
        assert resp.json() == {"items": [], "checked": False}

    assert resp.status_code == HTTPStatus.OK
    assert sink.calls == []


# --- the guard: with no vault, nothing changed ---------------------------------


@pytest.mark.asyncio
async def test_no_vault_still_uses_app_provider(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No vault, no override: the app provider answers notes and detection, as before.

    Also the proof the sink is live: the same recorder every vault-bound case
    asserts empty records these calls.
    """
    writer = await _writer(async_client, db_session, "boundary_app_provider")
    sink = _install_sink(monkeypatch)

    resp = await _resonance(async_client, writer)

    assert resp.status_code == HTTPStatus.OK
    assert [note["note"] for note in resp.json()["marginalia"]] == [_CLOUD_NOTE]
    assert len(sink.calls) == _APP_PROVIDER_RESONANCE_CALLS

    detect = await _detect(async_client, writer)

    assert detect.status_code == HTTPStatus.OK
    assert detect.json()["checked"] is True
    assert len(sink.calls) == _APP_PROVIDER_RESONANCE_CALLS + _APP_PROVIDER_DETECT_CALLS


@pytest.mark.asyncio
async def test_a_distress_entry_with_no_vault_still_gets_the_app_provider_and_care(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The vault-bound care-only branch does not reach a writer with no vault."""
    headers = await _signup(async_client, "boundary_app_distress")
    entry_id = await _create_entry(async_client, headers, _DISTRESS_BODY)
    sink = _install_sink(monkeypatch)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["care"] is not None
    assert sink.calls


# --- what the operator sees -----------------------------------------------------


def _record_text(record: logging.LogRecord) -> str:
    """Everything a log record carries, message and extras, as one string."""
    return " ".join(str(value) for value in (record.getMessage(), *record.__dict__.values()))


@pytest.mark.asyncio
async def test_fail_closed_log_lines_are_content_free(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The refusal is countable by a closed-vocabulary reason, and carries no writing or key."""
    _vault_bound(ReflectingVaultClient(available=False))
    writer = await _writer(async_client, db_session, "boundary_logs")
    _install_sink(monkeypatch)
    caplog.set_level(logging.DEBUG)

    resp = await _resonance(async_client, writer, byok=True)

    assert resp.status_code == HTTPStatus.SERVICE_UNAVAILABLE
    refusals = [r for r in caplog.records if r.getMessage() == REFLECTION_SOURCE_UNAVAILABLE]
    assert len(refusals) == 1
    assert getattr(refusals[0], "reason", None) == VaultSourceUnavailableReason.UNAVAILABLE.value
    assert getattr(refusals[0], "entry_id", None) == writer.entry_id
    for record in caplog.records:
        text = _record_text(record)
        assert _BODY not in text
        assert _QUOTE not in text
        assert _BYOK_KEY not in text
