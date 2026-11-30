"""The scoped classification a journal Finish asks for (#3859, Creek-Vault#2182).

Creek contract 0.40 lets ``POST /v1/classifications`` carry
``journal_external_ids``: the writer's own journal entries, by the ids their
journal writes used. The pass then visits only those entries' fragments rather
than walking the whole corpus under the vault's content lock. Only a journal
Finish asks for it, through :mod:`services.journal_finish_classify`.

It is declared on that one call, and only to a vault whose handshake lists
0.40; the 0.22 pin in :mod:`domain.creek_vault` does not move. An older vault is
asked nothing, so a Finish there classifies nothing rather than the whole
corpus. ``tests/test_creek_contract_0_40_classification_scope.py`` pins it.

Split out of :mod:`domain.creek_vault` the way :mod:`domain.vault_export` is,
so the large client-protocol module does not grow a member only one path uses.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final, Protocol, runtime_checkable

from domain.creek_vault import VaultClassificationPass, VaultPipelineJob

#: The first Creek minor whose ``POST /v1/classifications`` takes
#: ``journal_external_ids``. Below it the only pass on offer is the whole corpus.
CLASSIFICATION_SCOPE_SINCE_MINOR: Final = "0.40"


@runtime_checkable
class CreekVaultScopedClassifyClient(Protocol):
    """A client that can classify named journal entries rather than the corpus.

    Its own narrow protocol rather than a member of
    :class:`~domain.creek_vault.CreekVaultClient`, and checked at runtime,
    because it is reached only from the Finish path: a double or adapter
    without it is a client whose vault cannot scope, which is exactly the
    answer an older vault gives, and that path classifies nothing rather than
    falling back to a whole-corpus pass.
    """

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Classify only these entries' fragments, or raise when the vault cannot scope."""
