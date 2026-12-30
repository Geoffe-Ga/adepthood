"""A Creek ``/v1`` upload double that honours contract 0.57's ``if_exists`` as Creek does (#3869).

Served through :class:`httpx.MockTransport` to the real
:class:`~services.creek_vault_client.HttpCreekVaultClient`, so the wire the
adapter speaks -- the declared minor and the body's ``if_exists`` -- is what is
judged. Faithful to the merged Creek implementation (Creek-Vault#2308, merged as
#2315, ``creek_mcp/tools/upload.py`` and ``creek_mcp/httpapi/upload.py``):

- An upload is staged under its ``external_id``. A first upload answers
  ``created``, identical bytes ``unchanged``, and different bytes ``updated``,
  replacing the staged document -- unless the body says ``if_exists:
  "refuse"``, which answers ``409 document_exists`` and writes nothing.
- "Different" is decided on the decoded bytes against those staged for the id.
- ``if_exists`` sent by a caller declaring a minor below 0.57, either value, is
  refused ``422 invalid_request``.

The handshake is the vendored 0.58 one, narrowed by default to the two
capabilities an upload needs, so a stored document drives no pipeline pass the
double would have to answer.
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Iterable
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx

from services.creek_vault_client import HttpCreekVaultClient

FIXTURE: Final = Path(__file__).parent / "fixtures" / "creek_upload_if_exists_v058"
VAULT_URL: Final = "https://if-exists-vault.example.test"
_API_KEY: Final = "if-exists-vault-key"  # pragma: allowlist secret
CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
UPLOADS_PATH: Final = "/v1/uploads"
#: The minor that published ``if_exists``, as ``(major, minor)``.
_IF_EXISTS_MINOR: Final = (0, 57)
#: Creek's constant ``document_exists`` message (``ERROR_MESSAGES``).
_EXISTS_MESSAGE: Final = "a different document is already held under this upload id"
#: The capabilities a narrowed handshake keeps.
_UPLOAD_ONLY: Final = ("capabilities", "upload")
_FRAGMENT_DIGEST_CHARS: Final = 12


def capabilities(
    *, minors: Iterable[str] | None = None, names: Iterable[str] | None = _UPLOAD_ONLY
) -> dict[str, Any]:
    """The vendored 0.58 handshake, optionally listing other minors or capabilities.

    ``names=None`` keeps every capability the vendored document lists.
    """
    loaded: dict[str, Any] = json.loads(
        (FIXTURE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    if minors is not None:
        loaded["supported_contract_minors"] = list(minors)
    if names is not None:
        loaded["capabilities"] = list(names)
    return loaded


def _declares_if_exists(request: httpx.Request) -> bool:
    """Whether the request's declared minor published ``if_exists``."""
    major, _, minor = request.headers.get(CONTRACT_HEADER, "0.0").partition(".")
    return (int(major), int(minor)) >= _IF_EXISTS_MINOR


def _error(status: HTTPStatus, code: str, message: str) -> httpx.Response:
    """One published error envelope."""
    return httpx.Response(status, json={"code": code, "message": message, "request_id": "req-t"})


def fragment_id_for(external_id: str) -> str:
    """The fragment id this double files ``external_id`` under: stable per id."""
    digest = hashlib.sha256(external_id.encode()).hexdigest()[:_FRAGMENT_DIGEST_CHARS]
    return f"frag-{digest}"


class IfExistsCreek:
    """The upload half of a Creek 0.57 vault, recording every request it hears."""

    def __init__(self, handshake: dict[str, Any] | None = None) -> None:
        """Start with nothing staged."""
        self.handshake = handshake if handshake is not None else capabilities()
        self.requests: list[httpx.Request] = []
        self.staged: dict[str, bytes] = {}
        self.refused: list[str] = []
        #: When set, every upload to any other id is refused busy, as a pass holding
        #: Creek's content lock would refuse it.
        self.busy_unless: str | None = None
        self.http = httpx.AsyncClient(transport=httpx.MockTransport(self))

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Route one request the adapter sent."""
        self.requests.append(request)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.handshake)
        if request.url.path == UPLOADS_PATH and request.method == "POST":
            return self._upload(request)
        return _error(HTTPStatus.NOT_FOUND, "not_found", "not found")

    def _upload(self, request: httpx.Request) -> httpx.Response:
        """Stage the document, or refuse it as Creek 0.57 would."""
        body: dict[str, Any] = json.loads(request.content)
        if_exists = body.get("if_exists")
        if "if_exists" in body and not _declares_if_exists(request):
            return _error(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request", "invalid request")
        if if_exists not in {None, "replace", "refuse"}:
            return _error(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request", "invalid request")
        external_id = str(body["external_id"])
        if self.busy_unless is not None and external_id != self.busy_unless:
            return _error(HTTPStatus.SERVICE_UNAVAILABLE, "temporarily_unavailable", "busy")
        content = base64.b64decode(body["content_base64"])
        held = self.staged.get(external_id)
        if held is None:
            action = "created"
        elif held == content:
            action = "unchanged"
        elif if_exists == "refuse":
            self.refused.append(external_id)
            return _error(HTTPStatus.CONFLICT, "document_exists", _EXISTS_MESSAGE)
        else:
            action = "updated"
        self.staged[external_id] = content
        fragment = fragment_id_for(external_id)
        return httpx.Response(
            HTTPStatus.OK,
            json={
                "action": action,
                "affected_fragment_ids": [fragment],
                "external_id": external_id,
                "fragment_id": fragment,
                "source_type": "document",
                "status": "ok",
                "tier_ceiling": body["tier"],
            },
        )

    def uploads(self) -> list[httpx.Request]:
        """Every upload request the adapter sent, in order."""
        return [r for r in self.requests if r.url.path == UPLOADS_PATH]

    def client(self) -> HttpCreekVaultClient:
        """A real adapter dialling this double."""
        return HttpCreekVaultClient(VAULT_URL, _API_KEY, http_client=self.http)

    async def aclose(self) -> None:
        """Close the shared HTTP client."""
        await self.http.aclose()
