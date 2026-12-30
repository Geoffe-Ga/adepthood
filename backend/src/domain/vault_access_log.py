"""Who read a vault, as the vault's own access log records it (contract 0.53/0.54, #3886).

Creek-Vault#2210 keeps a second, content-free log beside its MCP audit chain and
serves it on ``GET /v1/access-log``: one row per audited call, holding only
``seq``, ``at``, ``consumer``, ``tool``, ``outcome``, ``returns_content``,
``on_behalf_of`` and ``prev`` -- the SHA-256 of the previous row's canonical
JSON. Contract 0.54 (Creek-Vault#2213) adds ``operator_reason`` to a row written
under an operator grant, and to no other row.

This module holds what a parsed answer becomes and the chain arithmetic that
re-checks it. The arithmetic is Creek's, byte for byte: :func:`canonical_line`
is sorted keys, no whitespace and ASCII escapes, and a row that carries no
``operator_reason`` omits the key rather than spelling it ``null``, exactly as
the producer writes and hashes it. Re-checking the chain here is what lets the
app's append-only copy, and the writer's own device, notice a history that was
rewritten after they were shown it.

A leaf: it imports nothing from the rest of the application, so the wire
parser, the ingest and :mod:`domain.creek_vault` can all depend on it.
"""

from __future__ import annotations

import enum
import hashlib
import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Final, Protocol

#: The minor that publishes ``GET /v1/access-log`` and the on-behalf-of header.
ACCESS_LOG_SINCE_MINOR: Final = "0.53"

#: The minor whose access-log rows may carry ``operator_reason`` (#2213).
OPERATOR_GRANT_SINCE_MINOR: Final = "0.54"

#: The most rows one page carries; Creek clamps a larger ``limit`` to it.
ACCESS_LOG_MAX_LIMIT: Final = 500

#: ``prev`` of the first row, and the hash of an empty log's head.
GENESIS_HASH: Final = "0" * 64

#: How ``at`` is spelled on the wire and so in the hashed line: UTC, whole seconds.
ACCESS_AT_FORMAT: Final = "%Y-%m-%dT%H:%M:%SZ"

#: The ``consumer`` prefix every operator grant is audited under (contract 0.54).
OPERATOR_GRANT_CONSUMER_PREFIX: Final = "operator-grant:"

#: The ``on_behalf_of`` every call the app makes outside a writer's request carries.
BACKGROUND_ON_BEHALF_OF: Final = "background"

#: The published ``on_behalf_of`` pattern, for the header and the stored column.
ON_BEHALF_OF_PATTERN: Final = "^[A-Za-z0-9_-]{1,128}$"

#: The width of an ``on_behalf_of`` value, at most.
ON_BEHALF_OF_MAX_LENGTH: Final = 128

#: The published bounds on ``consumer`` and ``tool``.
ACCESS_CONSUMER_MAX_LENGTH: Final = 256
ACCESS_TOOL_MAX_LENGTH: Final = 128

#: The width of a hex SHA-256.
ACCESS_HASH_LENGTH: Final = 64


class VaultAccessOutcome(enum.StrEnum):
    """How an audited call ended, as far as the vault records it (closed, Creek's spelling)."""

    ADMITTED = "admitted"
    REFUSED = "refused"
    ACCEPTED = "accepted"
    COMPLETED = "completed"


class VaultOperatorReason(enum.StrEnum):
    """Why an operator grant was opened: Creek's closed ``AccessLogOperatorReason``."""

    OWNER_REQUESTED_SUPPORT = "owner_requested_support"
    SECURITY_INCIDENT = "security_incident"
    OWNER_DATA_RECOVERY = "owner_data_recovery"


@dataclass(frozen=True)
class VaultAccessRow:
    """One audited call, in the published fields and no others."""

    seq: int
    at: datetime
    consumer: str
    tool: str
    outcome: VaultAccessOutcome
    returns_content: bool
    on_behalf_of: str | None
    prev: str
    operator_reason: VaultOperatorReason | None = None


@dataclass(frozen=True)
class VaultAccessHead:
    """The chain head: the last row's ``seq`` and the SHA-256 of its line."""

    seq: int
    hash: str

    @classmethod
    def genesis(cls) -> VaultAccessHead:
        """The head of a log with no rows."""
        return cls(seq=0, hash=GENESIS_HASH)


@dataclass(frozen=True)
class VaultAccessPage:
    """One page of rows after a cursor, in ``seq`` order, and the head of the whole log."""

    rows: tuple[VaultAccessRow, ...]
    head: VaultAccessHead


def spell_at(at: datetime) -> str:
    """``at`` as the wire and the hashed line spell it: UTC, whole seconds, ``Z``."""
    return at.astimezone(UTC).strftime(ACCESS_AT_FORMAT)


def canonical_fields(row: VaultAccessRow) -> dict[str, object]:
    """The row's fields as Creek hashes them: ``operator_reason`` only when present."""
    fields: dict[str, object] = {
        "seq": row.seq,
        "at": spell_at(row.at),
        "consumer": row.consumer,
        "tool": row.tool,
        "outcome": row.outcome.value,
        "returns_content": row.returns_content,
        "on_behalf_of": row.on_behalf_of,
        "prev": row.prev,
    }
    if row.operator_reason is not None:
        fields["operator_reason"] = row.operator_reason.value
    return fields


def canonical_line(row: VaultAccessRow) -> str:
    """The one spelling of ``row`` that Creek writes and hashes."""
    return json.dumps(
        canonical_fields(row), sort_keys=True, separators=(",", ":"), ensure_ascii=True
    )


def row_hash(row: VaultAccessRow) -> str:
    """The hex SHA-256 of ``row``'s canonical line: the next row's ``prev``."""
    return hashlib.sha256(canonical_line(row).encode("ascii")).hexdigest()


def chain_extends(head: VaultAccessHead, rows: Sequence[VaultAccessRow]) -> bool:
    """Whether ``rows`` continue the chain whose last row is ``head``, with no gap.

    Each row must take the next ``seq`` and name its predecessor's hash as
    ``prev``; the first row's predecessor is ``head``. A deleted row shows as a
    skipped ``seq`` even when every later hash was recomputed, and a rewritten
    row as a successor whose ``prev`` no longer matches.
    """
    seq, expected = head.seq, head.hash
    for row in rows:
        if row.seq != seq + 1 or row.prev != expected:
            return False
        seq, expected = row.seq, row_hash(row)
    return True


def is_operator_grant(consumer: str) -> bool:
    """Whether a row was written under an operator grant (``operator-grant:<id>``)."""
    return consumer.startswith(OPERATOR_GRANT_CONSUMER_PREFIX)


class CreekVaultAccessLogClient(Protocol):
    """The client surface the access-log ingest needs: one paged read (0.53, #3886).

    The read alone, without the handshake surface of
    :class:`~domain.creek_vault.CreekVaultClient`, so this leaf need not import
    it; :class:`~domain.creek_vault.CreekVaultPipelineClient` carries both.
    """

    async def access_log(self, after: int, limit: int, /) -> VaultAccessPage:
        """Read up to ``limit`` rows whose ``seq`` is greater than ``after``, and the head.

        Read-only and content-free. Fails as the vault's other reads do; a vault
        that does not advertise ``access-log`` at 0.53 raises
        ``CreekCapabilityUnsupportedError`` before any request is built.

        Raises:
            ValueError: When ``after`` or ``limit`` is outside the published bounds.
        """
