"""The e2e lane's stage-row arrange writes one account's table and removes only its own."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from domain.creek_vault import CreekVaultClient, VaultPipelineStage
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services.creek_vault_pipeline import VaultPipelineTrigger
from services.creek_vault_pipeline_single import linker_prerequisites_met
from services.seed_run_activity import seed_run_sending
from services.upload_run_sweep import UPLOAD_RUN_IDLE_WINDOW, finish_quiet_upload_runs
from tests.e2e.pipeline_stage_rows import (
    ARRANGED_ROWS,
    StageRowsError,
    arrange,
    clear,
    require_lane_database_url,
    run,
    show,
)
from tests.helpers.feedback_triage import make_account

_OWNER = "e2e-owner@example.com"
_BYSTANDER = "e2e-bystander@example.com"
_OTHER_BATCH = "a-real-drained-upload"
_UNPRESSED_RUN = "a-run-nobody-pressed"


def _row(
    user_id: int, stage: VaultPipelineStage, outcome: VaultPipelineOutcome
) -> VaultPipelineRun:
    return VaultPipelineRun(
        user_id=user_id,
        stage=stage.value,
        trigger=VaultPipelineTrigger.JOURNAL_WRITE.value,
        outcome=outcome.value,
        attempt_count=0 if outcome is VaultPipelineOutcome.QUEUED else 1,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


async def _stages(session: AsyncSession, user_id: int) -> list[tuple[str, str]]:
    result = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .order_by(col(VaultPipelineRun.id))
        .execution_options(populate_existing=True)
    )
    return [(row.stage, row.outcome) for row in result.scalars().all()]


async def _batches(session: AsyncSession, user_id: int) -> list[str]:
    result = await session.execute(
        select(col(VaultBulkImportRun.batch_id)).where(col(VaultBulkImportRun.user_id) == user_id)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_arrange_writes_the_unfinished_ladder_for_the_named_account_only(
    db_session: AsyncSession,
) -> None:
    """The table's rows are the owner's; a bystander's ladder is left as it was."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)

    answer = await arrange(db_session, f"  {_OWNER.upper()} ")

    assert await _stages(db_session, owner.user_id) == [
        (stage.value, outcome.value) for stage, outcome, _made, _reason in ARRANGED_ROWS
    ]
    assert await _stages(db_session, bystander.user_id) == []
    assert isinstance(answer["from_id"], int)
    assert await show(db_session, _OWNER) == {
        "classify": {"outcome": "failed", "trigger": "bulk_import"},
        "embeddings": {"outcome": "failed", "trigger": "bulk_import"},
        "eddies": {"outcome": "ambiguous", "trigger": "bulk_import"},
        "threads": {"outcome": "completed", "trigger": "bulk_import"},
    }


@pytest.mark.asyncio
async def test_arrange_leaves_a_linker_pressable_and_the_cluster_stages_waiting(
    db_session: AsyncSession,
) -> None:
    """A classification landed once, so a linker may go; unfinished embeddings hold eddies."""
    owner = await make_account(db_session, _OWNER)

    await arrange(db_session, _OWNER)

    assert await linker_prerequisites_met(db_session, owner.user_id, VaultPipelineStage.EMBEDDINGS)
    assert not await linker_prerequisites_met(db_session, owner.user_id, VaultPipelineStage.EDDIES)


@pytest.mark.asyncio
async def test_arrange_records_the_accounts_uploads_as_drained(db_session: AsyncSession) -> None:
    """An earlier journey's upload no longer reads as a Seed run still sending."""
    owner = await make_account(db_session, _OWNER)
    db_session.add(
        UploadReceipt(
            user_id=owner.user_id,
            filename="earlier-journey.md",
            batch=None,
            external_id="earlier-journey",
            vault_ref="frag-earlier",
            destination="vault",
            vault_status="accepted",
            created_at=datetime.now(UTC),
        )
    )
    await db_session.commit()
    assert await seed_run_sending(db_session, owner.user_id) is True

    await arrange(db_session, _OWNER)

    assert await seed_run_sending(db_session, owner.user_id) is False


@pytest.mark.asyncio
async def test_arrange_leaves_the_sweep_no_earlier_upload_run_to_finish(
    db_session: AsyncSession,
) -> None:
    """A run an earlier journey never pressed must not start a whole pass mid-journey."""
    owner = await make_account(db_session, _OWNER)
    last_document = datetime.now(UTC)
    db_session.add(
        UploadReceipt(
            user_id=owner.user_id,
            filename="left-behind.md",
            batch=None,
            upload_run=_UNPRESSED_RUN,
            external_id="left-behind",
            vault_ref="frag-left-behind",
            destination="vault",
            vault_status="accepted",
            created_at=last_document,
        )
    )
    await db_session.commit()
    gone_quiet = last_document + UPLOAD_RUN_IDLE_WINDOW + timedelta(seconds=1)
    offered: list[int] = []

    async def note_the_offer(_session: AsyncSession, user_id: int) -> CreekVaultClient:
        offered.append(user_id)
        msg = "no vault in this test"
        raise ConnectionError(msg)

    factory = async_sessionmaker(db_session.bind, expire_on_commit=False)
    await finish_quiet_upload_runs(factory, note_the_offer, now=gone_quiet)
    assert offered == [owner.user_id]

    from_id = (await arrange(db_session, _OWNER))["from_id"]
    await finish_quiet_upload_runs(factory, note_the_offer, now=gone_quiet)
    assert offered == [owner.user_id]

    # Clearing the table does not hand the run back to the sweep.
    assert isinstance(from_id, int)
    await clear(db_session, _OWNER, from_id)
    await finish_quiet_upload_runs(factory, note_the_offer, now=gone_quiet)
    assert offered == [owner.user_id]


@pytest.mark.asyncio
async def test_arrange_refuses_while_a_pass_is_going(db_session: AsyncSession) -> None:
    """A going pass would refuse every press; the journey must wait it out instead."""
    owner = await make_account(db_session, _OWNER)
    db_session.add(_row(owner.user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.QUEUED))
    await db_session.commit()

    with pytest.raises(StageRowsError, match="drain"):
        await arrange(db_session, _OWNER)

    assert await _stages(db_session, owner.user_id) == [("classify", "queued")]


@pytest.mark.asyncio
async def test_clear_removes_what_the_journey_wrote_and_nothing_older_or_anyone_elses(
    db_session: AsyncSession,
) -> None:
    """Rows before the arrange, another account's rows and a real drained upload all stay."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)
    db_session.add(_row(owner.user_id, VaultPipelineStage.THREADS, VaultPipelineOutcome.COMPLETED))
    now = datetime.now(UTC)
    db_session.add(
        VaultBulkImportRun(
            user_id=owner.user_id,
            batch_id=_OTHER_BATCH,
            landed=2,
            state=BulkImportRunState.COMPLETED.value,
            started_at=now,
            finished_at=now,
        )
    )
    await db_session.commit()
    answer = await arrange(db_session, _OWNER)
    from_id = answer["from_id"]
    assert isinstance(from_id, int)
    # What the journey's own presses record, and a bystander's row written meanwhile.
    db_session.add(
        _row(owner.user_id, VaultPipelineStage.EMBEDDINGS, VaultPipelineOutcome.COMPLETED)
    )
    db_session.add(
        _row(bystander.user_id, VaultPipelineStage.CLASSIFY, VaultPipelineOutcome.COMPLETED)
    )
    await db_session.commit()

    assert await clear(db_session, _OWNER, from_id) == {"cleared_from": from_id}

    assert await _stages(db_session, owner.user_id) == [("threads", "completed")]
    assert await _stages(db_session, bystander.user_id) == [("classify", "completed")]
    assert await _batches(db_session, owner.user_id) == [_OTHER_BATCH]


@pytest.mark.asyncio
async def test_an_unknown_account_is_refused(db_session: AsyncSession) -> None:
    """Nothing is written for an email the lane database does not hold."""
    with pytest.raises(StageRowsError, match="no account"):
        await arrange(db_session, "nobody@example.com")


@pytest.mark.parametrize(
    "url",
    [
        "",
        "sqlite+aiosqlite:///./adepthood.db",
        "postgresql+asyncpg://localhost:5432/aptitude",
    ],
)
def test_any_database_but_the_lanes_throwaway_one_is_refused(
    monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    """The guard reads the database's own name; a default or shared one is never written."""
    monkeypatch.setenv("DATABASE_URL", url)

    with pytest.raises(StageRowsError, match="adepthood_e2e_"):
        require_lane_database_url()


@pytest.mark.asyncio
async def test_run_refuses_before_it_opens_a_connection(monkeypatch: pytest.MonkeyPatch) -> None:
    """A command against a database that is not the lane's fails without touching it."""
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://localhost:5432/aptitude")

    with pytest.raises(StageRowsError, match="adepthood_e2e_"):
        await run("arrange", _OWNER, None)
