"""A Creek 0.58 vault double that takes lone uploads and bundles (#3884).

Served through ``httpx.MockTransport`` to the real
:class:`~services.creek_vault_client.HttpCreekVaultClient`, so a route test
crosses the adapter, the wire module and the handshake exactly as production
does. It answers the published capability document from the vendored 0.58
snapshot, records every upload and bundle it is sent, and answers each bundle
member by member from a script keyed on the member's position.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx

from dependencies.creek_vault import get_creek_vault_client
from main import app
from services.creek_vault_client import HttpCreekVaultClient

_ROOT: Final = Path(__file__).parent / "fixtures" / "creek_upload_bundle_v058"
_VAULT_URL: Final = "https://vault.example.test"
_API_KEY: Final = "bundle-vault-test-key"  # pragma: allowlist secret
_PINNED_MINOR: Final = "0.22"
_BUNDLE_MINOR: Final = "0.58"
_UPLOAD_PATH: Final = "/v1/uploads"
BUNDLE_PATH: Final = "/v1/upload-bundles"
_NOT_SERVED: Final = {"code": "not_found", "message": "not served here", "request_id": "r"}


def _capabilities(*, bundles: bool) -> dict[str, Any]:
    """The published 0.58 capability document, with or without bundles."""
    document: dict[str, Any] = json.loads(
        (_ROOT / "examples" / "capabilities" / "success.json").read_bytes()
    )
    names = [name for name in document["capabilities"] if bundles or name != "upload-bundle"]
    minors = [_BUNDLE_MINOR, _PINNED_MINOR] if bundles else [_PINNED_MINOR]
    return document | {"capabilities": names, "supported_contract_minors": minors}


def fragment_for(external_id: str) -> str:
    """The fragment id this double files one external id under."""
    return f"frag-{external_id[-12:]}"


@dataclass
class BundleVault:
    """A vault answering its handshake, lone uploads, and bundles as scripted.

    ``refusals`` maps a member's position to the code it is refused with, and
    ``deferred`` names the positions the bundle's budget never reached; every
    other member is created. ``failure`` answers every bundle with one status
    and error code instead, carrying ``retry_after`` when set.
    """

    bundles: bool = True
    refusals: Mapping[int, str] = field(default_factory=dict)
    deferred: frozenset[int] = frozenset()
    failure: tuple[int, str] | None = None
    retry_after: str | None = None
    upload_ids: list[str] = field(default_factory=list)
    bundle_bodies: list[dict[str, Any]] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer one request the adapter sent."""
        path = request.url.path
        if path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=_capabilities(bundles=self.bundles))
        body: dict[str, Any] = json.loads(request.content or b"{}")
        if path == _UPLOAD_PATH:
            return self._upload(body)
        if path != BUNDLE_PATH:
            return httpx.Response(HTTPStatus.NOT_FOUND, json=_NOT_SERVED)
        self.bundle_bodies.append(body)
        if self.failure is not None:
            status, code = self.failure
            headers = {} if self.retry_after is None else {"Retry-After": self.retry_after}
            envelope = {"code": code, "message": "scripted", "request_id": "req-bundle"}
            return httpx.Response(status, json=envelope, headers=headers)
        rows = [self._row(index, member) for index, member in enumerate(body["members"])]
        return httpx.Response(
            HTTPStatus.OK, json={"status": "ok", "tier_ceiling": body["tier"], "members": rows}
        )

    def _upload(self, body: Mapping[str, Any]) -> httpx.Response:
        """File one lone upload under its external id."""
        external_id = str(body["external_id"])
        self.upload_ids.append(external_id)
        fragment = fragment_for(external_id)
        return httpx.Response(
            HTTPStatus.OK,
            json={
                "status": "ok",
                "tier_ceiling": body["tier"],
                "action": "created",
                "external_id": external_id,
                "fragment_id": fragment,
                "affected_fragment_ids": [fragment],
                "source_type": "document",
            },
        )

    def _row(self, index: int, member: Mapping[str, str]) -> dict[str, Any]:
        """One member's scripted row, echoing its declared path and id."""
        row: dict[str, Any] = {"path": member["path"], "external_id": member["external_id"]}
        if index in self.deferred:
            return row | {"outcome": "deferred"}
        if index in self.refusals:
            return row | {"outcome": "refused", "code": self.refusals[index]}
        fragment = fragment_for(member["external_id"])
        return row | {
            "outcome": "created",
            "fragment_id": fragment,
            "affected_fragment_ids": [fragment],
        }

    def bundle_ids(self) -> list[str]:
        """Every member id sent in any bundle, in order."""
        return [m["external_id"] for body in self.bundle_bodies for m in body["members"]]


@asynccontextmanager
async def serving(
    vault: Callable[[httpx.Request], httpx.Response], *, managed: bool = True
) -> AsyncIterator[None]:
    """Make every request in the block reach ``vault`` through the real adapter."""
    async with httpx.AsyncClient(transport=httpx.MockTransport(vault)) as http:
        client = HttpCreekVaultClient(
            _VAULT_URL, _API_KEY, http_client=http, managed=managed, pin_destination=False
        )
        app.dependency_overrides[get_creek_vault_client] = lambda: client
        try:
            yield
        finally:
            app.dependency_overrides.pop(get_creek_vault_client, None)
