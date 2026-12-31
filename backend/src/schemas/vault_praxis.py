"""What ``GET /vault/praxis`` and ``GET /vault/praxis/{praxis_id}`` answer (#3908).

Your Corpus lists the writer's Praxis pages, grouped by cadence, and opens each
to its markdown. Both answers are Creek's 0.49 reads re-projected for the
writer's own account:

* a page's ``derivation`` says, for each of its two judgments, whether the
  model made it or a keyword table did, so nothing keyword-made is presented
  as the model's; the listing's ``keyword_derived`` counts the pages with
  either judgment a keyword table's;
* a source carries ``journal_entry_id`` only when the vault named one of the
  caller's *own* live journal entries, checked against their rows here; any
  other source -- an upload, someone else's id, an entry since deleted -- is
  shown by its title alone.

``vault_status`` says why ``pages`` is empty when the vault could not answer,
in the same vocabulary as ``GET /vault/pipeline``: no vault connected, a vault
that could not be reached, or one on an image before 0.49 (``update_needed``,
which the screen shows as no list at all).

Every model forbids extra fields.
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from domain.creek_vault import VaultPraxisKind, VaultPraxisStatus
from domain.praxis_words import PraxisText
from domain.vault_praxis import VaultPraxisCadence, VaultPraxisDerivation
from schemas.vault_pipeline import VaultStatusReach

_CLOSED = ConfigDict(extra="forbid")


class VaultPraxisSourceResponse(BaseModel):
    """One writing a page was drawn from: its title, and a link only to the caller's own entry."""

    model_config = _CLOSED

    title: str
    journal_entry_id: int | None = Field(
        description="The caller's own live journal entry this source is, or null.",
    )


class VaultPraxisDerivationResponse(BaseModel):
    """Who made each of a page's two judgments."""

    model_config = _CLOSED

    potential: VaultPraxisDerivation = Field(description="Who judged the source a practice.")
    cadence: VaultPraxisDerivation = Field(description="Who chose how often it is reviewed.")


class VaultPraxisPageResponse(BaseModel):
    """One Praxis page's listing fields."""

    model_config = _CLOSED

    praxis_id: str
    cadence: VaultPraxisCadence
    praxis_type: VaultPraxisKind
    status: VaultPraxisStatus
    title: str
    excerpt: PraxisText
    sources: list[VaultPraxisSourceResponse]
    derivation: VaultPraxisDerivationResponse


class VaultPraxisListResponse(BaseModel):
    """Every Praxis page the caller's vault admits, or why there is no list."""

    model_config = _CLOSED

    vault_status: VaultStatusReach
    vault_unreachable: bool
    vault_waking: bool
    #: As on the dashboard's own read: the vault answered its handshake, whatever
    #: became of the listing.
    vault_answered: bool
    pages: list[VaultPraxisPageResponse]
    keyword_derived: int = Field(ge=0, description="Listed pages not provably the model's.")


class VaultPraxisDetailResponse(BaseModel):
    """One Praxis page and its markdown body."""

    model_config = _CLOSED

    page: VaultPraxisPageResponse
    markdown: PraxisText
