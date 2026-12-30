"""What the account's vault classification last said that the writer should know.

Read by ``GET /vault/connection``. The pipeline records each pass on a
content-free :class:`~models.vault_pipeline_run.VaultPipelineRun` row; this
module answers two questions from those rows, in one round trip, and they are
about two different rows on purpose.

**Was the writer's key refused?** (#3595) Read from the latest *settled* pass
of any rung that spends the key (:data:`KEYED_STAGES`): classification, and
voice since ADR 0009's amendment of 2026-12-22, so a key refused on a voice
pass reads the same as one refused on a sort, and a later pass on either rung
is the newer verdict. Only a pass whose submit carried the writer's key counts
(#4156). A refused key's stored copy is deleted, so the next background pass
runs without one, and how it ends says nothing about a key it never spent. A row
recorded before the pipeline noted this counts, as it always did.
"Settled" excludes ``queued`` and ``attempted`` rows: a pass still in flight has
not answered, so it neither raises nor clears the notice. Any later keyed pass
that lands -- completed, incomplete, failed for another reason, or ambiguous --
supersedes the refusal, because it is newer evidence about the key in use now.
The one exception is a pass that failed for a *transient* reason -- Creek 0.29's
``busy``, another writer holding the vault's lock -- which stopped before it
reached any provider and so says nothing about the key either way: it is
skipped, and the verdict stays with the pass before it.

**Has the writing had its full sort?** (#3577) Read from the latest pass that
*landed labels*: ``completed`` or ``incomplete``. A failed or ambiguous pass
wrote nothing, so it must not mask the sort the writing really has -- a partial
sort followed by a refused key is still a partial sort. A classification no
model answered is persisted ``failed`` (#3817), so it lands nothing and never
reads as a sort here; a keyword sort an older build recorded ``incomplete``
still does.

The two can both be true at once and never contradict: one describes the work
already done, the other why the latest attempt at more of it stopped. Each is
one indexed lookup on ``(user_id, stage, id)``, sent as a single statement;
nothing here reads writing or calls out.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from sqlalchemy import ColumnElement, false, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import VaultJobFailureCode, VaultPipelineStage
from domain.vault_job_failure import TRANSIENT_JOB_FAILURE_CODES
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from schemas.vault_config import VaultClassificationState
from services.vault_classification_key import KEYED_STAGES

#: Outcomes whose pass wrote labels the writing now carries.
_LANDED: Final = frozenset(
    {VaultPipelineOutcome.COMPLETED.value, VaultPipelineOutcome.INCOMPLETE.value}
)

#: The outcomes a pass has answered with. Queued and attempted rows are not here.
_SETTLED: Final = _LANDED | {
    VaultPipelineOutcome.FAILED.value,
    VaultPipelineOutcome.AMBIGUOUS.value,
}


@dataclass(frozen=True)
class VaultClassificationStatus:
    """The two facts, each read from its own row.

    Attributes:
        key_rejected: The latest settled pass that carried the writer's own
            provider key (classify or voice) failed because that key was refused
            (Creek contract 0.26). A pass that ran without the key is not
            counted, nor is one that failed ``busy`` (0.29) before it reached a
            provider.
        landed_outcome: The outcome of the latest pass that landed labels, or
            ``None`` when none has.
    """

    key_rejected: bool
    landed_outcome: VaultPipelineOutcome | None

    def state(self, *, has_vault: bool) -> VaultClassificationState | None:
        """The sort state for an account that does, or does not, have a vault.

        No vault, no state: rows left from a vault since removed say nothing
        about one that is not there.
        """
        if not has_vault:
            return None
        if self.landed_outcome is None:
            return VaultClassificationState.NOT_RUN
        if self.landed_outcome is VaultPipelineOutcome.COMPLETED:
            return VaultClassificationState.COMPLETE
        return VaultClassificationState.INCOMPLETE


#: Reasons whose pass stopped before reaching a provider, so they say nothing about the key.
_SILENT_ON_THE_KEY: Final = tuple(code.value for code in TRANSIENT_JOB_FAILURE_CODES)


#: The rungs whose pass tests the writer's key, as stored stage values.
_KEYED_STAGE_VALUES: Final = tuple(sorted(stage.value for stage in KEYED_STAGES))


def _classify_rows_in(user_id: int, outcomes: frozenset[str]) -> tuple[ColumnElement[bool], ...]:
    """The filter selecting ``user_id``'s own classify rows whose outcome is in ``outcomes``."""
    return (
        col(VaultPipelineRun.user_id) == user_id,
        col(VaultPipelineRun.stage) == VaultPipelineStage.CLASSIFY.value,
        col(VaultPipelineRun.outcome).in_(outcomes),
    )


def _keyed_rows_settled(user_id: int) -> tuple[ColumnElement[bool], ...]:
    """The filter selecting ``user_id``'s own settled rows whose pass carried the writer's key.

    Not false, rather than true: a row recorded before ``keyed`` was noted holds
    ``NULL`` and counts.
    """
    return (
        col(VaultPipelineRun.user_id) == user_id,
        col(VaultPipelineRun.stage).in_(_KEYED_STAGE_VALUES),
        col(VaultPipelineRun.keyed).is_not(false()),
        col(VaultPipelineRun.outcome).in_(_SETTLED),
    )


async def classification_status(session: AsyncSession, user_id: int) -> VaultClassificationStatus:
    """Read both facts about ``user_id``'s own pipeline rows in one statement."""
    newest_first = col(VaultPipelineRun.id).desc()
    settled_code = (
        select(col(VaultPipelineRun.failure_code))
        .where(
            *_keyed_rows_settled(user_id),
            or_(
                col(VaultPipelineRun.failure_code).is_(None),
                col(VaultPipelineRun.failure_code).not_in(_SILENT_ON_THE_KEY),
            ),
        )
        .order_by(newest_first)
        .limit(1)
        .scalar_subquery()
    )
    landed_outcome = (
        select(col(VaultPipelineRun.outcome))
        .where(*_classify_rows_in(user_id, _LANDED))
        .order_by(newest_first)
        .limit(1)
        .scalar_subquery()
    )
    statement = select(settled_code, landed_outcome)
    code, landed = (await session.execute(statement)).one()
    return VaultClassificationStatus(
        key_rejected=code == VaultJobFailureCode.REQUEST_KEY_REJECTED.value,
        landed_outcome=None if landed is None else VaultPipelineOutcome(landed),
    )
