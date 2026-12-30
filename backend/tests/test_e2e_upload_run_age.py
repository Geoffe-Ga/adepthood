"""The e2e lane's upload-run ager moves one run past the sweep's idle window, and only it."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.corpus_import import ImportDestination
from domain.creek_vault import VaultUploadStatus
from models.upload_receipt import UploadReceipt
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from services.upload_run_sweep import UPLOAD_RUN_IDLE_WINDOW
from tests.e2e.upload_run_age import (
    UploadRunAgeError,
    age,
    require_lane_database_url,
    show,
)
from tests.helpers.feedback_triage import make_account

_OWNER = "e2e-ager-owner@example.com"
_BYSTANDER = "e2e-ager-bystander@example.com"
_RUN = "seed-run-left-midway"
_OTHER_RUN = "seed-run-still-going"
_NOW = datetime(2026, 12, 11, 12, 0, tzinfo=UTC)
_LANDED = 2


def _receipt(user_id: int, upload_run: str, external_id: str) -> UploadReceipt:
    return UploadReceipt(
        user_id=user_id,
        filename=f"{external_id}.md",
        external_id=external_id,
        destination=ImportDestination.VAULT.value,
        vault_status=VaultUploadStatus.ACCEPTED.value,
        upload_run=upload_run,
        created_at=_NOW,
    )


def _naive(moment: datetime) -> datetime:
    """Compare instants across SQLite's naive and PostgreSQL's aware reads."""
    return moment.astimezone(UTC).replace(tzinfo=None) if moment.tzinfo else moment


async def _created(session: AsyncSession, user_id: int, upload_run: str) -> list[datetime]:
    result = await session.execute(
        select(col(UploadReceipt.created_at))
        .where(col(UploadReceipt.user_id) == user_id)
        .where(col(UploadReceipt.upload_run) == upload_run)
        .execution_options(populate_existing=True)
    )
    return [_naive(moment) for moment in result.scalars().all()]


@pytest.mark.asyncio
async def test_age_moves_only_the_named_run_of_the_named_account_past_the_idle_window(
    db_session: AsyncSession,
) -> None:
    """The run the spec left is quiet to the sweep; its other run and a bystander's are not."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)
    db_session.add_all(
        [
            _receipt(owner.user_id, _RUN, "owner-a"),
            _receipt(owner.user_id, _RUN, "owner-b"),
            _receipt(owner.user_id, _OTHER_RUN, "owner-c"),
            _receipt(bystander.user_id, _RUN, "bystander-a"),
        ]
    )
    await db_session.commit()

    answer = await age(db_session, f"  {_OWNER.upper()} ", _RUN, now=_NOW)

    assert answer == {"aged": _LANDED}
    aged = await _created(db_session, owner.user_id, _RUN)
    assert len(aged) == _LANDED
    assert all(moment <= _naive(_NOW - UPLOAD_RUN_IDLE_WINDOW) for moment in aged)
    assert await _created(db_session, owner.user_id, _OTHER_RUN) == [_naive(_NOW)]
    assert await _created(db_session, bystander.user_id, _RUN) == [_naive(_NOW)]


@pytest.mark.asyncio
async def test_age_refuses_a_run_the_account_never_sent(db_session: AsyncSession) -> None:
    """A spec that names the wrong run fails here, not as a sweep that never fires."""
    await make_account(db_session, _OWNER)

    with pytest.raises(UploadRunAgeError, match="no receipts"):
        await age(db_session, _OWNER, _RUN, now=_NOW)


@pytest.mark.asyncio
async def test_age_refuses_an_unknown_account(db_session: AsyncSession) -> None:
    """The lane account is resolved by email or the command stops."""
    with pytest.raises(UploadRunAgeError, match="no account"):
        await age(db_session, _OWNER, _RUN, now=_NOW)


@pytest.mark.asyncio
async def test_show_answers_none_before_the_sweep_and_the_run_once_started(
    db_session: AsyncSession,
) -> None:
    """The stored outcome the spec reads: no run until the sweep starts one for this batch."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)
    db_session.add(
        VaultBulkImportRun(
            user_id=bystander.user_id,
            batch_id=_RUN,
            landed=1,
            state=BulkImportRunState.COMPLETED.value,
            started_at=_NOW,
            finished_at=_NOW,
        )
    )
    await db_session.commit()

    assert await show(db_session, _OWNER, _RUN) == {"run": None}

    db_session.add(
        VaultBulkImportRun(
            user_id=owner.user_id,
            batch_id=_RUN,
            landed=_LANDED,
            state=BulkImportRunState.COMPLETED.value,
            started_at=_NOW,
            finished_at=_NOW + timedelta(minutes=1),
        )
    )
    await db_session.commit()

    assert await show(db_session, _OWNER, _RUN) == {
        "run": {"landed": _LANDED, "state": BulkImportRunState.COMPLETED.value}
    }


@pytest.mark.parametrize(
    "url",
    [
        "",
        "postgresql://aptitude@localhost/aptitude",
        "postgresql://aptitude@localhost/adepthood_prod",
    ],
)
def test_only_a_throwaway_lane_database_is_ever_written(
    url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The ager rewrites timestamps, so it refuses every database but the lane's own."""
    monkeypatch.setenv("DATABASE_URL", url)

    with pytest.raises(UploadRunAgeError, match="adepthood_e2e_"):
        require_lane_database_url()
