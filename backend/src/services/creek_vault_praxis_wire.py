"""The wire half of Creek's praxis reads (contract 0.49, Creek-Vault#2184, #3908).

``GET /v1/praxis`` answers ``PraxisListResponse``: the ``04-Praxis`` pages the
declared ceiling admits, at most 100, by cadence then title, and
``keyword_derived``, how many of them carry a judgment not provably the model's.
``GET /v1/praxis/{praxis_id}`` answers ``PraxisPageResponse``: one page's
listing fields and its markdown body. This module holds the request paths, the
static messages, and the parsers that turn either answer into
:mod:`domain.vault_praxis` values.

**Gated on both halves of the handshake.** Creek names a new capability,
``praxis``, and serves it only to a caller declaring 0.49; a 0.48 caller is
refused with ``409 incompatible_version`` and is not told the routes exist. So
:func:`praxis_offered` asks for both, and a vault that offers neither is asked
nothing.

**Strict.** The models mirror the published schemas field for field and forbid
anything else, so a field Creek never published or a value outside a closed
vocabulary -- a sixth praxis type, a third derivation -- refuses the *whole*
answer as a :class:`~domain.creek_vault.CreekVaultPayloadError` rather than
being coerced into one adepthood knows. A listing whose ``keyword_derived``
disagrees with its own pages is refused the same way: that count is what tells
the writer how much of the list a keyword table made, and a wrong one would
present keyword work as the model's.

**Declared at ``personal``.** The widest ceiling the wire can spell. A page is
admitted only when its own tier and every fragment it came from are within it,
so an intimate page is never listed and never opened.

**Nothing here logs, and nothing a vault sent reaches an exception.**
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Annotated, Final, Literal, Protocol
from urllib.parse import quote

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultPraxisKind,
    VaultPraxisStatus,
    WireTierCeiling,
)
from domain.vault_praxis import (
    PRAXIS_ID_MAX_LENGTH,
    PRAXIS_ID_PATTERN,
    PRAXIS_MAX_LISTED,
    PRAXIS_PAGES_SINCE_MINOR,
    VaultPraxisCadence,
    VaultPraxisDerivation,
    VaultPraxisList,
    VaultPraxisPage,
    VaultPraxisRead,
    VaultPraxisSource,
)
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS, HTTP_CALL_TIMED_OUT_ERRORS
from services.creek_vault_telemetry import (
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    record_vault_outcome,
)

#: Where the listing is asked for, relative to the configured base URL.
PRAXIS_PATH: Final = "/v1/praxis"

#: The ceiling both reads are declared at: the widest the wire can spell.
PRAXIS_CEILING: Final = WireTierCeiling.PERSONAL

# The static messages, built the way every other capability's are.
PRAXIS_FAILED_MESSAGE: Final = f"creek vault call failed: {CreekCapability.PRAXIS.value}"
PRAXIS_UNSUPPORTED_MESSAGE: Final = (
    f"creek vault capability unsupported: {CreekCapability.PRAXIS.value}"
)
PRAXIS_UNREADABLE_MESSAGE: Final = (
    f"creek vault returned an unreadable response: {CreekCapability.PRAXIS.value}"
)
_ID_MESSAGE: Final = "praxis id is not one the contract could name"
_KEYWORD_COUNT_MESSAGE: Final = "keyword_derived disagrees with the listed pages"

_CLOSED: Final = ConfigDict(extra="forbid", strict=True, frozen=True)
_MIN_ONE: Final = 1

_PraxisId = Annotated[
    str,
    Field(min_length=_MIN_ONE, max_length=PRAXIS_ID_MAX_LENGTH, pattern=PRAXIS_ID_PATTERN),
]


class _WireSource(BaseModel):
    """``PraxisSourceRef``: three fields, ``external_id`` optional on the wire."""

    model_config = _CLOSED

    fragment_id: str
    title: str
    external_id: str | None = None


class _WireDerivation(BaseModel):
    """``PraxisWireDerivation``: who made each of the page's two judgments."""

    model_config = _CLOSED

    potential: VaultPraxisDerivation
    cadence: VaultPraxisDerivation


class _WireSummary(BaseModel):
    """``PraxisSummary``: eight fields, and never a tier, a path or a source body."""

    model_config = _CLOSED

    praxis_id: _PraxisId
    cadence: VaultPraxisCadence
    praxis_type: VaultPraxisKind
    status: VaultPraxisStatus
    title: str
    excerpt: str
    sources: list[_WireSource]
    derivation: _WireDerivation


def _keyword_made(summary: _WireSummary) -> bool:
    """Whether either of a page's judgments is not provably the model's."""
    return VaultPraxisDerivation.KEYWORD in (
        summary.derivation.potential,
        summary.derivation.cadence,
    )


class _WireList(BaseModel):
    """``PraxisListResponse``: the envelope, its pages, and its keyword count."""

    model_config = _CLOSED

    status: Literal["ok"]
    tier_ceiling: Literal["open", "personal"]
    pages: Annotated[list[_WireSummary], Field(max_length=PRAXIS_MAX_LISTED)]
    keyword_derived: Annotated[int, Field(ge=0)]

    @model_validator(mode="after")
    def _counted_honestly(self) -> _WireList:
        """Refuse a keyword count that is not the count of keyword-made pages."""
        if self.keyword_derived != sum(map(_keyword_made, self.pages)):
            raise ValueError(_KEYWORD_COUNT_MESSAGE)
        return self


class _WirePage(BaseModel):
    """``PraxisPageResponse``: one page's listing fields and its markdown body."""

    model_config = _CLOSED

    status: Literal["ok"]
    tier_ceiling: Literal["open", "personal"]
    page: _WireSummary
    markdown: str


def _source(source: _WireSource) -> VaultPraxisSource:
    """Project one wire source onto the domain value."""
    return VaultPraxisSource(
        fragment_id=source.fragment_id, title=source.title, external_id=source.external_id
    )


def _page(summary: _WireSummary) -> VaultPraxisPage:
    """Project one wire page onto the domain value."""
    return VaultPraxisPage(
        praxis_id=summary.praxis_id,
        cadence=summary.cadence,
        praxis_type=summary.praxis_type,
        status=summary.status,
        title=summary.title,
        excerpt=summary.excerpt,
        sources=tuple(map(_source, summary.sources)),
        potential_by=summary.derivation.potential,
        cadence_by=summary.derivation.cadence,
    )


def praxis_list_from(body: bytes) -> VaultPraxisList | None:
    """Parse one listing, or ``None`` if it is not the published shape.

    ``None`` rather than a raise, so the caller's refusal is raised outside
    this ``except`` and no :class:`~pydantic.ValidationError` -- which quotes
    the input it refused -- rides along as its ``__context__``.
    """
    try:
        answer = _WireList.model_validate_json(body)
    except ValidationError:
        return None
    return VaultPraxisList(
        pages=tuple(map(_page, answer.pages)), keyword_derived=answer.keyword_derived
    )


def praxis_read_from(body: bytes, praxis_id: str) -> VaultPraxisRead | None:
    """Parse one page read, or ``None`` if it is off-schema or names another page."""
    try:
        answer = _WirePage.model_validate_json(body)
    except ValidationError:
        return None
    if answer.page.praxis_id != praxis_id:
        return None
    return VaultPraxisRead(page=_page(answer.page), markdown=answer.markdown)


def praxis_offered(handshake: HandshakeResult) -> bool:
    """Whether a vault's handshake offers the praxis reads at a minor it will answer.

    Both halves are needed: ``praxis`` advertised, and 0.49 listed.
    """
    return CreekCapability.PRAXIS in handshake.capabilities and handshake.serves_minor(
        PRAXIS_PAGES_SINCE_MINOR
    )


def praxis_page_path(praxis_id: str) -> str:
    """The request path for one page, refusing an id the contract could not name.

    Raises:
        ValueError: When ``praxis_id`` is empty, too long, or holds a control
            character or a slash.
    """
    if not is_praxis_id(praxis_id):
        raise ValueError(_ID_MESSAGE)
    return f"{PRAXIS_PATH}/{quote(praxis_id, safe='')}"


class _IdProbe(BaseModel):
    """One ``praxis_id`` alone, validated by the same rule a summary's is."""

    model_config = _CLOSED

    praxis_id: _PraxisId


def is_praxis_id(candidate: str) -> bool:
    """Whether ``candidate`` is an id the contract could name: one path segment, bounded."""
    try:
        _IdProbe(praxis_id=candidate)
    except ValidationError:
        return False
    return True


class PraxisTransport(Protocol):
    """The adapter's one authorized, deadlined way onto the wire, bound to 0.49."""

    def __call__(
        self, method: str, url: str, /, *, ceiling: WireTierCeiling
    ) -> Awaitable[httpx.Response]:
        """Send one request at ``ceiling`` and return the vault's answer."""


#: The adapter's read classifier for a non-2xx answer.
ReadFailure = Callable[[CreekCapability, httpx.Response], CreekVaultError]


async def _get(send: PraxisTransport, url: str, read_failure: ReadFailure) -> bytes:
    """``GET`` ``url`` at :data:`PRAXIS_CEILING` and answer a success's body.

    A call that ran out of time is :class:`VaultCallTimedOutError`; any other
    that did not land is :class:`CreekVaultUnavailableError`; a non-2xx answer is
    what ``read_failure`` classifies it as. Each is raised ``from None``.
    """
    try:
        response = await send("GET", url, ceiling=PRAXIS_CEILING)
    except HTTP_CALL_TIMED_OUT_ERRORS:
        raise VaultCallTimedOutError(PRAXIS_FAILED_MESSAGE) from None
    except HTTP_CALL_FAILED_ERRORS:
        raise CreekVaultUnavailableError(PRAXIS_FAILED_MESSAGE) from None
    if not response.is_success:
        raise read_failure(CreekCapability.PRAXIS, response) from None
    return response.content


def _unreadable() -> CreekVaultPayloadError:
    """The refusal of a 2xx answer that is not the published shape."""
    return CreekVaultPayloadError(PRAXIS_UNREADABLE_MESSAGE)


def _count_success() -> None:
    """Count one read that landed and parsed."""
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PRAXIS)


async def read_praxis_list(
    send: PraxisTransport, base_url: str, *, supported: bool, read_failure: ReadFailure
) -> VaultPraxisList:
    """Read ``GET /v1/praxis`` and report how the exchange ended.

    A vault that does not offer the read gets no request at all. A success is
    counted here; every failure is raised, for the caller's counting wrapper.

    Raises:
        CreekCapabilityUnsupportedError: When the vault does not offer the read.
        CreekVaultPayloadError: When a 2xx answer is off-schema.
        CreekVaultError: The classified failure of any non-2xx answer.
    """
    if not supported:
        raise CreekCapabilityUnsupportedError(PRAXIS_UNSUPPORTED_MESSAGE)
    body = await _get(send, f"{base_url}{PRAXIS_PATH}", read_failure)
    listing = praxis_list_from(body)
    if listing is None:
        raise _unreadable()
    _count_success()
    return listing


async def read_praxis_page(
    send: PraxisTransport,
    base_url: str,
    praxis_id: str,
    *,
    supported: bool,
    read_failure: ReadFailure,
) -> VaultPraxisRead:
    """Read ``GET /v1/praxis/{praxis_id}`` and report how the exchange ended.

    The id is checked first, then the capability. An answer naming any page
    but the one asked for is refused as unreadable.

    Raises:
        ValueError: When ``praxis_id`` is not one the contract could name.
        CreekCapabilityUnsupportedError: When the vault does not offer the read.
        CreekVaultPayloadError: When a 2xx answer is off-schema.
        CreekVaultError: The classified failure of any non-2xx answer.
    """
    path = praxis_page_path(praxis_id)
    if not supported:
        raise CreekCapabilityUnsupportedError(PRAXIS_UNSUPPORTED_MESSAGE)
    body = await _get(send, f"{base_url}{path}", read_failure)
    read = praxis_read_from(body, praxis_id)
    if read is None:
        raise _unreadable()
    _count_success()
    return read
