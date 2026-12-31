"""Your Corpus's Praxis pages: the caller's vault's 0.49 reads, scoped to the caller (#3908).

``GET /vault/praxis`` lists every ``04-Praxis`` page the caller's own resolved
vault admits, and ``GET /vault/praxis/{praxis_id}`` opens one. Both dial the
vault resolved for the bearer's account and no other, and both are read-only.

**Gated, never guessed.** A vault is asked only when its handshake advertises
``praxis`` and lists 0.49. Any other vault is ``update_needed`` and its
listing is absent -- never an empty list standing in for one -- so Your Corpus
keeps the praxis count it already shows and nothing else. Nothing here derives
a page from anything but the vault's answer.

**A source links only to the caller's own entry.** Creek names a source's
journal entry by the external id adepthood wrote it under, and only when the
caller upserted it. That is the vault's claim, so it is checked: an id that is
not one of the caller's own live journal entries is shown without a link, and
the attempt is audited as a cross-tenant probe would be.

**Refusals keep their meaning.** Creek answers a missing, ambiguous or
above-ceiling id with the same ``403 privacy_refused``; that is "not
available", never "deleted". A vault that cannot be reached is
:attr:`~schemas.vault_pipeline.VaultStatusReach.UNREACHABLE`, the dashboard's
existing outage state.
"""

from __future__ import annotations

import enum
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.ownership import log_ownership_denied
from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultPipelineClient,
    VaultErrorCode,
)
from domain.vault_praxis import VaultPraxisList, VaultPraxisPage, VaultPraxisSource
from models.journal_entry import JournalEntry
from schemas.vault_pipeline import VaultStatusReach
from schemas.vault_praxis import (
    VaultPraxisDerivationResponse,
    VaultPraxisDetailResponse,
    VaultPraxisListResponse,
    VaultPraxisPageResponse,
    VaultPraxisSourceResponse,
)
from services.corpus_import import reaches_a_vault
from services.creek_vault_client import HandshakeDegradeReason, HttpCreekVaultClient
from services.creek_vault_praxis_wire import praxis_offered
from services.creek_vault_read import log_read_degraded

#: The audit name of a source id the vault attributed to the caller but is not theirs.
_JOURNAL_RESOURCE: Final = "journal_entry"

#: Codes with which a vault refuses the read itself, as an image before 0.49 would.
_UPDATE_NEEDED_CODES: Final = frozenset(
    {VaultErrorCode.INCOMPATIBLE_VERSION, VaultErrorCode.NOT_FOUND}
)


class PraxisOpenRefusal(enum.StrEnum):
    """Why one page could not be opened: the closed token each refusal answers.

    Attributes:
        NOT_CONNECTED: The account has no vault.
        UPDATE_NEEDED: The vault does not serve the 0.49 reads.
        NOT_AVAILABLE: The vault would not serve this id at the caller's ceiling.
        UNREACHABLE: The vault could not be read right now.
    """

    NOT_CONNECTED = "vault_not_connected"
    UPDATE_NEEDED = "praxis_unsupported"
    NOT_AVAILABLE = "praxis_not_available"
    UNREACHABLE = "vault_unavailable"


@dataclass(frozen=True)
class _Gate:
    """Whether the caller's vault may be asked, and if not, why."""

    reach: VaultStatusReach
    waking: bool = False
    answered: bool = True


def _handshake_timed_out(client: CreekVaultPipelineClient) -> bool:
    """Whether the failed handshake ran out of time -- a vault still booting -- not refused."""
    return (
        isinstance(client, HttpCreekVaultClient)
        and client.last_degrade_reason is HandshakeDegradeReason.TIMED_OUT
    )


async def _gate(client: CreekVaultPipelineClient) -> _Gate:
    """Handshake the caller's own vault and say whether it serves the praxis reads."""
    if not reaches_a_vault(client):
        return _Gate(VaultStatusReach.NOT_CONNECTED, answered=False)
    handshake = await client.handshake()
    if not client.is_available():
        return _Gate(
            VaultStatusReach.UNREACHABLE, waking=_handshake_timed_out(client), answered=False
        )
    if not praxis_offered(handshake):
        return _Gate(VaultStatusReach.UPDATE_NEEDED)
    return _Gate(VaultStatusReach.OK)


def _degraded_reach(error: CreekVaultError) -> VaultStatusReach:
    """Name a failed listing: a refused minor or route needs an update; else unreachable."""
    if isinstance(error, CreekCapabilityUnsupportedError):
        return VaultStatusReach.UPDATE_NEEDED
    if isinstance(error, CreekVaultContractError) and error.code in _UPDATE_NEEDED_CODES:
        return VaultStatusReach.UPDATE_NEEDED
    log_read_degraded(CreekCapability.PRAXIS, error)
    return VaultStatusReach.UNREACHABLE


def _claimed_entry_id(source: VaultPraxisSource) -> int | None:
    """The journal-entry id a source's external id names, or ``None`` when it names none."""
    external = source.external_id
    if external is None or not external.isascii() or not external.isdecimal():
        return None
    return int(external)


def _claimed_ids(pages: Iterable[VaultPraxisPage]) -> set[int]:
    """Every journal-entry id any source of ``pages`` claims."""
    claimed = (_claimed_entry_id(source) for page in pages for source in page.sources)
    return {entry_id for entry_id in claimed if entry_id is not None}


async def _owned_entry_ids(session: AsyncSession, user_id: int, claimed: set[int]) -> set[int]:
    """The subset of ``claimed`` that are the caller's own live journal entries.

    Every claimed id the caller does not own is audited as a denied probe.
    """
    if not claimed:
        return set()
    result = await session.execute(
        select(col(JournalEntry.id))
        .where(col(JournalEntry.user_id) == user_id)
        .where(col(JournalEntry.deleted_at).is_(None))
        .where(col(JournalEntry.id).in_(claimed))
    )
    owned = {entry_id for entry_id in result.scalars().all() if entry_id is not None}
    for denied in sorted(claimed - owned):
        log_ownership_denied(_JOURNAL_RESOURCE, denied, user_id)
    return owned


def _source(source: VaultPraxisSource, owned: set[int]) -> VaultPraxisSourceResponse:
    """Project one source, linking it only to an entry the caller owns."""
    claimed = _claimed_entry_id(source)
    return VaultPraxisSourceResponse(
        title=source.title, journal_entry_id=claimed if claimed in owned else None
    )


def _page(page: VaultPraxisPage, owned: set[int]) -> VaultPraxisPageResponse:
    """Project one page onto the response vocabulary."""
    return VaultPraxisPageResponse(
        praxis_id=page.praxis_id,
        cadence=page.cadence,
        praxis_type=page.praxis_type,
        status=page.status,
        title=page.title,
        excerpt=page.excerpt,
        sources=[_source(source, owned) for source in page.sources],
        derivation=VaultPraxisDerivationResponse(
            potential=page.potential_by, cadence=page.cadence_by
        ),
    )


def _absent(gate: _Gate) -> VaultPraxisListResponse:
    """The answer for a vault that gave no listing: why, and no pages."""
    return VaultPraxisListResponse(
        vault_status=gate.reach,
        vault_unreachable=gate.reach is VaultStatusReach.UNREACHABLE,
        vault_waking=gate.waking,
        vault_answered=gate.answered,
        pages=[],
        keyword_derived=0,
    )


async def _listing(client: CreekVaultPipelineClient) -> VaultPraxisList | _Gate:
    """The vault's listing, or the gate that says why there is none."""
    gate = await _gate(client)
    if gate.reach is not VaultStatusReach.OK:
        return gate
    try:
        return await client.list_praxis()
    except CreekVaultError as error:
        return _Gate(_degraded_reach(error))


async def read_praxis_pages(
    session: AsyncSession, user_id: int, client: CreekVaultPipelineClient
) -> VaultPraxisListResponse:
    """Every Praxis page the caller's own vault admits, its sources linked only to their entries.

    Always an answer: a vault that cannot list says why in ``vault_status``.
    The account's own rows are read after the vault answers and the
    transaction closed before returning.
    """
    listing = await _listing(client)
    if isinstance(listing, _Gate):
        return _absent(listing)
    owned = await _owned_entry_ids(session, user_id, _claimed_ids(listing.pages))
    await session.commit()
    return VaultPraxisListResponse(
        vault_status=VaultStatusReach.OK,
        vault_unreachable=False,
        vault_waking=False,
        vault_answered=True,
        pages=[_page(page, owned) for page in listing.pages],
        keyword_derived=listing.keyword_derived,
    )


_REFUSAL_BY_REACH: Final = {
    VaultStatusReach.NOT_CONNECTED: PraxisOpenRefusal.NOT_CONNECTED,
    VaultStatusReach.UPDATE_NEEDED: PraxisOpenRefusal.UPDATE_NEEDED,
    VaultStatusReach.UNREACHABLE: PraxisOpenRefusal.UNREACHABLE,
}


def _open_refusal(error: CreekVaultError) -> PraxisOpenRefusal:
    """Name a failed page read: Creek's privacy refusal is "not available", never "gone"."""
    if isinstance(error, CreekVaultContractError) and error.code is VaultErrorCode.PRIVACY_REFUSED:
        return PraxisOpenRefusal.NOT_AVAILABLE
    return _REFUSAL_BY_REACH[_degraded_reach(error)]


async def open_praxis_page(
    session: AsyncSession, user_id: int, client: CreekVaultPipelineClient, praxis_id: str
) -> VaultPraxisDetailResponse | PraxisOpenRefusal:
    """One Praxis page from the caller's own vault, or why it could not be opened."""
    gate = await _gate(client)
    if gate.reach is not VaultStatusReach.OK:
        return _REFUSAL_BY_REACH[gate.reach]
    try:
        read = await client.get_praxis(praxis_id)
    except CreekVaultError as error:
        return _open_refusal(error)
    owned = await _owned_entry_ids(session, user_id, _claimed_ids((read.page,)))
    await session.commit()
    return VaultPraxisDetailResponse(page=_page(read.page, owned), markdown=read.markdown)
