"""The writer's Praxis pages as their vault holds them: the values of the 0.49 reads (#3908).

Creek serves the ``04-Praxis`` pages it admits at the declared ceiling on
``GET /v1/praxis`` and one of them, with its markdown body, on
``GET /v1/praxis/{praxis_id}`` (contract 0.49, Creek-Vault#2184). This module
holds what an answer becomes once :mod:`services.creek_vault_praxis_wire` has
parsed it.

**Who made each judgment travels with the page.** A page has two judgments --
that its source is a practice at all (``potential``) and which cadence folder it
belongs in (``cadence``) -- and Creek says of each whether the model made it or
a keyword table did. Nothing here infers upward: a page is model-made only when
both say so (:attr:`VaultPraxisPage.model_made`).

A page's kind and lifecycle are :class:`VaultPraxisKind` and
:class:`VaultPraxisStatus`, the vocabularies a reflection's related praxis
(:class:`~domain.creek_vault.VaultRelatedPraxis`) already used, moved here so
one wire spelling has one enum. A leaf: it imports nothing from the rest of the
application, so :mod:`domain.creek_vault` and the wire parser can both depend
on it.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass
from typing import Final, Protocol

#: The contract minor that publishes both praxis reads. Declared on those two
#: calls only, and only to a vault whose handshake advertises ``praxis`` and
#: lists it; the base pin stays put.
PRAXIS_PAGES_SINCE_MINOR: Final = "0.49"

#: The most pages one listing carries (Creek's ``PRAXIS_MAX_LISTED``).
PRAXIS_MAX_LISTED: Final = 100

#: The published ``praxis_id`` path parameter: the bounds of an ``external_id``.
PRAXIS_ID_MAX_LENGTH: Final = 512

#: The published ``praxis_id`` path parameter's pattern: no control character
#: and no slash, so an id is always exactly one path segment. It is
#: percent-encoded on the way out all the same.
PRAXIS_ID_PATTERN: Final = "^[^\\x00-\\x1f\\x7f/]+$"


class VaultPraxisKind(enum.StrEnum):
    """The five kinds a praxis page may be, spelled Creek's way.

    Creek's vocabulary rather than one adepthood invented, for the reason
    :class:`VaultReflectionStatus` is: these are wire strings a payload is
    matched against, and a member spelled our way would never match anything a
    vault sent. Unlike a margin note's kind there is no projection onto an
    adepthood word, because adepthood has no praxis vocabulary of its own to
    project onto -- a praxis page is the writer's own, named by their vault.
    """

    COMMITMENT = "commitment"
    FRAMEWORK = "framework"
    HABIT = "habit"
    INSIGHT = "insight"
    PRACTICE = "practice"


class VaultPraxisStatus(enum.StrEnum):
    """Where a praxis page sits in its lifecycle, spelled Creek's way.

    A closed set for the same reason :class:`VaultPraxisKind` is: a status
    outside it describes a lifecycle this app cannot render, and rendering a
    released practice as an active one would tell the writer they are still
    keeping a promise they deliberately let go.
    """

    ACTIVE = "active"
    INTEGRATED = "integrated"
    PROPOSED = "proposed"
    RELEASED = "released"


class VaultPraxisCadence(enum.StrEnum):
    """The ``04-Praxis`` folder a page sits in: how often it is reviewed."""

    DAILY = "Daily"
    SEASONAL = "Seasonal"
    SITUATIONAL = "Situational"


class VaultPraxisDerivation(enum.StrEnum):
    """Who made one of a page's two judgments: the model, or a keyword table."""

    MODEL = "model"
    KEYWORD = "keyword"


@dataclass(frozen=True)
class VaultPraxisSource:
    """One admitted source fragment of a page.

    ``external_id`` is the caller's own journal-entry id when the fragment is a
    journal entry this caller upserted, as Creek reports it; ``None`` otherwise.
    It is the vault's claim, never proof of ownership: whoever turns it into a
    link checks it against the caller's own rows first.
    """

    fragment_id: str
    title: str
    external_id: str | None


@dataclass(frozen=True)
class VaultPraxisPage:
    """One admitted ``04-Praxis`` page's listing fields."""

    praxis_id: str
    cadence: VaultPraxisCadence
    praxis_type: VaultPraxisKind
    status: VaultPraxisStatus
    title: str
    excerpt: str
    sources: tuple[VaultPraxisSource, ...]
    potential_by: VaultPraxisDerivation
    cadence_by: VaultPraxisDerivation

    @property
    def model_made(self) -> bool:
        """Whether both judgments are provably the model's."""
        return (
            self.potential_by is VaultPraxisDerivation.MODEL
            and self.cadence_by is VaultPraxisDerivation.MODEL
        )


@dataclass(frozen=True)
class VaultPraxisList:
    """``GET /v1/praxis``: every admitted page, and how many are keyword-made."""

    pages: tuple[VaultPraxisPage, ...]
    keyword_derived: int


@dataclass(frozen=True)
class VaultPraxisRead:
    """``GET /v1/praxis/{praxis_id}``: one admitted page and its markdown body."""

    page: VaultPraxisPage
    markdown: str


class CreekVaultPraxisClient(Protocol):
    """The client surface Your Corpus needs to list and open Praxis pages (0.49, #3908).

    The two reads alone, without the handshake surface of
    :class:`~domain.creek_vault.CreekVaultClient`, so this leaf need not import
    it; :class:`~domain.creek_vault.CreekVaultPipelineClient` carries both.
    """

    async def list_praxis(self) -> VaultPraxisList:
        """Read every ``04-Praxis`` page the vault admits at ``personal``, at most 100.

        Read-only. Fails as the vault's other reads do: an off-schema answer as
        ``CreekVaultPayloadError``, a refusal as ``CreekVaultContractError``, an
        absent vault as ``CreekVaultUnavailableError`` -- and a vault that does
        not advertise ``praxis`` at 0.49 raises
        ``CreekCapabilityUnsupportedError`` before any request is built (all in
        :mod:`domain.creek_vault`).
        """

    async def get_praxis(self, praxis_id: str, /) -> VaultPraxisRead:
        """Read one admitted page and its markdown body, by the id the listing gave.

        Fails as :meth:`list_praxis` does. A missing, ambiguous or above-ceiling
        id is one ``403 privacy_refused``, raised as ``CreekVaultContractError``
        with that code: the page is not available, which is not the same as gone.

        Raises:
            ValueError: When ``praxis_id`` is not one the contract could name.
        """
