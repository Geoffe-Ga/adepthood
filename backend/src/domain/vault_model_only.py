"""A model, or nothing: what adepthood refuses to count as a vault stage (#3817).

Adepthood's side of Creek-Vault#2155 (owner decision 2026-11-25: "I'd rather
fail than pass on keywords and rules"). Two things live here, apart from the
vocabulary in :mod:`domain.creek_vault` they qualify:

* the refusal raised when a vault answers a classification pass with any
  classifier but the model; and
* the stage values older builds stored that are no longer rungs of the ladder.

Its own module rather than more of :mod:`domain.creek_vault`, for the reason
:mod:`domain.vault_job_failure` gives: the vocabulary stays there, and the
policy over it lives beside it.
"""

from __future__ import annotations

from typing import Final

from domain.creek_vault import CreekVaultPayloadError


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
