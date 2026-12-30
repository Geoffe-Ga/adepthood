"""A scripted Creek that serves ``GET /v1/access-log``, behind the real adapter (#3886, #4151).

Its log is a chain built with the producer's own arithmetic, and it records
every request that reaches it, so a test can say an idle vault heard nothing.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final
from urllib.parse import parse_qs

import httpx
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from domain.creek_vault import CreekVaultPipelineClient
from domain.vault_access_log import (
    GENESIS_HASH,
    VaultAccessOutcome,
    VaultAccessRow,
    canonical_fields,
    row_hash,
)
from services.creek_vault_client import HttpCreekVaultClient
from services.vault_access_ingest import ResolveClient

ACCESS_LOG_VAULT_URL: Final = "https://access.vaults.example"
ACCESS_LOG_VAULT_KEY: Final = "access-log-vault-key-0123456789"  # pragma: allowlist secret
_START: Final = datetime(2026, 11, 30, 9, 0, tzinfo=UTC)
_MINORS: Final = ["0.54", "0.53", "0.22"]
_CAPABILITIES: Final = (
    Path(__file__).parents[1]
    / "fixtures"
    / "creek_access_log_v054"
    / "examples"
    / "capabilities"
    / "success.json"
)


def handshake_document(*, offered: bool = True) -> dict[str, Any]:
    """The vendored 0.54 capability document, with or without ``access-log``."""
    document: dict[str, Any] = json.loads(_CAPABILITIES.read_bytes())
    names = [name for name in document["capabilities"] if offered or name != "access-log"]
    return document | {"capabilities": names, "supported_contract_minors": _MINORS}


def access_chain(
    specs: list[dict[str, Any]], *, start_prev: str = GENESIS_HASH
) -> list[VaultAccessRow]:
    """Rows with consecutive ``seq`` and a correct ``prev`` chain, from field overrides."""
    rows: list[VaultAccessRow] = []
    prev = start_prev
    for index, spec in enumerate(specs, start=1):
        row = VaultAccessRow(
            seq=spec.get("seq", index),
            at=_START + timedelta(minutes=index),
            consumer=spec.get("consumer", "adepthood"),
            tool=spec.get("tool", "creek.reflect"),
            outcome=spec.get("outcome", VaultAccessOutcome.ADMITTED),
            returns_content=spec.get("returns_content", True),
            on_behalf_of=spec.get("on_behalf_of", "background"),
            prev=prev,
            operator_reason=spec.get("operator_reason"),
        )
        rows.append(row)
        prev = row_hash(row)
    return rows


class AccessLogVault:
    """A vault whose access log is ``rows``, served by cursor, behind a real handshake."""

    def __init__(self, rows: list[VaultAccessRow], *, offered: bool = True) -> None:
        """Serve ``rows`` as the whole log."""
        self.rows = rows
        self.offered = offered
        self.cursors: list[int] = []
        self.received: list[str] = []
        self.answering = True
        self.logs_handshakes = False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, or one page of the log after ``after``."""
        self.received.append(request.url.path)
        if not self.answering:
            raise httpx.ConnectError("the vault is not there")
        if request.url.path == "/v1/capabilities":
            if self.logs_handshakes:
                self.record("creek.handshake", returns_content=False)
            return httpx.Response(HTTPStatus.OK, json=handshake_document(offered=self.offered))
        query = parse_qs(request.url.query.decode())
        after, limit = int(query["after"][0]), int(query["limit"][0])
        self.cursors.append(after)
        page = [row for row in self.rows if row.seq > after][:limit]
        last = self.rows[-1] if self.rows else None
        head = (
            {"seq": 0, "hash": GENESIS_HASH}
            if last is None
            else {"seq": last.seq, "hash": row_hash(last)}
        )
        body = {"status": "ok", "rows": [canonical_fields(row) for row in page], "head": head}
        return httpx.Response(HTTPStatus.OK, json=body)

    def record(self, tool: str, *, returns_content: bool) -> None:
        """Append one call to the log, chained as Creek chains it."""
        last = self.rows[-1] if self.rows else None
        row = VaultAccessRow(
            seq=1 if last is None else last.seq + 1,
            at=_START,
            consumer="adepthood",
            tool=tool,
            outcome=VaultAccessOutcome.ADMITTED,
            returns_content=returns_content,
            on_behalf_of=None,
            prev=GENESIS_HASH if last is None else row_hash(last),
        )
        self.rows = [*self.rows, row]

    def client(self) -> CreekVaultPipelineClient:
        """A real adapter over this vault."""
        return HttpCreekVaultClient(
            ACCESS_LOG_VAULT_URL,
            ACCESS_LOG_VAULT_KEY,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(self)),
            managed=True,
        )


def factory_on(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A worker's session factory, on the engine a test's own session uses."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


def resolving(vaults: dict[int, AccessLogVault]) -> ResolveClient:
    """Resolve each account to a fresh adapter over its own scripted vault."""

    async def _resolve(_session: AsyncSession, user_id: int) -> CreekVaultPipelineClient:
        return vaults[user_id].client()

    return _resolve


@dataclass
class TickClock:
    """A clock a test moves by hand, read by every worker's contacts and ticks."""

    now: datetime = datetime(2026, 12, 24, tzinfo=UTC)

    def __call__(self) -> datetime:
        """The current reading."""
        return self.now

    def advance(self, by: timedelta) -> None:
        """Move on."""
        self.now += by
