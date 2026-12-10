"""No route under ``/admin`` can hand an operator a writer's prose (#3889).

The admin role is the operator's everyday role (epic #3885: least privilege),
so it must not be a way to read writing. Nothing in the admin routers says so
by construction -- the surface grows a route at a time -- so this file walks
the application's own routing table and holds every ``/admin`` route to it:

* **Declared shape.** Every admin route declares a ``response_model``. A route
  that returns a raw ``Response`` has no shape to check, so it is refused.
* **No prose field.** Walked recursively through unions, lists, mappings and
  nested models, no response model has a field named on :data:`DENIED_FIELDS`,
  or one whose model is a table with an ``EncryptedString`` column.
* **No reading, no dialling.** Driven for real against seeded writing -- a
  live and a long-deleted journal entry, a feedback report, stage progress --
  no admin route decrypts a column (``services.journal_encryption.decrypt``,
  spied, which every encrypted column read goes through) or sends a request
  (``httpx.AsyncHTTPTransport``, spied, which every vault client dials by).

**The one exception** is feedback triage (:data:`ALLOWLIST`): a feedback report
is text a writer sends to the operator on purpose, and reading it is what the
inbox is for. It is exempt by route, with that reason, and nowhere else.

The break-glass access this epic adds keeps its note for the owner alone:
``note`` is on the deny list, so it can never become an admin response field
without an allowlisted reason in the same change.

A new admin route fails :func:`test_every_admin_route_is_driven_or_allowlisted`
until it is driven here, so it cannot reach production without the read and
dial checks having run over it.
"""

from __future__ import annotations

import types
import typing
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Any, Final

import httpx
import pytest
from fastapi.routing import APIRoute
from httpx import AsyncClient
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import SQLModel, select
from starlette.responses import Response

from domain.vault_access_log import VaultOperatorReason
from models.journal_entry import JournalEntry
from models.stage_progress import StageProgress
from services import journal_encryption
from services.email import RecordingEmailSender
from services.oauth_authorization import OAUTH_ISSUER_ENV_VAR
from services.vault_operator_grants import GrantMailer, GrantRequest, start_grant
from tests.helpers import oauth as oauth_flow
from tests.helpers.feedback_triage import make_account, seed_report
from tests.helpers.openapi_errors import route_index

_ADMIN_PREFIX: Final = "/admin"

#: Field names that carry prose -- a writer's words or text derived from them --
#: and may never be an admin response field outside :data:`ALLOWLIST`.
DENIED_FIELDS: Final = frozenset(
    {"message", "body", "text", "content", "title", "prose", "excerpt", "quote", "note"}
)

_FEEDBACK_REASON: Final = (
    "feedback triage: a report is text the writer sent the operator on purpose, "
    "and reading it is what the inbox is for"
)

#: The admin routes exempt from every check here, each with why. Short on purpose.
ALLOWLIST: Final[dict[tuple[str, str], str]] = {
    ("GET", "/admin/feedback"): _FEEDBACK_REASON,
    ("GET", "/admin/feedback/{public_id}"): _FEEDBACK_REASON,
    ("POST", "/admin/feedback/{public_id}/actions"): _FEEDBACK_REASON,
    ("POST", "/admin/feedback/{public_id}/draft"): _FEEDBACK_REASON,
}

#: Writing seeded before the admin routes are driven, so a route that reads it shows.
_JOURNAL_PROSE: Final = "SENTINEL-JOURNAL-PROSE the river and the long walk home"
_DELETED_PROSE: Final = "SENTINEL-DELETED-PROSE a page I took back"
#: Older than any purge window, so the journal purge has a row to act on.
_LONG_AGO: Final = timedelta(days=4000)
#: A stage with a gap below it, so the progress repair has something to repair.
_STAGE: Final = 3


def admin_routes() -> list[APIRoute]:
    """Every mounted route under ``/admin``, once each."""
    found = {id(route): route for route in route_index().values()}
    return [route for route in found.values() if route.path.startswith(_ADMIN_PREFIX)]


def _keys(route: APIRoute) -> list[tuple[str, str]]:
    return [(method, route.path) for method in sorted(route.methods or ())]


def _is_table(model: type[BaseModel]) -> bool:
    return issubclass(model, SQLModel) and hasattr(model, "__table__")


def _encrypted_columns(model: type[BaseModel]) -> list[str]:
    table = getattr(model, "__table__", None)
    if table is None:
        return []
    return [
        column.name for column in table.columns if journal_encryption.is_encrypted_type(column.type)
    ]


@dataclass
class _Walk:
    """A walk of one response shape: the models seen and the prose found."""

    seen: set[type[BaseModel]] = field(default_factory=set)
    found: list[str] = field(default_factory=list)

    def shape(self, annotation: object, where: str) -> None:
        """Walk a type: its arguments if it is generic or a union, its fields if a model."""
        arguments = typing.get_args(annotation)
        if typing.get_origin(annotation) is not None or isinstance(annotation, types.UnionType):
            for argument in arguments:
                self.shape(argument, where)
            return
        if isinstance(annotation, type) and issubclass(annotation, BaseModel):
            self.model(annotation, where)

    def model(self, model: type[BaseModel], where: str) -> None:
        """Walk one model's fields, once."""
        if model in self.seen:
            return
        self.seen.add(model)
        here = f"{where}.{model.__name__}"
        self.found.extend(f"{here}.{name} (encrypted)" for name in _encrypted_columns(model))
        for name, info in model.model_fields.items():
            names = {name.lower(), (info.alias or name).lower()}
            if names & DENIED_FIELDS:
                self.found.append(f"{here}.{name}")
            self.shape(info.annotation, f"{here}.{name}")


def prose_fields(response_model: object) -> list[str]:
    """Every denied or encrypted field reachable from a response model."""
    walk = _Walk()
    walk.shape(response_model, "")
    return walk.found


# --- the declared shape -------------------------------------------------------


def test_the_walk_finds_the_admin_surface() -> None:
    """An empty walk would pass everything: both admin routers are found."""
    modules = {route.endpoint.__module__ for route in admin_routes()}
    assert modules == {
        "routers.admin",
        "routers.admin_feedback",
        "routers.admin_vault_operator_grants",
    }


def test_every_admin_route_declares_a_response_model() -> None:
    """A route with no declared shape could return anything, so none may lack one."""
    undeclared = [route.path for route in admin_routes() if route.response_model is None]
    assert undeclared == []


def _returns(route: APIRoute) -> list[object]:
    """The types an endpoint says it returns, unions taken apart."""
    returned = typing.get_type_hints(route.endpoint)["return"]
    return list(typing.get_args(returned)) if isinstance(returned, types.UnionType) else [returned]


def test_no_admin_route_returns_a_raw_response() -> None:
    """A ``Response`` bypasses the declared model: the shape checked would not be the one sent."""
    raw = [
        route.path
        for route in admin_routes()
        for returned in _returns(route)
        if isinstance(returned, type) and issubclass(returned, Response)
    ]
    assert raw == []


def test_admin_routes_cannot_return_prose() -> None:
    """Outside the allowlist, no admin response model has a prose field, at any depth."""
    leaks = {
        key: prose_fields(route.response_model)
        for route in admin_routes()
        for key in _keys(route)
        if key not in ALLOWLIST
    }
    assert {key: found for key, found in leaks.items() if found} == {}


def test_the_allowlist_names_only_mounted_admin_routes_each_with_a_reason() -> None:
    """A stale exemption is a hole waiting for a route to fill it."""
    mounted = {key for route in admin_routes() for key in _keys(route)}
    assert set(ALLOWLIST) <= mounted
    assert all(reason.strip() for reason in ALLOWLIST.values())


class _Entry(BaseModel):
    message: str


class _Page(BaseModel):
    items: list[_Entry]


class _Shelf(BaseModel):
    newest: _Page | None
    by_day: dict[str, list[_Page]]


@pytest.mark.parametrize(
    ("shape", "expected"),
    [
        (_Entry, ["._Entry.message"]),
        (list[_Page], ["._Page.items._Entry.message"]),
        (_Shelf, ["._Shelf.newest._Page.items._Entry.message"]),
    ],
)
def test_the_walk_catches_prose_however_deep_it_sits(shape: object, expected: list[str]) -> None:
    """The gate itself fails on a violating shape: a route returning entries would not pass."""
    assert prose_fields(shape) == expected


def test_the_walk_catches_a_table_with_an_encrypted_column() -> None:
    """A route returning a journal row is caught by its encrypted columns as well as its names."""
    found = prose_fields(JournalEntry)

    assert ".JournalEntry.message (encrypted)" in found
    assert ".JournalEntry.message" in found


# --- no reading, no dialling --------------------------------------------------


@dataclass(frozen=True)
class _Call:
    """How to drive one admin route against the seeded account."""

    method: str
    path: str
    json: dict[str, Any] | None = None
    headers: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class _Seeded:
    """What the drive needs: the target account and an entitlement to revoke."""

    target_id: int
    entitlement_id: int
    grant_id: str = "g_" + "0" * 32


def _driven(seeded: _Seeded) -> dict[tuple[str, str], _Call]:
    """One call per non-allowlisted admin route, keyed as the routing table keys it."""
    user = seeded.target_id
    return {
        ("GET", "/admin/vault-teardowns"): _Call("GET", "/admin/vault-teardowns"),
        ("GET", "/admin/serving-receipt"): _Call("GET", "/admin/serving-receipt"),
        ("GET", "/admin/usage-stats"): _Call("GET", "/admin/usage-stats"),
        ("GET", "/admin/generation-cost"): _Call("GET", "/admin/generation-cost"),
        ("GET", "/admin/stage-progress/gaps"): _Call("GET", "/admin/stage-progress/gaps"),
        ("POST", "/admin/stage-progress/{user_id}/repair"): _Call(
            "POST", f"/admin/stage-progress/{user}/repair"
        ),
        ("POST", "/admin/maintenance/energy-plans"): _Call(
            "POST", "/admin/maintenance/energy-plans"
        ),
        ("POST", "/admin/maintenance/feedback-reports"): _Call(
            "POST", "/admin/maintenance/feedback-reports"
        ),
        ("POST", "/admin/maintenance/journal-entries"): _Call(
            "POST", "/admin/maintenance/journal-entries"
        ),
        ("POST", "/admin/users/{user_id}/tokens"): _Call(
            "POST",
            f"/admin/users/{user}/tokens",
            json={"delta": 5, "reason": "support ticket 3889"},
            headers={"X-Idempotency-Key": "admin-prose-walk"},
        ),
        # Revoked before the grant below, so the grant is not refused as a duplicate.
        ("DELETE", "/admin/users/{user_id}/entitlements/{entitlement_id}"): _Call(
            "DELETE",
            f"/admin/users/{user}/entitlements/{seeded.entitlement_id}",
            json={"reason": "comp ended"},
        ),
        ("POST", "/admin/users/{user_id}/entitlements"): _Call(
            "POST",
            f"/admin/users/{user}/entitlements",
            json={"kind": "course_access", "reason": "beta cohort comp"},
        ),
        ("GET", "/admin/users/{user_id}/summary"): _Call("GET", f"/admin/users/{user}/summary"),
        ("GET", "/admin/privacy-suspensions"): _Call("GET", "/admin/privacy-suspensions"),
        ("GET", "/admin/capabilities"): _Call("GET", "/admin/capabilities"),
        # Break-glass (#3887): asking writes the note encrypted and reads none
        # back; the token is signed from the grant's lifecycle alone.
        ("POST", "/admin/vault-operator-grants"): _Call(
            "POST",
            "/admin/vault-operator-grants",
            json={"user_id": user, "reason": "security_incident", "note": "incident 3887"},
        ),
        ("POST", "/admin/vault-operator-grants/{grant_id}/token"): _Call(
            "POST", f"/admin/vault-operator-grants/{seeded.grant_id}/token"
        ),
        # The transparency report (#3999): counts by reason, read from the
        # content-free event log, with the open grant above among them.
        ("GET", "/admin/vault-operator-grants/monthly-counts"): _Call(
            "GET", f"/admin/vault-operator-grants/monthly-counts?month={_this_month()}"
        ),
    }


def _this_month() -> str:
    """The current calendar month, ``YYYY-MM``, which holds the grant the drive opens."""
    return datetime.now(UTC).strftime("%Y-%m")


_NOT_SEEDED: Final = _Seeded(target_id=1, entitlement_id=1)


def test_every_admin_route_is_driven_or_allowlisted() -> None:
    """A new admin route is driven below, or exempt with a reason, before it can merge."""
    mounted = {key for route in admin_routes() for key in _keys(route)}
    assert set(_driven(_NOT_SEEDED)) == mounted - set(ALLOWLIST)


@dataclass
class _Spies:
    """Every decrypt and every outbound request made while the spies are armed."""

    decrypted: int = 0
    dialled: list[str] = field(default_factory=list)
    armed: bool = False


@pytest.fixture
def spies(monkeypatch: pytest.MonkeyPatch) -> _Spies:
    """Spy on the one decrypt every encrypted read uses, and the transport every client dials by.

    The in-process test client speaks ASGI, never the network transport, so
    anything that reaches :class:`httpx.AsyncHTTPTransport` is a request out --
    a vault's, or anyone's. It is recorded and refused, so nothing leaves.
    """
    seen = _Spies()
    real_decrypt = journal_encryption.decrypt

    def _decrypt(value: str) -> str:
        if seen.armed:
            seen.decrypted += 1
        return real_decrypt(value)

    async def _dial(_transport: httpx.AsyncHTTPTransport, request: httpx.Request) -> httpx.Response:
        seen.dialled.append(str(request.url.host))
        msg = "an admin route tried to reach the network"
        raise httpx.ConnectError(msg, request=request)

    monkeypatch.setattr(journal_encryption, "decrypt", _decrypt)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", _dial)
    return seen


async def _seed_writing(session: AsyncSession, user_id: int) -> None:
    """A live entry, a long-deleted one, a feedback report long past retention, and progress."""
    session.add(StageProgress(user_id=user_id, current_stage=_STAGE, completed_stages=[1]))
    session.add(JournalEntry(sender="user", user_id=user_id, message=_JOURNAL_PROSE))
    session.add(
        JournalEntry(
            sender="user",
            user_id=user_id,
            message=_DELETED_PROSE,
            deleted_at=datetime.now(UTC) - _LONG_AGO,
        )
    )
    await session.commit()
    await seed_report(session, user_id, created_at=datetime.now(UTC) - _LONG_AGO)


async def _granted(client: AsyncClient, headers: dict[str, str], user_id: int) -> int:
    response = await client.post(
        f"/admin/users/{user_id}/entitlements",
        json={"kind": "course_access", "reason": "to revoke"},
        headers=headers,
    )
    assert response.status_code == HTTPStatus.CREATED, response.text
    entitlement_id = response.json()["id"]
    assert isinstance(entitlement_id, int)
    return entitlement_id


async def _open_grant(session: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> str:
    """An open operator grant on a second writer's vault, with signing configured; its id."""
    oauth_flow.install_signing_keys(monkeypatch)
    monkeypatch.setenv(OAUTH_ISSUER_ENV_VAR, "https://issuer.example")
    grantee = await make_account(session, "grantee@example.com")
    await oauth_flow.connect_vault(session, grantee.user_id, "admin-prose-grantee")
    await session.commit()
    view = await start_grant(
        session,
        GrantRequest(
            user_id=grantee.user_id,
            reason=VaultOperatorReason.SECURITY_INCIDENT,
            hours=2,
            requester_id=grantee.user_id,
        ),
        now=datetime.now(UTC),
        mailer=GrantMailer(sender=RecordingEmailSender()),
    )
    return view.grant_id


@pytest.mark.asyncio
async def test_no_admin_route_decrypts_writing_or_dials_a_vault(
    async_client: AsyncClient,
    db_session: AsyncSession,
    spies: _Spies,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every non-exempt admin route, driven over seeded writing: no decrypt, no request out."""
    admin = await make_account(db_session, "operator@example.com", admin=True)
    target = await make_account(db_session, "writer@example.com")
    await _seed_writing(db_session, target.user_id)
    await oauth_flow.connect_vault(db_session, target.user_id, "admin-prose-target")
    grant_id = await _open_grant(db_session, monkeypatch)
    seeded = _Seeded(
        target.user_id, await _granted(async_client, admin.headers, target.user_id), grant_id
    )

    spies.armed = True
    answered: dict[tuple[str, str], int] = {}
    for key, call in _driven(seeded).items():
        response = await async_client.request(
            call.method, call.path, json=call.json, headers={**admin.headers, **call.headers}
        )
        answered[key] = response.status_code
        assert _JOURNAL_PROSE not in response.text
        assert _DELETED_PROSE not in response.text
    spies.armed = False

    assert {key: code for key, code in answered.items() if code >= HTTPStatus.BAD_REQUEST} == {}
    assert spies.decrypted == 0
    assert spies.dialled == []


@pytest.mark.asyncio
async def test_both_spies_see_what_they_guard(db_session: AsyncSession, spies: _Spies) -> None:
    """Both spies are on the path they guard, so a zero above means nothing happened."""
    target = await make_account(db_session, "reader@example.com")
    await _seed_writing(db_session, target.user_id)
    db_session.expunge_all()

    spies.armed = True
    entries = (await db_session.execute(select(JournalEntry))).scalars().all()
    spies.armed = False

    with pytest.raises(httpx.ConnectError):
        async with httpx.AsyncClient() as client:
            await client.get("https://vault.example.test/v1/capabilities")

    assert entries
    assert spies.decrypted > 0
    assert spies.dialled == ["vault.example.test"]
