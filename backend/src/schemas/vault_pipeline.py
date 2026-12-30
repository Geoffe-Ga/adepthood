"""What ``GET /vault/pipeline`` answers (#3775): did my files land, and what has run over them.

Four parts, read together by the "Your vault" dashboard (#3776):

* ``recent_uploads`` -- adepthood's own receipts for the documents this account
  sent to its vault, newest first, each with the folder Creek says it landed in
  when Creek could say;
* ``stage_runs`` -- adepthood's own record of the ontologization passes it
  drove on this account's vault, newest first, each with what occasioned it;
* ``vault`` -- Creek's own account of its folders, the account's recent uploads
  and the stages each went through, and its newest jobs, re-projected onto the
  types below. Its ``stage_totals`` are Creek's whole-corpus count of documents
  per stage (contract 0.37, #3795), ``null`` from a vault that predates them;
* ``totals`` -- how many files this account has sent, by outcome, counted over
  every receipt rather than one page (#3795). Adepthood's own, so it is
  answered whatever the vault says.

``vault_status`` says why ``vault`` is ``null`` when it is: no vault connected,
a vault that could not be reached, or a vault on an image that predates the
status read and needs an update to show it. ``vault_unreachable`` is the
outage case alone, so a client can render the existing reachability copy for it
and a plainer "your vault needs an update to show this" for the other.

Every model forbids extra fields. No document body, title or excerpt has a
field here to be put in.
"""

from __future__ import annotations

import enum
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from domain.creek_vault import VaultPipelineStage
from domain.vault_pipeline_status import (
    VaultDocumentStage,
    VaultFolderWriterlessReason,
    VaultStageOutcome,
    VaultStatusJobKind,
    VaultStatusJobState,
)

_CLOSED = ConfigDict(extra="forbid", frozen=True)


class VaultStatusReach(enum.StrEnum):
    """Whether Creek's half of the answer could be read, and if not, why.

    Attributes:
        OK: ``vault`` carries Creek's answer.
        NOT_CONNECTED: The account has no vault; there is nothing to ask.
        UNREACHABLE: The vault is connected but could not be read right now.
        UPDATE_NEEDED: The vault answers, but on an image older than the
            status read (contract 0.34). It needs an update to show this.
    """

    OK = "ok"
    NOT_CONNECTED = "not_connected"
    UNREACHABLE = "unreachable"
    UPDATE_NEEDED = "update_needed"


class UploadReceiptResponse(BaseModel):
    """One document this account sent to its vault, and how it settled.

    ``destination`` and ``vault_status`` are the import's own answer, persisted
    (``vault``; ``accepted`` and the three ways it was not). ``batch`` is the
    same opaque value for every document of one folder import, and ``null`` for
    a single file; it groups an import without naming its folder. ``landed_in`` is the
    folder Creek reports the document's fragment in, or ``null`` when Creek did
    not say (an older vault, an outage, or an upload past its recent window).
    """

    model_config = _CLOSED

    id: int
    filename: str
    batch: str | None
    destination: str
    vault_status: str
    vault_ref: str | None
    landed_in: str | None
    landed_at: datetime


class StageRunResponse(BaseModel):
    """One ontologization pass adepthood drove on this account's vault.

    ``trigger`` is what occasioned it (``journal_write``, ``document_import``,
    or another trigger as they are added), ``null`` on a run recorded before
    triggers were. ``emitted`` is what the stage produced -- fragments
    classified, or links, eddies or threads -- and ``fragments_lost`` the
    fragments it dropped. ``failure_code`` is a published token on a failed run
    that named one. ``praxis_marked`` is how many fragments a classification
    pass raised to a stronger praxis potential, as the model judged it
    (#3814): ``null`` on every linker run and on a pass whose vault did not
    vouch the count as the model's, and ``0`` when the model marked nothing new.
    """

    model_config = _CLOSED

    trigger: str | None
    stage: str
    outcome: str
    failure_code: str | None
    fragments_seen: int
    emitted: int
    fragments_lost: int
    praxis_marked: int | None = Field(ge=0)
    ran_at: datetime


class VaultFolderResponse(BaseModel):
    """One ontology folder in the vault: how many notes, and who fills it."""

    model_config = _CLOSED

    path: str
    count: int
    last_written_at: datetime | None
    writer: str | None
    writer_reason: VaultFolderWriterlessReason | None


class VaultStageResponse(BaseModel):
    """One stage stamp on one document."""

    model_config = _CLOSED

    stage: VaultDocumentStage
    at: datetime
    outcome: VaultStageOutcome


class VaultDocumentResponse(BaseModel):
    """One of the account's recent uploads, as Creek reports it."""

    model_config = _CLOSED

    filename: str
    landed_in: str | None
    fragment_count: int
    stages: list[VaultStageResponse]


class VaultJobResponse(BaseModel):
    """One of the vault's newest durable pipeline jobs."""

    model_config = _CLOSED

    kind: VaultStatusJobKind
    method: str
    state: VaultStatusJobState
    failure_code: str | None
    updated_at: datetime


class VaultStageTotalResponse(BaseModel):
    """How many of the account's documents one stage has reached.

    The three counts are disjoint, so ``documents`` less all three is how many
    the stage has not run over yet.
    """

    model_config = _CLOSED

    stage: VaultDocumentStage
    covered: int
    partial: int
    failed: int


class VaultStageTotalsResponse(BaseModel):
    """Creek's stage counts over every document the account uploaded (#3795).

    ``documents`` is the whole corpus, not the listed page; ``stages`` holds
    one row per stage in pipeline order, zero rows included. Counts only.
    """

    model_config = _CLOSED

    documents: int
    stages: list[VaultStageTotalResponse]


class VaultSnapshotResponse(BaseModel):
    """Creek's half: folders, recent uploads, the withheld count and jobs.

    ``stage_totals`` is ``null`` when the vault answers on an image older than
    contract 0.37: everything else here is still its answer.
    """

    model_config = _CLOSED

    folders: list[VaultFolderResponse]
    documents: list[VaultDocumentResponse]
    documents_withheld: int
    jobs: list[VaultJobResponse]
    stage_totals: VaultStageTotalsResponse | None


class VaultPipelineTotalsResponse(BaseModel):
    """Whole-account counts that no page of ``recent_uploads`` can give (#3795).

    ``sent`` maps every outcome a receipt may carry (``accepted`` and the ways
    a file was not) to how many of the account's documents stand at it, zeros
    included. A document sent more than once counts once, by its newest
    receipt (#3883). It does not depend on ``limit`` or ``before``.
    """

    model_config = _CLOSED

    sent: dict[str, int]


class VaultPipelineResponse(BaseModel):
    """The whole dashboard read.

    ``next_before`` is the cursor for the next page of ``recent_uploads``
    (pass it back as ``?before=``), or ``null`` on the last page.
    """

    model_config = _CLOSED

    recent_uploads: list[UploadReceiptResponse]
    next_before: int | None
    stage_runs: list[StageRunResponse]
    totals: VaultPipelineTotalsResponse
    vault: VaultSnapshotResponse | None
    vault_status: VaultStatusReach
    vault_unreachable: bool
    #: The outage case's one refinement: the handshake ran out of time rather
    #: than being refused, which is what a managed vault booting after an idle
    #: stop looks like. ``vault_unreachable`` stays ``true`` (an older client
    #: reads the outage it always did); a dashboard that knows this field says
    #: the vault is waking up and reads again on its own.
    vault_waking: bool
    #: Whether the vault answered this request's handshake. With
    #: ``vault_unreachable`` it says the vault is there and only this read did
    #: not come back -- it ran out of time, was refused, or could not be read --
    #: so the dashboard never calls a vault that just answered unreachable
    #: (#4209). An older client ignores it and reads the outage it always did.
    vault_answered: bool
    #: Whether the vault, as heard on this read, offers Creek's model-judged
    #: voice pass: ``voice-profiles`` advertised *and* contract 0.50 listed
    #: (#3816). ``false`` for a vault that does not -- or no longer does -- and
    #: for an account with no vault, so the dashboard shows no Voice line even
    #: where an earlier pass was recorded. ``null`` when the vault could not be
    #: heard: an outage says nothing about what it offers.
    voice_offered: bool | None


class VaultPipelineRunState(enum.StrEnum):
    """What ``POST /vault/pipeline/run`` did with a press.

    One member: a refusal is never a ``202`` with a different state, it is a
    ``409``/``503`` carrying one closed token (see the route), so the only
    accepted answer is that a pass was queued.

    Attributes:
        STARTED: One ``on_demand`` pass over the whole ladder was queued on the
            durable pipeline; ``GET /vault/pipeline`` follows it.
    """

    STARTED = "started"


class VaultPipelineRunResponse(BaseModel):
    """The answer to "Try to fix now" on the Corpus dashboard: the pass was queued."""

    model_config = _CLOSED

    state: VaultPipelineRunState


class VaultPipelineStageRunState(enum.StrEnum):
    """What ``POST /vault/pipeline/stages/{stage}/run`` did with a press.

    Both members are a ``202``: either way the stage is going, and ``GET
    /vault/pipeline`` follows it. A refusal is a ``409``/``503`` carrying one
    closed token (see the route), never a third state.

    Attributes:
        STARTED: The stage alone was queued on the durable pipeline.
        ALREADY_RUNNING: The stage was already queued or awaiting its answer,
            so the press queued nothing more.
    """

    STARTED = "started"
    ALREADY_RUNNING = "already_running"


class VaultPipelineStageRunResponse(BaseModel):
    """The answer to one stage row's "Retry" / "Complete": that stage is going."""

    model_config = _CLOSED

    stage: VaultPipelineStage
    state: VaultPipelineStageRunState
