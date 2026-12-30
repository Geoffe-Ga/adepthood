"""The e2e lane's stage-row arrange writes one account's table and removes only its own."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import (
    CreekVaultClient,
    VaultJobFailureCode,
    VaultPipelineStage,
    VaultUploadStatus,
)
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import vault_bulk_import_run
from services.creek_vault_pipeline import VaultPipelineTrigger
from services.creek_vault_pipeline_single import linker_prerequisites_met
from services.seed_run_activity import seed_run_sending
from services.upload_run_sweep import UPLOAD_RUN_IDLE_WINDOW, finish_quiet_upload_runs
from services.vault_classification_status import classification_status
from tests.e2e.pipeline_stage_rows import (
    ARRANGED_ROWS,
    LANDED_SORT,
    REFUSED_VOICE,
    VOICE_ROW,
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
_QUIET_RUN = "an-earlier-journeys-quiet-run"
_SENDING_RUN = "an-earlier-journeys-recent-run"
#: Far enough past every receipt written here that the sweep reads each run as quiet.
_LONG_AFTER = UPLOAD_RUN_IDLE_WINDOW + timedelta(minutes=1)


class _SweepResolver:
    """Note each account the sweep would start a pass for, and start none."""

    def __init__(self) -> None:
        """Start with nobody asked for."""
        self.asked: list[int] = []

    async def __call__(self, _session: AsyncSession, user_id: int) -> CreekVaultClient:
        """Record the account, then refuse, so the sweep starts nothing."""
        self.asked.append(user_id)
        msg = "the sweep would have started this account's pass"
        raise LookupError(msg)


def _run_receipt(user_id: int, upload_run: str, at: datetime) -> UploadReceipt:
    """One accepted document an upload run landed at ``at``."""
    return UploadReceipt(
        user_id=user_id,
        filename="earlier-journey.md",
        batch=None,
        external_id=f"{upload_run}-doc",
        vault_ref=f"frag-{upload_run}",
        destination="vault",
        vault_status=VaultUploadStatus.ACCEPTED.value,
        upload_run=upload_run,
        created_at=at,
    )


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
async def test_arrange_with_voice_adds_a_voice_pass_no_model_could_run(
    db_session: AsyncSession,
) -> None:
    """The voice journey's table: the same ladder, and a voice row waiting for AI (#3816)."""
    owner = await make_account(db_session, _OWNER)

    await arrange(db_session, _OWNER, voice=True)

    assert await _stages(db_session, owner.user_id) == [
        (stage.value, outcome.value) for stage, outcome, _made, _reason in ARRANGED_ROWS
    ] + [("voice", "failed")]
    assert VOICE_ROW[3] is VaultJobFailureCode.INFERENCE_UNAVAILABLE
    assert (await show(db_session, _OWNER))["voice"] == {
        "outcome": "failed",
        "trigger": "bulk_import",
    }
    assert await linker_prerequisites_met(db_session, owner.user_id, VaultPipelineStage.VOICE)


@pytest.mark.asyncio
async def test_a_refused_voice_pass_raises_the_key_notice_and_a_landed_sort_clears_it(
    db_session: AsyncSession,
) -> None:
    """The refused-key journey's two rows, read by the service behind the notice (#4132)."""
    owner = await make_account(db_session, _OWNER)

    first = await arrange(db_session, _OWNER, keyed_pass=REFUSED_VOICE)

    assert await _stages(db_session, owner.user_id) == [("voice", "failed")]
    assert (await classification_status(db_session, owner.user_id)).key_rejected is True

    await arrange(db_session, _OWNER, keyed_pass=LANDED_SORT)

    assert await _stages(db_session, owner.user_id) == [
        ("voice", "failed"),
        ("classify", "completed"),
    ]
    assert (await classification_status(db_session, owner.user_id)).key_rejected is False

    from_id = first["from_id"]
    assert isinstance(from_id, int)
    await clear(db_session, _OWNER, from_id)
    assert await _stages(db_session, owner.user_id) == []
    assert await _batches(db_session, owner.user_id) == []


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
async def test_arrange_leaves_no_earlier_upload_run_for_the_sweep_to_start(
    db_session: AsyncSession,
) -> None:
    """An earlier journey's unpressed runs never start a bulk pass beside the presses.

    The recovery loop's sweep starts the pass of every upload run that went quiet
    unpressed (#3810). Left alone, an earlier Seed journey's run goes quiet ten
    minutes on, in the middle of this journey, and its ``bulk_import`` pass is
    the "other step running" every press is then refused for. A bystander's run
    is still the sweep's to start.
    """
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)
    now = datetime.now(UTC)
    db_session.add(_run_receipt(owner.user_id, _QUIET_RUN, now - _LONG_AFTER))
    db_session.add(_run_receipt(owner.user_id, _SENDING_RUN, now))
    db_session.add(_run_receipt(bystander.user_id, _QUIET_RUN, now - _LONG_AFTER))
    await db_session.commit()

    answer = await arrange(db_session, _OWNER)
    resolver = _SweepResolver()
    factory = vault_bulk_import_run.factory_for(db_session)
    await finish_quiet_upload_runs(factory, resolver, now=now + _LONG_AFTER)

    assert resolver.asked == [bystander.user_id]
    from_id = answer["from_id"]
    assert isinstance(from_id, int)
    await clear(db_session, _OWNER, from_id)
    await finish_quiet_upload_runs(factory, resolver, now=now + _LONG_AFTER)
    assert resolver.asked == [bystander.user_id, bystander.user_id]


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
