"""The monthly operator-grant counts for the transparency report, as an admin route (#3999).

``GET /admin/vault-operator-grants/monthly-counts?month=YYYY-MM`` replaces the
SQL the runbook used to have an operator run against production. Pinned here:

* For grants **requested** in that calendar month (UTC), one row per reason in
  the closed set -- zeros where there were none -- with ``requested``,
  ``given_by_the_writer``, ``opened`` and ``declined``.
* Numbers and the closed vocabulary only: no grant id, account id, requester
  or note anywhere in the answer.
* Admin only; a missing or malformed month is ``422``; an empty month is zeros.

That the route agrees with the runbook's own SQL is pinned against Postgres in
``tests/integration/test_vault_operator_grant_monthly_counts_sql.py``.
"""

from __future__ import annotations

from http import HTTPStatus
from pathlib import Path
from typing import Final

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from domain.vault_access_log import VaultOperatorReason
from tests.helpers.feedback_triage import make_account
from tests.helpers.operator_grant_counts import (
    EXPECTED_COUNTS,
    SEEDED_MONTH,
    seed_month_boundary,
    seeded_grant_ids,
)

_ROUTE: Final = "/admin/vault-operator-grants/monthly-counts"
_COUNT_FIELDS: Final = frozenset({"requested", "given_by_the_writer", "opened", "declined"})


async def _seeded(session: AsyncSession) -> tuple[dict[str, str], int, int]:
    """An operator and a writer with the boundary seed; the operator's headers and both ids."""
    operator = await make_account(session, "counts-operator@example.com", admin=True)
    writer = await make_account(session, "counts-writer@example.com")
    await seed_month_boundary(session, user_id=writer.user_id, operator_id=operator.user_id)
    return operator.headers, operator.user_id, writer.user_id


@pytest.mark.asyncio
async def test_a_month_is_counted_by_reason_from_its_requests(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Requests on the month's first and last instants count; either side of it does not."""
    headers, _, _ = await _seeded(db_session)

    response = await async_client.get(_ROUTE, params={"month": SEEDED_MONTH}, headers=headers)

    assert response.status_code == HTTPStatus.OK, response.text
    assert response.json() == {"month": SEEDED_MONTH, "reasons": EXPECTED_COUNTS}


@pytest.mark.asyncio
async def test_the_answer_is_numbers_and_the_closed_vocabulary_only(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """No grant id, account id or requester can be read out of the counts."""
    headers, operator_id, writer_id = await _seeded(db_session)

    response = await async_client.get(_ROUTE, params={"month": SEEDED_MONTH}, headers=headers)

    body = response.json()
    assert set(body) == {"month", "reasons"}
    for row in body["reasons"]:
        assert set(row) == {"reason", *_COUNT_FIELDS}
        assert row["reason"] in set(VaultOperatorReason)
        assert all(type(row[name]) is int for name in _COUNT_FIELDS)
    assert not any(grant_id in response.text for grant_id in seeded_grant_ids())
    assert f'"{operator_id}"' not in response.text
    assert f'"{writer_id}"' not in response.text


@pytest.mark.asyncio
async def test_a_month_with_no_grants_is_zeros_for_every_reason(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A quiet month is a report of zeros, not a ``404``."""
    headers, _, _ = await _seeded(db_session)

    response = await async_client.get(_ROUTE, params={"month": "2026-06"}, headers=headers)

    assert response.status_code == HTTPStatus.OK
    assert response.json() == {
        "month": "2026-06",
        "reasons": [
            {
                "reason": reason.value,
                "requested": 0,
                "given_by_the_writer": 0,
                "opened": 0,
                "declined": 0,
            }
            for reason in sorted(VaultOperatorReason, key=lambda reason: reason.value)
        ],
    }


@pytest.mark.asyncio
async def test_the_month_after_counts_only_its_own_request(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """February's first instant belongs to February, not January."""
    headers, _, _ = await _seeded(db_session)

    response = await async_client.get(_ROUTE, params={"month": "2027-02"}, headers=headers)

    requested = {row["reason"]: row["requested"] for row in response.json()["reasons"]}
    assert requested == {
        "owner_data_recovery": 1,
        "owner_requested_support": 0,
        "security_incident": 0,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [
        {},
        {"month": ""},
        {"month": "2027-1"},
        {"month": "2027-13"},
        {"month": "2027-00"},
        {"month": "2027-01-01"},
        {"month": "january"},
        {"month": "0000-01"},
        {"month": "9999-12"},
    ],
)
async def test_a_missing_or_malformed_month_is_422(
    async_client: AsyncClient, db_session: AsyncSession, params: dict[str, str]
) -> None:
    """Only a real calendar month, as ``YYYY-MM``, is counted."""
    operator = await make_account(db_session, "counts-strict@example.com", admin=True)

    response = await async_client.get(_ROUTE, params=params, headers=operator.headers)

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY


@pytest.mark.asyncio
async def test_a_writer_cannot_read_the_counts(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The counts are the operator's; a writer's bearer is refused."""
    writer = await make_account(db_session, "counts-curious@example.com")

    response = await async_client.get(
        _ROUTE, params={"month": SEEDED_MONTH}, headers=writer.headers
    )

    assert response.status_code == HTTPStatus.FORBIDDEN
    assert "reasons" not in response.text


@pytest.mark.asyncio
async def test_no_bearer_cannot_read_the_counts(async_client: AsyncClient) -> None:
    """Without a session the route answers nothing."""
    response = await async_client.get(_ROUTE, params={"month": SEEDED_MONTH})

    assert response.status_code == HTTPStatus.UNAUTHORIZED


def test_the_runbook_calls_the_route_instead_of_running_sql() -> None:
    """The recovery runbook's monthly count names this route, and no SQL against production."""
    runbook = (Path(__file__).resolve().parents[2] / "RECOVERY-RUNBOOK.md").read_text(
        encoding="utf-8"
    )
    section = runbook.split("### Monthly count for the transparency report", 1)[1]
    section = section.split("\n#", 1)[0]

    assert f"`GET {_ROUTE}?month=YYYY-MM`" in section
    assert "vaultoperatorgrantevent r" not in runbook
    assert "```sql" not in section
