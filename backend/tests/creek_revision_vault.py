"""A Creek ``/v1`` journal double that honours contract 0.52's revisions as Creek does (#3917).

Served through :class:`httpx.MockTransport` to the real
:class:`~services.creek_vault_client.HttpCreekVaultClient`, so the wire the
adapter speaks -- the declared minor, the body's ``revision``, the ``DELETE``'s
``?revision=N`` -- is what is judged. Faithful to the merged Creek
implementation (Creek-Vault#2246, ``creek_mcp/httpapi/journal.py`` and
``creek_mcp/journal_revisions.py``):

- A ``PUT``, once received, is applied when the journal mutation lock frees,
  whether or not its caller is still waiting (``write_off_loop`` runs with
  ``abandon_on_cancel=False``), and that lock grants no order between waiters.
  Here a ``PUT`` waits for :attr:`RevisionedCreek.lock_free`; a ``DELETE`` takes
  the lock at once, so it can overtake a queued ``PUT``.
- Under the lock, a revisioned ``PUT`` at or below the entry's last applied
  revision or its tombstone is refused ``409 stale_revision`` and writes
  nothing; an unrevisioned one is applied as before.
- A revisioned ``DELETE`` raises the tombstone (never lowers it) and always
  erases.
- A revision sent by a caller declaring a minor below 0.52 is refused
  ``invalid_request``.
- :attr:`RevisionedCreek.lose_answers` drops the answer to a ``PUT`` the vault
  still applies: adepthood's whole-request deadline, or a broken connection.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterable
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final

import httpx

from services.creek_vault_client import HttpCreekVaultClient

FIXTURE: Final = Path(__file__).parent / "fixtures" / "creek_journal_revisions_v052"
VAULT_URL: Final = "https://revision-vault.example.test"
_API_KEY: Final = "revision-vault-key"  # pragma: allowlist secret
CONTRACT_HEADER: Final = "X-Creek-Contract-Version"
_CEILING_HEADER: Final = "X-Creek-Tier-Ceiling"
_JOURNAL_PREFIX: Final = "/v1/journal-entries/"
#: The minor that published revisions, as ``(major, minor)``.
_REVISION_MINOR: Final = (0, 52)
_STALE_MESSAGE: Final = "this entry has already been written or withdrawn at this revision or later"


def capabilities(*, minors: Iterable[str] | None = None, flag: bool = True) -> dict[str, Any]:
    """The vendored 0.52 handshake, optionally listing other minors or without the flag."""
    loaded: dict[str, Any] = json.loads(
        (FIXTURE / "examples" / "capabilities" / "success.json").read_bytes()
    )
    if minors is not None:
        loaded["supported_contract_minors"] = list(minors)
    if not flag:
        loaded.pop("journal_revisions")
    return loaded


def _declares_revisions(request: httpx.Request) -> bool:
    """Whether the request's declared minor published revisions."""
    major, _, minor = request.headers.get(CONTRACT_HEADER, "0.0").partition(".")
    return (int(major), int(minor)) >= _REVISION_MINOR


def _error(status: HTTPStatus, code: str, message: str) -> httpx.Response:
    """One published error envelope."""
    return httpx.Response(status, json={"code": code, "message": message, "request_id": "req-t"})


class RevisionedCreek:
    """The journal half of a Creek 0.52 vault, recording every request it hears."""

    def __init__(self, handshake: dict[str, Any] | None = None) -> None:
        """Start empty, with the mutation lock free and every answer delivered."""
        self.handshake = handshake if handshake is not None else capabilities()
        self.requests: list[httpx.Request] = []
        self.stored: dict[str, str] = {}
        self.applied: dict[str, int] = {}
        self.tombstones: dict[str, int] = {}
        self.refused: list[tuple[str, int]] = []
        self.lock_free = asyncio.Event()
        self.lock_free.set()
        self.lose_answers = False
        self._applying: set[asyncio.Task[httpx.Response]] = set()
        self.http = httpx.AsyncClient(transport=httpx.MockTransport(self))

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        """Route one request the adapter sent."""
        self.requests.append(request)
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=self.handshake)
        external_id = request.url.path.removeprefix(_JOURNAL_PREFIX)
        if request.method == "DELETE":
            return self._withdraw(request, external_id)
        return await self._upsert(request, external_id)

    async def _upsert(self, request: httpx.Request, external_id: str) -> httpx.Response:
        """Queue the write on the mutation lock; answer once applied, or lose the answer."""
        body: dict[str, Any] = json.loads(request.content)
        if "revision" in body and not _declares_revisions(request):
            return _error(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request", "invalid request")
        ceiling = request.headers[_CEILING_HEADER]
        applying = asyncio.ensure_future(self._apply(external_id, body, ceiling))
        self._applying.add(applying)
        if self.lose_answers:
            raise httpx.ReadTimeout("the answer was lost", request=request)
        return await asyncio.shield(applying)

    async def _apply(self, external_id: str, body: dict[str, Any], ceiling: str) -> httpx.Response:
        """Under the lock: refuse a stale revision, else store the body."""
        await self.lock_free.wait()
        revision = body.get("revision")
        if revision is not None and not self._admits(external_id, int(revision)):
            self.refused.append((external_id, int(revision)))
            return _error(HTTPStatus.CONFLICT, "stale_revision", _STALE_MESSAGE)
        action = "updated" if external_id in self.stored else "created"
        self.stored[external_id] = str(body["content"])
        if revision is not None:
            self.applied[external_id] = int(revision)
        return httpx.Response(
            HTTPStatus.OK,
            json={
                "action": action,
                "external_id": external_id,
                "fragment_id": f"frag-{external_id}-{len(self.requests)}",
                "status": "ok",
                "tier": body["tier"],
                "tier_ceiling": ceiling,
            },
        )

    def _admits(self, external_id: str, revision: int) -> bool:
        """Whether ``revision`` is above both the last applied revision and the tombstone."""
        marks = (self.applied.get(external_id), self.tombstones.get(external_id))
        return all(mark is None or revision > mark for mark in marks)

    def _withdraw(self, request: httpx.Request, external_id: str) -> httpx.Response:
        """Take the lock at once: raise the tombstone, then erase."""
        values = request.url.params.get_list("revision")
        if values and not _declares_revisions(request):
            return _error(HTTPStatus.UNPROCESSABLE_ENTITY, "invalid_request", "invalid request")
        if values:
            revision = int(values[0])
            self.tombstones[external_id] = max(self.tombstones.get(external_id, 0), revision)
        self.stored.pop(external_id, None)
        return httpx.Response(
            HTTPStatus.OK,
            json={
                "action": "withdrawn",
                "status": "ok",
                "tier_ceiling": request.headers[_CEILING_HEADER],
            },
        )

    async def settled(self) -> None:
        """Wait until every received ``PUT`` has been applied or refused."""
        await asyncio.gather(*self._applying, return_exceptions=True)

    def journal_requests(self, method: str) -> list[httpx.Request]:
        """Every journal request of ``method``, in arrival order."""
        return [
            request
            for request in self.requests
            if request.method == method and request.url.path.startswith(_JOURNAL_PREFIX)
        ]

    def put_revisions(self) -> list[int | None]:
        """The ``revision`` each ``PUT`` carried, ``None`` where it carried none."""
        return [
            json.loads(request.content).get("revision") for request in self.journal_requests("PUT")
        ]

    def delete_revisions(self) -> list[int | None]:
        """The ``?revision`` each ``DELETE`` carried, ``None`` where it carried none."""
        revisions: list[int | None] = []
        for request in self.journal_requests("DELETE"):
            raw = request.url.params.get("revision")
            revisions.append(None if raw is None else int(raw))
        return revisions

    def client(self) -> HttpCreekVaultClient:
        """A real adapter dialling this double."""
        return HttpCreekVaultClient(VAULT_URL, _API_KEY, http_client=self.http, managed=True)

    async def aclose(self) -> None:
        """Let every queued write finish, then close the transport."""
        self.lock_free.set()
        await self.settled()
        await self.http.aclose()
