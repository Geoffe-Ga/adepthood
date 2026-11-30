"""A model, or nothing: what adepthood refuses to count as a vault stage (#3817).

Adepthood's side of Creek-Vault#2155 (owner decision 2026-11-25: "I'd rather
fail than pass on keywords and rules"). Two things live here, apart from the
vocabulary in :mod:`domain.creek_vault` they qualify:

* the refusal raised when a vault answers a classification pass with any
  classifier but the model;
* the stage values older builds stored that are no longer rungs of the ladder;
  and
* the minor from which a pass's praxis count is the model's own (#3814).

Its own module rather than more of :mod:`domain.creek_vault`, for the reason
:mod:`domain.vault_job_failure` gives: the vocabulary stays there, and the
policy over it lives beside it.
"""

from __future__ import annotations

from dataclasses import dataclass, fields
from typing import Final

from domain.creek_vault import CreekVaultPayloadError, HandshakeResult, VaultClassificationPass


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
