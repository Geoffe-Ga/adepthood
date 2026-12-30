r"""Arrange, inspect and clear the lane owner's stage rows for the dashboard's stage table.

Run from ``backend`` with ``PYTHONPATH=src`` and ``DATABASE_URL`` naming the
lane's throwaway database::

    python -m tests.e2e.pipeline_stage_rows arrange --email <EMAIL>
        [--with-voice | --keyed-pass <refused-voice|landed-sort>]
    python -m tests.e2e.pipeline_stage_rows show --email <EMAIL>
    python -m tests.e2e.pipeline_stage_rows clear --email <EMAIL> --from-id <ID>

The Corpus dashboard's stage table gives a row its own "Retry" or "Complete"
only when that stage is short of done, and a stage is short of done only after
a pass over a real vault went wrong -- a 13,000-fragment vault that ran out of
its deadline, in the report this table was built for. The lane's vault answers
every pass cleanly, so the wire cannot produce those rows. ``arrange`` writes
them: a classification that landed and then one no model could run, embeddings
not finished, eddies unconfirmed, threads done. It also records
the lane account's uploads as drained (a completed bulk import run), because an
earlier journey's uploads otherwise read as a Seed run still sending and every
press is held back for it (#3855). ``--with-voice`` adds a voice pass no model
could run (#3816), the row the Voice line journey presses with the owner's key.
``--keyed-pass`` writes one pass that spent the writer's own key instead of the
table (#4132): a voice pass their AI provider refused the key on, or a sort that
landed with it. The lane vault calls no provider, so no pass over the wire is
ever refused.

An earlier Seed journey can also leave an upload run its client never pressed
for. The recovery loop's sweep starts that run's ``bulk_import`` pass once its
newest receipt is ten minutes old (#3810) -- on the lane's wall clock, so in
the middle of whichever journey is running then. A pass going beside this
journey's presses is the "another step is running" a press is rightly refused
for, or it climbs a stage the journey asserts was left alone. So ``arrange``
also records each such run as pressed and finished (a completed bulk import
run under that run's own id), and the sweep has nothing of this account's left
to start.

Only enum state, counts and batch ids are written. ``clear`` removes what
``arrange`` wrote for the table and everything the journey's own presses
recorded after it (rows at or past ``--from-id``, and the drained marker), so
the next journey on this account meets no stage window this one closed. The
earlier runs stay recorded as pressed: clearing them would hand them back to
the sweep, and their passes would start inside the next journey instead. No
request-path function is replaced: the presses that follow cross the ordinary
screen, client, route, pipeline and vault.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import uuid4

from sqlalchemy import and_, delete, exists, func
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select

from database import normalize_database_url
from domain.creek_vault import VaultJobFailureCode, VaultPipelineStage
from models import User
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline import VaultPipelineTrigger

ARRANGE_COMMAND = "arrange"
SHOW_COMMAND = "show"
CLEAR_COMMAND = "clear"

#: The batch ids this module's drained markers carry, so ``clear`` removes its own and no other.
DRAINED_BATCH_PREFIX = "stage-table-e2e-"

#: What the finished threads pass made: a count in the thousands, as the
#: report this table was built for showed one, so the row proves its grouping.
THREADS_MADE = 13_144

#: Why the arranged classification failed: no model could run it (#3817).
NO_MODEL = VaultJobFailureCode.INFERENCE_UNAVAILABLE

#: What the table shows after ``arrange``, oldest row first: the newest row of
#: each stage is the one the dashboard reads. Each is a stage, how its pass
#: ended, what it made, and why it failed when it named a reason.
ARRANGED_ROWS: tuple[
    tuple[VaultPipelineStage, VaultPipelineOutcome, int, VaultJobFailureCode | None], ...
] = (
    (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED, 0, None),
    (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.FAILED, 0, NO_MODEL),
    (VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.FAILED, 0, None),
    (VaultPipelineStage.EDDIES, VaultPipelineOutcome.AMBIGUOUS, 0, None),
    (VaultPipelineStage.THREADS, VaultPipelineOutcome.COMPLETED, THREADS_MADE, None),
)

#: The voice journey's extra row: a voice pass no model could run (#3816), so
#: the Voice line waits for AI and its Retry asks for the owner's key.
VOICE_ROW: tuple[VaultPipelineStage, VaultPipelineOutcome, int, VaultJobFailureCode | None] = (
    VaultPipelineStage.VOICE,
    VaultPipelineOutcome.FAILED,
    0,
    NO_MODEL,
)

#: The two answers a pass that spent the writer's key can be arranged with (#4132).
REFUSED_VOICE = "refused-voice"
LANDED_SORT = "landed-sort"

#: The one row each writes: the refusal Settings names, and the newer pass that clears it.
KEYED_PASSES: dict[
    str, tuple[VaultPipelineStage, VaultPipelineOutcome, int, VaultJobFailureCode | None]
] = {
    REFUSED_VOICE: (
        VaultPipelineStage.VOICE,
        VaultPipelineOutcome.FAILED,
        0,
        VaultJobFailureCode.REQUEST_KEY_REJECTED,
    ),
    LANDED_SORT: (VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED, 0, None),
}

_GOING = (VaultPipelineOutcome.QUEUED.value, VaultPipelineOutcome.ATTEMPTED.value)

#: What an earlier journey's unpressed run is recorded as having landed: this
#: lane wove none of its documents, it only keeps the sweep from starting it.
EARLIER_RUN_LANDED = 0


class StageRowsError(RuntimeError):
    """The lane account's stage rows cannot be arranged as asked."""


async def _owner_id(session: AsyncSession, email: str) -> int:
    """Resolve the lane account by its normalised email."""
    owner = (
        await session.execute(select(User).where(User.email == email.strip().lower()))
    ).scalar_one_or_none()
    if owner is None or owner.id is None:
        msg = "no account with that email exists in the lane database"
        raise StageRowsError(msg)
    return owner.id


def _finished_run(user_id: int, batch_id: str, landed: int, at: datetime) -> VaultBulkImportRun:
    """A bulk import run recorded as pressed and finished at ``at``."""
    return VaultBulkImportRun(
        user_id=user_id,
        batch_id=batch_id,
        landed=landed,
        state=BulkImportRunState.COMPLETED.value,
        started_at=at,
        finished_at=at,
    )


async def _unpressed_upload_runs(session: AsyncSession, user_id: int) -> list[str]:
    """This account's upload runs no bulk import run was pressed for: the sweep's to start."""
    run_id = col(UploadReceipt.upload_run)
    pressed = exists().where(
        and_(
            col(VaultBulkImportRun.user_id) == user_id,
            col(VaultBulkImportRun.batch_id) == run_id,
        )
    )
    result = await session.execute(
        select(run_id)
        .where(col(UploadReceipt.user_id) == user_id, run_id.is_not(None), ~pressed)
        .distinct()
        .order_by(run_id)
    )
    return [upload_run for upload_run in result.scalars().all() if upload_run is not None]


def _stage_rows(user_id: int, *, voice: bool, keyed_pass: str | None) -> list[VaultPipelineRun]:
    """The rows one ``arrange`` writes, oldest first."""
    chosen = ARRANGED_ROWS + ((VOICE_ROW,) if voice else ())
    # #4156 adds a ``keyed`` column that says which passes carried the writer's
    # key. SQLModel ignores the value until the model has that column.
    noted: dict[str, bool] = {}
    if keyed_pass is not None:
        chosen = (KEYED_PASSES[keyed_pass],)
        noted = {"keyed": True}
    return [
        VaultPipelineRun(
            user_id=user_id,
            stage=stage.value,
            trigger=VaultPipelineTrigger.BULK_IMPORT.value,
            outcome=outcome.value,
            failure_code=None if reason is None else reason.value,
            fragments_seen=made,
            fragments_touched=made,
            fragments_lost=0,
            **noted,
        )
        for stage, outcome, made, reason in chosen
    ]


async def arrange(
    session: AsyncSession, email: str, *, voice: bool = False, keyed_pass: str | None = None
) -> dict[str, object]:
    """Write the unfinished ladder and the drained markers; answer the first row's id.

    ``voice`` adds :data:`VOICE_ROW` after the ladder. ``keyed_pass`` names one of
    :data:`KEYED_PASSES` to write in place of the ladder.
    """
    user_id = await _owner_id(session, email)
    going = await session.execute(
        select(col(VaultPipelineRun.id))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.outcome).in_(_GOING))
        .limit(1)
    )
    if going.first() is not None:
        msg = "the lane must drain its going pass before the table is arranged"
        raise StageRowsError(msg)
    rows = _stage_rows(user_id, voice=voice, keyed_pass=keyed_pass)
    now = datetime.now(UTC)
    earlier = await _unpressed_upload_runs(session, user_id)
    session.add_all(rows)
    session.add_all(
        _finished_run(user_id, upload_run, EARLIER_RUN_LANDED, now) for upload_run in earlier
    )
    session.add(_finished_run(user_id, f"{DRAINED_BATCH_PREFIX}{uuid4().hex}", 1, now))
    await session.commit()
    return {"from_id": min(row.id for row in rows if row.id is not None)}


async def show(session: AsyncSession, email: str) -> dict[str, object]:
    """The newest row of each stage: its outcome and the scope it ran under."""
    user_id = await _owner_id(session, email)
    newest = (
        select(func.max(col(VaultPipelineRun.id)))
        .where(col(VaultPipelineRun.user_id) == user_id)
        .group_by(col(VaultPipelineRun.stage))
    )
    result = await session.execute(
        select(VaultPipelineRun).where(col(VaultPipelineRun.id).in_(newest))
    )
    return {
        row.stage: {"outcome": row.outcome, "trigger": row.trigger}
        for row in result.scalars().all()
    }


async def clear(session: AsyncSession, email: str, from_id: int) -> dict[str, object]:
    """Remove this account's rows at or past ``from_id`` and this module's drained markers."""
    user_id = await _owner_id(session, email)
    await session.execute(
        delete(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .where(col(VaultPipelineRun.id) >= from_id)
    )
    await session.execute(
        delete(VaultBulkImportRun)
        .where(col(VaultBulkImportRun.user_id) == user_id)
        .where(col(VaultBulkImportRun.batch_id).startswith(DRAINED_BATCH_PREFIX))
    )
    await session.commit()
    return {"cleared_from": from_id}


def require_lane_database_url() -> str:
    """The lane's throwaway database, or a refusal: no other database is ever written."""
    url = os.environ.get("DATABASE_URL", "").strip()
    if not urlsplit(url).path.removeprefix("/").startswith("adepthood_e2e_"):
        msg = "a throwaway adepthood_e2e_ DATABASE_URL is required"
        raise StageRowsError(msg)
    return normalize_database_url(url)


async def run(
    command: str,
    email: str,
    from_id: int | None,
    *,
    voice: bool = False,
    keyed_pass: str | None = None,
) -> dict[str, object]:
    """Run one command against the lane database; the two options reach ``arrange`` alone."""
    engine = create_async_engine(require_lane_database_url(), poolclass=NullPool)
    try:
        async with AsyncSession(engine, expire_on_commit=False) as session:
            if command == ARRANGE_COMMAND:
                return await arrange(session, email, voice=voice, keyed_pass=keyed_pass)
            if command == SHOW_COMMAND:
                return await show(session, email)
            if from_id is None:
                msg = f"{CLEAR_COMMAND} needs --from-id, the id {ARRANGE_COMMAND} answered"
                raise StageRowsError(msg)
            return await clear(session, email, from_id)
    finally:
        await engine.dispose()


def main() -> None:
    """Arrange, show or clear the lane owner's content-free stage rows."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=[ARRANGE_COMMAND, SHOW_COMMAND, CLEAR_COMMAND])
    parser.add_argument("--email", required=True)
    parser.add_argument("--from-id", type=int, default=None)
    rows = parser.add_mutually_exclusive_group()
    rows.add_argument("--with-voice", action="store_true")
    rows.add_argument("--keyed-pass", choices=sorted(KEYED_PASSES), default=None)
    args = parser.parse_args()
    answer = asyncio.run(
        run(
            args.command,
            args.email,
            args.from_id,
            voice=args.with_voice,
            keyed_pass=args.keyed_pass,
        )
    )
    sys.stdout.write(json.dumps(answer) + "\n")


if __name__ == "__main__":
    main()
