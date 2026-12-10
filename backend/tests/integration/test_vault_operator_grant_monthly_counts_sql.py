"""The monthly-counts route agrees with the SQL the runbook used to run (#3999).

``RECOVERY-RUNBOOK.md`` once told the operator to run :data:`_RUNBOOK_SQL`
read-only against production for the transparency report. The route replaced
it, so the SQL now lives here as the reference: seeded across a month boundary
in a migrated Postgres, the two must give the same numbers, reason by reason.

The one change from the runbook's text is the parameter: psql's ``DATE
:'month'`` becomes a bound ``CAST(:month AS DATE)`` naming the month's first
day. ``date_trunc`` on a ``date`` yields a timestamp read in the session's
zone, so the session runs in UTC, as the report's months are UTC months.
"""

from __future__ import annotations

from datetime import date
from typing import Final

import pytest
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from tests.helpers.feedback_triage import make_account
from tests.helpers.operator_grant_counts import (
    EXPECTED_COUNTS,
    SEEDED_MONTH,
    seed_month_boundary,
)

pytestmark = pytest.mark.integration

_RUNBOOK_SQL: Final = """
SELECT r.reason,
       COUNT(*) AS requested,
       COUNT(*) FILTER (WHERE r.requester_id IS NULL) AS given_by_the_writer,
       COUNT(o.id) AS opened,
       COUNT(d.id) AS declined
FROM vaultoperatorgrantevent r
LEFT JOIN vaultoperatorgrantevent o ON o.grant_id = r.grant_id AND o.event = 'opened'
LEFT JOIN vaultoperatorgrantevent d ON d.grant_id = r.grant_id AND d.event = 'declined'
WHERE r.event = 'requested'
  AND r.at >= date_trunc('month', CAST(:month AS DATE))
  AND r.at < date_trunc('month', CAST(:month AS DATE)) + INTERVAL '1 month'
GROUP BY r.reason
ORDER BY r.reason;
"""

_COUNTED: Final = ("requested", "given_by_the_writer", "opened", "declined")


async def _runbook_counts(session: AsyncSession, first_day: date) -> dict[str, dict[str, int]]:
    """The runbook's SQL, run in UTC: counts by reason, for reasons that had any."""
    await session.execute(text("SET LOCAL TIME ZONE 'UTC'"))
    result = await session.execute(text(_RUNBOOK_SQL), {"month": first_day})
    return {
        row.reason: {name: int(getattr(row, name)) for name in _COUNTED} for row in result.all()
    }


@pytest.mark.asyncio
async def test_the_route_and_the_runbook_sql_agree(
    pg_session: AsyncSession, pg_client: AsyncClient
) -> None:
    """Across a month boundary, every reason the SQL counts the route counts the same."""
    operator = await make_account(pg_session, "sql-counts-operator@example.com", admin=True)
    writer = await make_account(pg_session, "sql-counts-writer@example.com")
    await seed_month_boundary(pg_session, user_id=writer.user_id, operator_id=operator.user_id)

    sql = await _runbook_counts(pg_session, date.fromisoformat(f"{SEEDED_MONTH}-01"))
    response = await pg_client.get(
        "/admin/vault-operator-grants/monthly-counts",
        params={"month": SEEDED_MONTH},
        headers=operator.headers,
    )

    routed = {
        row["reason"]: {name: row[name] for name in _COUNTED} for row in response.json()["reasons"]
    }
    assert response.json()["reasons"] == EXPECTED_COUNTS
    assert sql
    assert {reason: routed[reason] for reason in sql} == sql
    silent = {reason: counts for reason, counts in routed.items() if reason not in sql}
    assert all(value == 0 for counts in silent.values() for value in counts.values())
