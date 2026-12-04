"""The e2e Return arrange finishes exactly the named account's running arc, or fails loudly."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from domain.dates import ensure_aware
from domain.metta_return import is_return_complete
from models.metta_return_arc import MettaReturnArc
from tests.e2e.return_arc import FINISHED_DAYS_AGO, ReturnArcArrangeError, _require_env, finish
from tests.helpers.feedback_triage import make_account

_NOW = datetime(2026, 12, 4, 12, 0, tzinfo=UTC)


async def _arc(
    session: AsyncSession,
    user_id: int,
    *,
    paused_at: datetime | None = None,
    left_at: datetime | None = None,
) -> int:
    arc = MettaReturnArc(user_id=user_id, started_at=_NOW, paused_at=paused_at, left_at=left_at)
    session.add(arc)
    await session.commit()
    await session.refresh(arc)
    assert arc.id is not None
    return arc.id


@pytest.mark.asyncio
async def test_finish_carries_the_named_running_arc_past_week_five(
    db_session: AsyncSession,
) -> None:
    """The target's arc reads complete, unpaused; a bystander's does not move."""
    target = await make_account(db_session, "e2e-return@example.com")
    bystander = await make_account(db_session, "e2e-return-bystander@example.com")
    target_arc = await _arc(db_session, target.user_id, paused_at=_NOW)
    bystander_arc = await _arc(db_session, bystander.user_id)

    payload = await finish(db_session, "  E2E-Return@Example.com ", now=_NOW)

    started = _NOW - timedelta(days=FINISHED_DAYS_AGO)
    assert payload == {"user_id": target.user_id, "started_at": started.isoformat()}
    db_session.expire_all()
    finished = await db_session.get(MettaReturnArc, target_arc)
    untouched = await db_session.get(MettaReturnArc, bystander_arc)
    assert finished is not None
    assert untouched is not None
    assert ensure_aware(finished.started_at) == started
    assert finished.paused_at is None
    assert is_return_complete(finished.started_at, finished.paused_at, _NOW)
    assert ensure_aware(untouched.started_at) == _NOW


@pytest.mark.asyncio
async def test_finish_leaves_a_left_arc_alone_and_refuses(db_session: AsyncSession) -> None:
    """Only a running arc is finished; an account whose arc was left has none."""
    account = await make_account(db_session, "e2e-return-left@example.com")
    left = await _arc(db_session, account.user_id, left_at=_NOW)

    with pytest.raises(ReturnArcArrangeError, match="no running Return"):
        await finish(db_session, account.email, now=_NOW)

    db_session.expire_all()
    row = await db_session.get(MettaReturnArc, left)
    assert row is not None
    assert ensure_aware(row.started_at) == _NOW


@pytest.mark.asyncio
async def test_finish_refuses_an_address_nobody_holds(db_session: AsyncSession) -> None:
    """An arrange that finished nothing must not pass as one that worked."""
    with pytest.raises(ReturnArcArrangeError, match="no user is registered"):
        await finish(db_session, "nobody@example.com", now=_NOW)


def test_the_database_url_is_required(monkeypatch: pytest.MonkeyPatch) -> None:
    """No URL, no arrange -- rather than a default database."""
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(ReturnArcArrangeError, match="DATABASE_URL"):
        _require_env("DATABASE_URL")
