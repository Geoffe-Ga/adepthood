"""A model, or nothing: what adepthood refuses to count as a vault stage (#3817).

Adepthood's side of Creek-Vault#2155 (owner decision 2026-11-25: "I'd rather
fail than pass on keywords and rules"). Two things live here, apart from the
vocabulary in :mod:`domain.creek_vault` they qualify:

* the refusal raised when a vault answers a classification pass with any
  classifier but the model, and the one raised when a synchronous linker
  answers that it has no model to link with (#3813);
* the stage values older builds stored that are no longer rungs of the ladder;
  and
* the minor from which a pass's praxis count is the model's own (#3814), and
  the status answer's praxis stage that minor also gates (#3895).

Its own module rather than more of :mod:`domain.creek_vault`, for the reason
:mod:`domain.vault_job_failure` gives: the vocabulary stays there, and the
policy over it lives beside it.
"""

from __future__ import annotations

from dataclasses import dataclass, fields, replace
from typing import Final, Protocol

from domain.creek_vault import (
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultRateLimitedError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultClassificationPass,
    VaultErrorCode,
    VaultSendSuspendedError,
)
from domain.vault_pipeline_status import (
    VaultDocumentStage,
    VaultDocumentStatus,
    VaultPipelineStatus,
    VaultStageTotals,
)


class CreekVaultClassifierRefusedError(CreekVaultPayloadError):
    """The vault answered a classification pass with a classifier that is not the model.

    Adepthood asks for ``llm`` and admits no other answer (#3817, owner decision
    2026-11-25: "I'd rather fail than pass on keywords and rules"). A managed
    vault on a contract before Creek-Vault#2156 answers a keyless ``llm`` pass
    with ``method: "rules"`` -- a keyword sort that finished. That body is
    well-formed, so it is not unreadable; it is refused, and the pass is
    recorded ``failed`` with
    :attr:`VaultJobFailureCode.INFERENCE_UNAVAILABLE`, never ``incomplete``.

    A :class:`CreekVaultPayloadError` so every caller that already treats an
    inadmissible answer as definitive keeps doing so; its own type so the
    pipeline can record *why*. The message is static, like the rest of the
    hierarchy: it never quotes the method the vault named.
    """


class CreekVaultLinkerModelUnavailableError(CreekVaultError):
    """A synchronous linker answered that the vault has no model to link with (#3813).

    A vault whose embedding model cannot load (a managed image installs none,
    Creek-Vault#2065) refuses ``eddies`` and ``threads`` with ``503
    inference_unavailable`` from contract 0.41, and with ``503 unavailable`` to a
    caller declaring less -- which every link call does. Creek's retry policy
    for ``unavailable`` is that a human must act: no retry in the same pass can
    install a model. So it is a definitive answer, recorded ``failed`` with
    :attr:`VaultJobFailureCode.INFERENCE_UNAVAILABLE` after one attempt, rather
    than retried into ``ambiguous``. The message is static, like the rest of the
    hierarchy.
    """

    def __init__(self) -> None:
        """Carry the static message every vault error carries."""
        super().__init__("creek vault linker has no model")


def linker_found_no_model(exc: BaseException) -> bool:
    """Whether a synchronous linker's refusal is the vault's own coded ``unavailable``.

    Only Creek's coded answer: a bare ``503`` from in front of the vault names
    nothing and stays transient, as does ``temporarily_unavailable`` (busy). A
    job-admitting stage never asks this -- Creek also answers its admission
    ``unavailable`` while its job slot is taken.
    """
    return (
        isinstance(exc, CreekVaultUnavailableError)
        and not isinstance(exc, (CreekVaultRateLimitedError, VaultSendSuspendedError))
        and exc.code is VaultErrorCode.UNAVAILABLE
    )


#: Stage values older builds stored in ``vaultpipelinerun.stage`` that are no
#: longer rungs of the ladder. ``temporal`` rows stay in the table -- nothing is
#: deleted -- but no query shows, resumes or schedules one, and the column's
#: CHECK keeps admitting the word so those rows stay valid.
RETIRED_PIPELINE_STAGES: Final = ("temporal",)

#: The Creek minor from which ``praxis_marked`` counts the model's verdicts alone
#: (Creek-Vault#2158, epic #2155). Through 0.42 an ``llm`` pass still ran the
#: keyword signal table after the model, and ``praxis_marked`` counted only what
#: that table added, so a count from such a vault is keyword-made.
#:
#: Creek serves the same body to every declared minor (0.43 changes meaning,
#: not shape), so the minor adepthood declares cannot tell the two apart; the
#: vault's own ``supported_contract_minors`` can.
#:
#: ASSUMPTION (#3814): Creek-Vault#2158 had not merged when this was written. Its
#: branch bumps the contract to 0.43, the next free minor after 0.42 (#2156).
#: Nothing is ever declared at this minor -- it is only looked for in the
#: handshake -- so a wrong guess costs a missing praxis line, never a refused
#: call or a keyword count shown. Set it to the minor Creek merges #2158 at.
PRAXIS_BY_MODEL_SINCE_MINOR: Final = "0.43"


@dataclass(frozen=True)
class ModelPraxisPass(VaultClassificationPass):
    """A classification pass whose ``praxis_marked`` its vault vouched as the model's (#3814).

    The same counts as its parent, and no new field: what it adds is the
    knowledge that the vault listed :data:`PRAXIS_BY_MODEL_SINCE_MINOR`, so its
    praxis count is the model's verdicts alone and may be kept and shown. Only
    :func:`vouch_praxis_count` makes one; read the count through
    :func:`model_praxis_count`.
    """


def vouch_praxis_count(
    result: VaultClassificationPass, handshake: HandshakeResult
) -> VaultClassificationPass:
    """Mark a pass's praxis count as the model's only when its vault says it is (#3814).

    A pass from any other vault comes back as it was: its ``praxis_marked`` may
    be keyword-made, and :func:`model_praxis_count` reads no count from it.
    """
    if not handshake.serves_minor(PRAXIS_BY_MODEL_SINCE_MINOR):
        return result
    return ModelPraxisPass(**{field.name: getattr(result, field.name) for field in fields(result)})


def model_praxis_count(result: VaultClassificationPass) -> int | None:
    """The pass's praxis count when its vault vouched it as the model's, else ``None``.

    The one reading anything that stores or shows a praxis count goes through:
    nothing keyword-made is shown as progress.
    """
    return result.praxis_marked if isinstance(result, ModelPraxisPass) else None


def model_praxis_status(
    status: VaultPipelineStatus, handshake: HandshakeResult
) -> VaultPipelineStatus:
    """Creek's status answer, less its praxis stage unless its vault vouched it (#3895).

    ``praxis_scanned`` is stamped by whatever produced the vault's praxis: through
    0.42 that is Creek's keyword detector, which runs on every classified
    fragment, so a document's trail and the corpus totals would show keyword-made
    praxis as done. From a vault that does not list
    :data:`PRAXIS_BY_MODEL_SINCE_MINOR` the stage is dropped from both -- not
    shown at all, rather than shown as done. Every other stage is left as read.
    """
    if handshake.serves_minor(PRAXIS_BY_MODEL_SINCE_MINOR):
        return status
    return replace(
        status,
        documents=tuple(_document_without_praxis(document) for document in status.documents),
        totals=_totals_without_praxis(status.totals),
    )


def _document_without_praxis(document: VaultDocumentStatus) -> VaultDocumentStatus:
    """``document`` less any stamp about Creek's praxis stage, its order kept."""
    return replace(document, stages=tuple(row for row in document.stages if _kept(row)))


def _totals_without_praxis(totals: VaultStageTotals | None) -> VaultStageTotals | None:
    """``totals`` less the praxis stage's count; no totals stay none."""
    if totals is None:
        return None
    return replace(totals, stages=tuple(row for row in totals.stages if _kept(row)))


class _Staged(Protocol):
    """A row that names the stage it is about: a document's stamp or a corpus total."""

    @property
    def stage(self) -> VaultDocumentStage:
        """The stage this row is about."""


def _kept(row: _Staged) -> bool:
    """Whether ``row`` survives the praxis filter: it is about any stage but praxis."""
    return row.stage is not VaultDocumentStage.PRAXIS_SCANNED
