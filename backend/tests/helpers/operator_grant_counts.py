"""Operator-grant events seeded across a month boundary, for the monthly counts (#3999).

Rows go straight into ``vaultoperatorgrantevent`` -- the lifecycle is not under
test here, only how a month of it is counted -- so the seed can sit a request
on the last instant of one month and the first instant of the next.

January 2027 is the month under count. Around it:

* ``owner_requested_support`` -- given by the writer and opened; asked by an
  operator on the month's last microsecond and declined the next day; asked by
  an operator and still pending. Three requested, one given, one opened, one
  declined.
* ``security_incident`` -- asked on the month's first instant, opened and
  ended. One requested, one opened.
* ``owner_data_recovery`` -- asked on the last instant of December (opened in
  January) and on the first instant of February. Neither is January's, so the
  reason counts zero.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession

from domain.vault_access_log import VaultOperatorReason
from models.vault_operator_grant import GrantEventKind, VaultOperatorGrantEvent

#: The month the seed is built around, as the route takes it.
SEEDED_MONTH: Final = "2027-01"

_FIRST_INSTANT: Final = datetime(2027, 1, 1, tzinfo=UTC)
_NEXT_MONTH: Final = datetime(2027, 2, 1, tzinfo=UTC)
_LAST_INSTANT: Final = _NEXT_MONTH - timedelta(microseconds=1)
_MID_MONTH: Final = datetime(2027, 1, 15, 9, tzinfo=UTC)
_A_DAY: Final = timedelta(days=1)
_HOURS: Final = 2

_SUPPORT: Final = VaultOperatorReason.OWNER_REQUESTED_SUPPORT
_INCIDENT: Final = VaultOperatorReason.SECURITY_INCIDENT
_RECOVERY: Final = VaultOperatorReason.OWNER_DATA_RECOVERY

#: What the route answers for :data:`SEEDED_MONTH`, in the order it answers.
EXPECTED_COUNTS: Final = [
    {
        "reason": "owner_data_recovery",
        "requested": 0,
        "given_by_the_writer": 0,
        "opened": 0,
        "declined": 0,
    },
    {
        "reason": "owner_requested_support",
        "requested": 3,
        "given_by_the_writer": 1,
        "opened": 1,
        "declined": 1,
    },
    {
        "reason": "security_incident",
        "requested": 1,
        "given_by_the_writer": 0,
        "opened": 1,
        "declined": 0,
    },
]


@dataclass(frozen=True)
class _Grant:
    """One seeded grant: why, who asked (``None`` for the writer), and its steps."""

    reason: VaultOperatorReason
    operator_asked: bool
    steps: tuple[tuple[GrantEventKind, datetime], ...]


_SEED: Final = (
    _Grant(
        _SUPPORT,
        operator_asked=False,
        steps=((GrantEventKind.REQUESTED, _MID_MONTH), (GrantEventKind.OPENED, _MID_MONTH)),
    ),
    _Grant(
        _SUPPORT,
        operator_asked=True,
        steps=(
            (GrantEventKind.REQUESTED, _LAST_INSTANT),
            (GrantEventKind.DECLINED, _LAST_INSTANT + _A_DAY),
        ),
    ),
    _Grant(_SUPPORT, operator_asked=True, steps=((GrantEventKind.REQUESTED, _MID_MONTH),)),
    _Grant(
        _INCIDENT,
        operator_asked=True,
        steps=(
            (GrantEventKind.REQUESTED, _FIRST_INSTANT),
            (GrantEventKind.OPENED, _FIRST_INSTANT),
            (GrantEventKind.ENDED, _FIRST_INSTANT + _A_DAY),
        ),
    ),
    _Grant(
        _RECOVERY,
        operator_asked=True,
        steps=(
            (GrantEventKind.REQUESTED, _FIRST_INSTANT - timedelta(microseconds=1)),
            (GrantEventKind.OPENED, _FIRST_INSTANT),
        ),
    ),
    _Grant(_RECOVERY, operator_asked=True, steps=((GrantEventKind.REQUESTED, _NEXT_MONTH),)),
)


def seeded_grant_ids() -> list[str]:
    """The opaque ids the seed gives its grants, so a test can look for them in a response."""
    return [f"g_{index:032x}" for index in range(1, len(_SEED) + 1)]


async def seed_month_boundary(session: AsyncSession, *, user_id: int, operator_id: int) -> None:
    """Write :data:`_SEED`'s events for one account, then commit."""
    for grant_id, seeded in zip(seeded_grant_ids(), _SEED, strict=True):
        requester = operator_id if seeded.operator_asked else None
        session.add_all(
            VaultOperatorGrantEvent(
                grant_id=grant_id,
                user_id=user_id,
                event=kind.value,
                reason=seeded.reason.value,
                requester_id=requester,
                hours=_HOURS,
                at=at,
            )
            for kind, at in seeded.steps
        )
    await session.commit()
