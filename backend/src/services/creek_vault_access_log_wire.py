"""The wire half of Creek's ``access-log`` read (contracts 0.53 and 0.54, #3886).

``GET /v1/access-log?after=&limit=`` answers one page of the vault's
content-free access log -- rows in ``seq`` order after the cursor -- and the
head of the whole log (Creek-Vault#2210). Contract 0.54 (Creek-Vault#2213) adds
``operator_reason`` to a row written under an operator grant and to no other.
This module holds the request path, the static messages the adapter raises
with, and the one parser that turns an answer into
:class:`~domain.vault_access_log.VaultAccessPage`.

**Strict, and all-or-nothing**, for the reason
:mod:`services.creek_vault_activity_wire` gives: the models mirror the published
``AccessLogResponse`` field for field and forbid anything else, so a field this
module never names cannot reach the app's table, and a vault that started
sending one is a payload fault rather than a leak.

**Byte-faithful.** ``at`` is held to the published spelling (UTC, whole
seconds, ``Z``) rather than any ISO 8601 instant, because the row is re-hashed
from these fields; a spelling the hash could not reproduce would turn into a
false "history changed".

**Which minor.** The read declares 0.54 to a vault that lists it -- so a row
written under an operator grant arrives with its reason -- and 0.53 otherwise.
A vault that advertises ``access-log`` but lists neither is asked nothing.
``tests/test_creek_contract_0_53_access_log.py`` holds the models to the
vendored schema.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Annotated, Final, Literal, Protocol
from urllib.parse import urlencode

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    HandshakeResult,
    WireTierCeiling,
)
from domain.vault_access_log import (
    ACCESS_AT_FORMAT,
    ACCESS_CONSUMER_MAX_LENGTH,
    ACCESS_LOG_MAX_LIMIT,
    ACCESS_LOG_SINCE_MINOR,
    ACCESS_TOOL_MAX_LENGTH,
    ON_BEHALF_OF_PATTERN,
    OPERATOR_GRANT_SINCE_MINOR,
    VaultAccessHead,
    VaultAccessOutcome,
    VaultAccessPage,
    VaultAccessRow,
    VaultOperatorReason,
)
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS, HTTP_CALL_TIMED_OUT_ERRORS
from services.creek_vault_telemetry import (
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    record_vault_outcome,
)

#: Where the read is asked for, relative to the configured base URL.
ACCESS_LOG_PATH: Final = "/v1/access-log"

#: The fewest rows a request may ask for: the published query's ``minimum``.
ACCESS_LOG_MIN_LIMIT: Final = 1

ACCESS_LOG_FAILED_MESSAGE: Final = f"creek vault call failed: {CreekCapability.ACCESS_LOG.value}"
ACCESS_LOG_UNSUPPORTED_MESSAGE: Final = (
    f"creek vault capability unsupported: {CreekCapability.ACCESS_LOG.value}"
)
ACCESS_LOG_UNREADABLE_MESSAGE: Final = (
    f"creek vault returned an unreadable response: {CreekCapability.ACCESS_LOG.value}"
)

# Static, naming the bounds rather than the values a caller passed.
_CURSOR_MESSAGE: Final = (
    f"access log cursor must be at least 0 and limit between {ACCESS_LOG_MIN_LIMIT} "
    f"and {ACCESS_LOG_MAX_LIMIT}"
)

#: The published spelling of ``at``: UTC, whole seconds, a literal ``Z``.
_AT_PATTERN: Final = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"
_CONSUMER_PATTERN: Final = "^[^\x00-\x1f\x7f]+$"
_TOOL_PATTERN: Final = r"^(?:[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*|<unregistered>)$"
_HASH_PATTERN: Final = "^[0-9a-f]{64}$"

_CLOSED: Final = ConfigDict(extra="forbid", strict=True, frozen=True)


class _WireRow(BaseModel):
    """``AccessLogRow``: eight fields, and ``operator_reason`` on a grant's row only."""

    model_config = _CLOSED

    seq: Annotated[int, Field(ge=1)]
    at: Annotated[str, Field(pattern=_AT_PATTERN)]
    consumer: Annotated[
        str, Field(min_length=1, max_length=ACCESS_CONSUMER_MAX_LENGTH, pattern=_CONSUMER_PATTERN)
    ]
    tool: Annotated[str, Field(max_length=ACCESS_TOOL_MAX_LENGTH, pattern=_TOOL_PATTERN)]
    outcome: VaultAccessOutcome
    returns_content: bool
    on_behalf_of: Annotated[str, Field(pattern=ON_BEHALF_OF_PATTERN)] | None
    prev: Annotated[str, Field(pattern=_HASH_PATTERN)]
    operator_reason: VaultOperatorReason | None = None


class _WireHead(BaseModel):
    """``AccessLogHead``: the whole log's last ``seq`` and hash."""

    model_config = _CLOSED

    seq: Annotated[int, Field(ge=0)]
    hash: Annotated[str, Field(pattern=_HASH_PATTERN)]


class _WireResponse(BaseModel):
    """``AccessLogResponse``: the envelope, closed like every wire model."""

    model_config = _CLOSED

    status: Literal["ok"]
    rows: Annotated[list[_WireRow], Field(max_length=ACCESS_LOG_MAX_LIMIT)]
    head: _WireHead


def _validated(body: bytes) -> _WireResponse | None:
    """Validate one answer's raw bytes, or ``None`` when they are not the published shape.

    ``None`` rather than a raise, so the refusal is raised outside this
    ``except`` and never carries the quoted input as its ``__context__``.
    """
    try:
        return _WireResponse.model_validate_json(body)
    except ValidationError:
        return None


def _row(row: _WireRow) -> VaultAccessRow:
    """One wire row as the domain value, its ``at`` read back from the published spelling."""
    return VaultAccessRow(
        seq=row.seq,
        at=datetime.strptime(row.at, ACCESS_AT_FORMAT).replace(tzinfo=UTC),
        consumer=row.consumer,
        tool=row.tool,
        outcome=row.outcome,
        returns_content=row.returns_content,
        on_behalf_of=row.on_behalf_of,
        prev=row.prev,
        operator_reason=row.operator_reason,
    )


def access_page_from(body: bytes) -> VaultAccessPage | None:
    """Project a successful answer onto the domain value, or ``None`` if it is unreadable."""
    response = _validated(body)
    if response is None:
        return None
    return VaultAccessPage(
        rows=tuple(_row(row) for row in response.rows),
        head=VaultAccessHead(seq=response.head.seq, hash=response.head.hash),
    )


def access_log_minor(handshake: HandshakeResult) -> str | None:
    """The minor to declare to this vault for the read, or ``None`` when it offers none.

    ``access-log`` must be advertised; then 0.54 when listed, else 0.53 when
    listed, else nothing.
    """
    if CreekCapability.ACCESS_LOG not in handshake.capabilities:
        return None
    for minor in (OPERATOR_GRANT_SINCE_MINOR, ACCESS_LOG_SINCE_MINOR):
        if handshake.serves_minor(minor):
            return minor
    return None


def access_log_path(after: int, limit: int) -> str:
    """The request path and query, refusing a cursor or limit Creek would.

    Raises:
        ValueError: When ``after`` is negative or ``limit`` is outside ``1..500``.
    """
    if after < 0 or not ACCESS_LOG_MIN_LIMIT <= limit <= ACCESS_LOG_MAX_LIMIT:
        raise ValueError(_CURSOR_MESSAGE)
    return f"{ACCESS_LOG_PATH}?{urlencode({'after': after, 'limit': limit})}"


#: The adapter's read classifier for a non-2xx answer.
ReadFailure = Callable[[CreekCapability, httpx.Response], CreekVaultError]


class AccessLogTransport(Protocol):
    """The adapter's one authorized, deadlined way onto the wire, at a declared minor."""

    def __call__(
        self, method: str, url: str, /, *, ceiling: WireTierCeiling, minor: str
    ) -> Awaitable[httpx.Response]:
        """Send one request at ``ceiling``, declaring ``minor``, and return the answer."""


async def _get(send: AccessLogTransport, url: str, minor: str) -> httpx.Response:
    """``GET`` ``url`` at the content-free ceiling, normalizing any transport failure."""
    try:
        return await send("GET", url, ceiling=WireTierCeiling.OPEN, minor=minor)
    except HTTP_CALL_TIMED_OUT_ERRORS:
        raise VaultCallTimedOutError(ACCESS_LOG_FAILED_MESSAGE) from None
    except HTTP_CALL_FAILED_ERRORS:
        raise CreekVaultUnavailableError(ACCESS_LOG_FAILED_MESSAGE) from None


async def read_access_log(
    send: AccessLogTransport,
    base_url: str,
    cursor: tuple[int, int],
    *,
    minor: str | None,
    read_failure: ReadFailure,
) -> VaultAccessPage:
    """Read one page of ``GET /v1/access-log`` and report how the exchange ended.

    ``cursor`` is ``(after, limit)``. It is checked first, then the offer:
    ``minor`` ``None`` means the vault offered the read at no minor adepthood
    speaks, and no request is sent.

    Raises:
        ValueError: When ``after`` or ``limit`` is outside the published bounds.
        CreekCapabilityUnsupportedError: When the vault did not offer the read.
        CreekVaultError: The classified failure of any other unreadable answer.
    """
    path = access_log_path(*cursor)
    if minor is None:
        raise CreekCapabilityUnsupportedError(ACCESS_LOG_UNSUPPORTED_MESSAGE)
    response = await _get(send, f"{base_url}{path}", minor)
    if not response.is_success:
        raise read_failure(CreekCapability.ACCESS_LOG, response) from None
    page = access_page_from(response.content)
    if page is None:
        raise CreekVaultPayloadError(ACCESS_LOG_UNREADABLE_MESSAGE)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.ACCESS_LOG)
    return page
