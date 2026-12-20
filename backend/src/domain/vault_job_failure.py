"""Which published job failure codes settle a run, and which minor published each.

Creek's ``JobFailureCode`` (:class:`~domain.creek_vault.VaultJobFailureCode`)
names why a durable pipeline job failed. The members ask for different
remedies: ``request_key_rejected`` (contract 0.26) is final -- the same key is
refused again -- while ``busy`` (0.29, Creek-Vault#2090) is transient lock
contention that a resubmit with backoff clears. ``inference_unavailable``
(Creek-Vault#2152) is final too: no model could run the pass, and no resubmit
gives the vault one. ``interrupted`` (0.56, #3995) is transient: the vault
restarted under the job, and the same pass is resubmitted after the lost-job
cooldown. Each is served only to a poll declaring at least the minor
it was published at, so the job poll declares the newest one a vault lists.

Its own module rather than more of :mod:`domain.creek_vault`, which imports
nothing from here: the vocabulary stays there beside the job it describes, and
the retry policy over it lives here.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Final

from domain.creek_vault import JOB_FAILURE_CODE_SINCE_MINOR, VaultJobFailureCode

#: The Creek minor that published ``busy`` (Creek-Vault#2090, #2075). A caller
#: declaring 0.26-0.28 is served ``null`` for the same failure, so the job poll
#: declares this minor -- again only to a vault whose handshake lists it -- to
#: learn that a failed pass met content-lock contention rather than some fault.
BUSY_FAILURE_CODE_SINCE_MINOR: Final = "0.29"

#: The Creek minor that publishes ``inference_unavailable`` (Creek-Vault#2152):
#: a failed job whose pass had no model to run on.
#:
#: ASSUMPTION (#3817): Creek-Vault#2152 had not merged when this was written.
#: Its issue text says 0.38, but Creek's ``main`` had already shipped 0.38-0.40
#: for other changes, so this names the next free minor. It is declared only to
#: a vault whose handshake lists it, so a wrong guess costs nothing: the poll
#: keeps declaring 0.29 and the code is not heard. Set this to the minor Creek
#: merges #2152 at, and vendor that contract snapshot with a pinning test, as
#: ``tests/test_creek_contract_0_29_busy.py`` does for ``busy``.
INFERENCE_UNAVAILABLE_SINCE_MINOR: Final = "0.41"

#: The Creek minor that published ``interrupted`` (#3995): a job a restarted
#: vault found claimed by a worker that no longer exists. Below it the same job
#: reads ``failed`` with no reason, which earns the same cooldown.
INTERRUPTED_SINCE_MINOR: Final = "0.56"

#: The minor Creek published each code at -- total over :class:`VaultJobFailureCode`.
JOB_FAILURE_CODE_SINCE_MINOR_BY_CODE: Final[Mapping[VaultJobFailureCode, str]] = {
    VaultJobFailureCode.REQUEST_KEY_REJECTED: JOB_FAILURE_CODE_SINCE_MINOR,
    VaultJobFailureCode.BUSY: BUSY_FAILURE_CODE_SINCE_MINOR,
    VaultJobFailureCode.INFERENCE_UNAVAILABLE: INFERENCE_UNAVAILABLE_SINCE_MINOR,
    VaultJobFailureCode.INTERRUPTED: INTERRUPTED_SINCE_MINOR,
}

#: Published reasons a later attempt may clear on its own. A failed job naming
#: one joins the bounded retry, exactly as an unnamed failure does.
TRANSIENT_JOB_FAILURE_CODES: Final = frozenset(
    {VaultJobFailureCode.BUSY, VaultJobFailureCode.INTERRUPTED}
)


def failure_code_is_final(code: VaultJobFailureCode | None) -> bool:
    """Whether a failed job's reason settles its run now, instead of joining the bounded retry.

    Only a reason that would meet every resubmit unchanged is final -- a refused
    writer key is refused again, and a vault with no model still has none.
    ``None`` (no reason, or one this build cannot
    name) and a transient reason such as ``busy`` or ``interrupted`` say time may change the
    answer, so the pass is retried with backoff.
    """
    return code is not None and code not in TRANSIENT_JOB_FAILURE_CODES
