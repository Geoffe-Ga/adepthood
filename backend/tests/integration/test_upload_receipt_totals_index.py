"""The dashboard's sent totals on the migrated Postgres schema, at a whole life's scale (#3883).

An account that imports its digital life and re-imports it holds thousands of
receipts, several per document. ``totals.sent`` counts each document once, by
its newest receipt, reading the account's slice of ``ix_uploadreceipt_user_id_id``.
This lane proves Postgres's planner reads that index, never the whole table,
for 10,000 receipts of one account beside other accounts' rows -- the SQLite
lane's plan says nothing about the deployed database.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Final

import pytest
from sqlalchemy import insert, text
from sqlalchemy.ext.asyncio import AsyncSession

from models.upload_receipt import ACCOUNT_RECEIPTS_INDEX, UploadReceipt
from models.user import User
from services.vault_pipeline_dashboard import sent_totals_statement

pytestmark = pytest.mark.integration

#: 10,000 receipts for one account: 4,000 documents sent twice, then 2,000 once.
_RESENT: Final = 4000
_ONCE: Final = 2000
_RECEIPTS: Final = 10_000
_ATTEMPTS: Final = ("degraded", "accepted")
#: Other accounts' receipts in the same table, none of them counted: a table
#: where one account is a tenth of the rows, as one is among many.
_OTHER_ACCOUNTS: Final = 9


async def _user(session: AsyncSession, email: str) -> int:
    """Persist one account and return its id."""
    user = User(email=email, password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.flush()
    assert user.id is not None
    return user.id


def _row(user_id: int, document: str, vault_status: str) -> dict[str, Any]:
    """One receipt's columns, for a bulk insert."""
    return {
        "user_id": user_id,
        "filename": "bulk.md",
        "batch": None,
        "external_id": f"adepthood-upload-{user_id}-{document}",
        "vault_ref": None,
        "destination": "vault",
        "vault_status": vault_status,
        "created_at": datetime.now(UTC),
    }


@pytest.mark.asyncio
async def test_sent_totals_walk_the_document_index_at_ten_thousand_receipts(
    pg_session: AsyncSession,
) -> None:
    """Counted once per document, newest receipt wins, and never by a scan of the table."""
    mine = await _user(pg_session, "totals-mine@example.com")
    others = [
        await _user(pg_session, f"totals-other-{index}@example.com")
        for index in range(_OTHER_ACCOUNTS)
    ]
    rows = [_row(mine, f"r{i}", status) for i in range(_RESENT) for status in _ATTEMPTS]
    rows += [_row(mine, f"o{i}", "degraded") for i in range(_ONCE)]
    assert len(rows) == _RECEIPTS
    rows += [_row(other, f"t{i}", "degraded") for other in others for i in range(_RECEIPTS)]
    await pg_session.execute(insert(UploadReceipt), rows)
    await pg_session.execute(text("ANALYZE uploadreceipt"))

    result = await pg_session.execute(sent_totals_statement(mine))
    counted: dict[str, int] = {row.vault_status: row.documents for row in result.all()}
    plan = await _plan(pg_session, mine)

    assert counted == {"accepted": _RESENT, "degraded": _ONCE}
    assert ACCOUNT_RECEIPTS_INDEX in plan, plan
    assert "Seq Scan on uploadreceipt" not in plan, plan


async def _plan(session: AsyncSession, user_id: int) -> str:
    """Postgres's plan for the totals query, as text."""
    connection = await session.connection()
    compiled = sent_totals_statement(user_id).compile(
        dialect=connection.dialect, compile_kwargs={"literal_binds": True}
    )
    result = await session.execute(text(f"EXPLAIN {compiled}"))
    return "\n".join(str(line) for line in result.scalars())
