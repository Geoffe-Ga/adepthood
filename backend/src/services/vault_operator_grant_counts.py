"""The monthly operator-grant counts for the transparency report (#3999).

How many operator grants were asked for in one calendar month (UTC), by
reason, and how many of those the writer gave themselves, how many opened and
how many the writer declined. It is the query ``RECOVERY-RUNBOOK.md`` once had
an operator run read-only against production, now served from an admin route
so the report needs no database console:

* a grant belongs to the month its ``requested`` event falls in -- from the
  month's first instant, up to but not including the next month's;
* ``given_by_the_writer`` is a request with no requester;
* ``opened`` and ``declined`` count those requests' own later events, whenever
  they happened (one of each at most, by the ``(grant_id, event)`` unique
  index, so the joins never multiply a row).

Numbers and the closed reason vocabulary only: nothing here reads an id, a
requester or a note into its answer, and every reason in the closed set is
answered, with zeros where there were none.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import MAXYEAR, MINYEAR, UTC, datetime
from typing import Final

from sqlalchemy import and_, case, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlmodel import col

from domain.vault_access_log import VaultOperatorReason
from models.vault_operator_grant import GrantEventKind, VaultOperatorGrantEvent

#: A report month as the route takes it: ``YYYY-MM``.
REPORT_MONTH_PATTERN: Final = r"^[0-9]{4}-(0[1-9]|1[0-2])$"

_MONTH_FORMAT: Final = "%Y-%m"
_DECEMBER: Final = 12


@dataclass(frozen=True)
class ReasonCounts:
    """One reason's numbers for one month."""

    reason: VaultOperatorReason
    requested: int
    given_by_the_writer: int
    opened: int
    declined: int


def month_window(month: str) -> tuple[datetime, datetime]:
    """The UTC instants a ``YYYY-MM`` month starts at and the next one starts at.

    Raises :class:`ValueError` for anything else, and for a month whose start
    or end falls outside what :class:`~datetime.datetime` can hold.
    """
    start = datetime.strptime(month, _MONTH_FORMAT).replace(tzinfo=UTC)
    if not MINYEAR <= start.year < MAXYEAR:
        msg = "month out of range"
        raise ValueError(msg)
    if start.month == _DECEMBER:
        return start, start.replace(year=start.year + 1, month=1)
    return start, start.replace(month=start.month + 1)


def _zeros(reason: VaultOperatorReason) -> ReasonCounts:
    return ReasonCounts(reason, requested=0, given_by_the_writer=0, opened=0, declined=0)


async def monthly_counts(session: AsyncSession, month: str) -> list[ReasonCounts]:
    """Every reason's counts for the grants requested in ``month``, ordered by reason."""
    start, end = month_window(month)
    requested = aliased(VaultOperatorGrantEvent)
    opened = aliased(VaultOperatorGrantEvent)
    declined = aliased(VaultOperatorGrantEvent)
    statement = (
        select(
            col(requested.reason),
            func.count(col(requested.id)),
            func.count(case((col(requested.requester_id).is_(None), 1))),
            func.count(col(opened.id)),
            func.count(col(declined.id)),
        )
        .outerjoin(
            opened,
            and_(
                col(opened.grant_id) == col(requested.grant_id),
                col(opened.event) == GrantEventKind.OPENED.value,
            ),
        )
        .outerjoin(
            declined,
            and_(
                col(declined.grant_id) == col(requested.grant_id),
                col(declined.event) == GrantEventKind.DECLINED.value,
            ),
        )
        .where(
            col(requested.event) == GrantEventKind.REQUESTED.value,
            col(requested.at) >= start,
            col(requested.at) < end,
        )
        .group_by(col(requested.reason))
    )
    counted = {
        reason: ReasonCounts(
            VaultOperatorReason(reason),
            requested=asked,
            given_by_the_writer=given,
            opened=opens,
            declined=declines,
        )
        for reason, asked, given, opens, declines in (await session.execute(statement)).all()
    }
    return [
        counted.get(reason.value, _zeros(reason))
        for reason in sorted(VaultOperatorReason, key=lambda reason: reason.value)
    ]
