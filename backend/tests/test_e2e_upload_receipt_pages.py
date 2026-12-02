"""The e2e lane's receipt arrange writes one account's paging receipts and removes only those."""

from __future__ import annotations

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.upload_receipt import RECEIPT_VAULT_STATUSES, UploadReceipt
from services.vault_pipeline_dashboard import sent_totals_statement
from tests.e2e.upload_receipt_pages import (
    ARRANGED_RECEIPTS,
    REIMPORTED,
    ReceiptPagesError,
    arrange,
    clear,
    count,
    require_lane_database_url,
    run,
)
from tests.helpers.feedback_triage import make_account

_OWNER = "e2e-owner@example.com"
_BYSTANDER = "e2e-bystander@example.com"
#: More receipts than one dashboard page holds.
_PAGE = 100


async def _filenames(session: AsyncSession, user_id: int) -> list[str]:
    result = await session.execute(
        select(col(UploadReceipt.filename))
        .where(col(UploadReceipt.user_id) == user_id)
        .order_by(col(UploadReceipt.id))
    )
    return list(result.scalars().all())


def _receipt(user_id: int, filename: str, vault_status: str) -> UploadReceipt:
    return UploadReceipt(
        user_id=user_id,
        filename=filename,
        external_id=f"earlier-{filename}",
        destination="vault",
        vault_status=vault_status,
    )


@pytest.mark.asyncio
async def test_arrange_writes_more_than_a_page_of_receipts_for_fewer_documents(
    db_session: AsyncSession,
) -> None:
    """Every document twice, one resent after it went unconfirmed: one count per document."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)

    assert await arrange(db_session, f"  {_OWNER.upper()} ") == {"receipts": ARRANGED_RECEIPTS}

    assert len(await _filenames(db_session, owner.user_id)) == ARRANGED_RECEIPTS > _PAGE
    assert await _filenames(db_session, bystander.user_id) == []
    counted = await count(db_session, _OWNER)
    assert counted["sent"] == {
        "accepted": REIMPORTED + 1,
        "vault_unavailable": 0,
        "capability_unsupported": 0,
        "degraded": 0,
        "unsupported_source": 0,
    }


@pytest.mark.asyncio
async def test_count_agrees_with_the_servers_totals_query(db_session: AsyncSession) -> None:
    """Two ways to the same totals: the journey's second opinion is a real one."""
    owner = await make_account(db_session, _OWNER)
    db_session.add(_receipt(owner.user_id, "left.md", "degraded"))
    await db_session.commit()
    await arrange(db_session, _OWNER)

    result = await db_session.execute(sent_totals_statement(owner.user_id))
    served: dict[str, int] = {row.vault_status: row.documents for row in result.all()}

    sent = (await count(db_session, _OWNER))["sent"]
    assert isinstance(sent, dict)
    assert sent == {status: served.get(status, 0) for status in RECEIPT_VAULT_STATUSES}


@pytest.mark.asyncio
async def test_clear_removes_the_arranged_receipts_and_nothing_older_or_anyone_elses(
    db_session: AsyncSession,
) -> None:
    """A receipt from an earlier journey, and another account's, both stay."""
    owner = await make_account(db_session, _OWNER)
    bystander = await make_account(db_session, _BYSTANDER)
    db_session.add(_receipt(owner.user_id, "earlier-journey.md", "accepted"))
    await db_session.commit()
    await arrange(db_session, _OWNER)
    await arrange(db_session, _BYSTANDER)

    assert await clear(db_session, _OWNER) == {"cleared": True}

    assert await _filenames(db_session, owner.user_id) == ["earlier-journey.md"]
    assert len(await _filenames(db_session, bystander.user_id)) == ARRANGED_RECEIPTS


@pytest.mark.asyncio
async def test_an_unknown_account_is_refused(db_session: AsyncSession) -> None:
    """Nothing is written for an email the lane database does not hold."""
    with pytest.raises(ReceiptPagesError, match="no account"):
        await arrange(db_session, "nobody@example.com")


@pytest.mark.parametrize(
    "url",
    ["", "sqlite+aiosqlite:///./adepthood.db", "postgresql+asyncpg://localhost:5432/aptitude"],
)
def test_any_database_but_the_lanes_throwaway_one_is_refused(
    monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    """The guard reads the database's own name; a default or shared one is never written."""
    monkeypatch.setenv("DATABASE_URL", url)

    with pytest.raises(ReceiptPagesError, match="adepthood_e2e_"):
        require_lane_database_url()


@pytest.mark.asyncio
async def test_run_refuses_before_it_opens_a_connection(monkeypatch: pytest.MonkeyPatch) -> None:
    """A command against a database that is not the lane's fails without touching it."""
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://localhost:5432/aptitude")

    with pytest.raises(ReceiptPagesError, match="adepthood_e2e_"):
        await run("arrange", _OWNER)
