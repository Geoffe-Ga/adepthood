"""The same explicit step-lease SQL/CAS contract for SQLite and migrated Postgres.

Expected results describe ownership policy, independently of the SQL expression.
Every case runs the real committing UPDATE a request's first step takes
(:func:`services.creek_vault_pipeline_lease.claim_run_for_step`, #3994);
rejected claims must leave the previous owner, timestamp and check untouched.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from models.user import User
from models.vault_pipeline_run import VaultPipelineOutcome as Outcome
from models.vault_pipeline_run import VaultPipelineRun
from services.creek_vault_pipeline_lease import LeaseTarget, StepClaim, claim_run_for_step

_NOW = datetime(2026, 10, 25, 8, tzinfo=UTC)
_STALE_AFTER = timedelta(minutes=2)
_CUTOFF = _NOW - _STALE_AFTER
_SELF = "11111111-1111-4111-8111-111111111111"
_FOREIGN = "22222222-2222-4222-8222-222222222222"
_LIVE = timedelta(microseconds=1)
_STALE = -_LIVE
_HOLD_UNTIL = _NOW + timedelta(minutes=1)


@dataclass(frozen=True)
class ClaimCase:
    """One target ownership/state and its manually specified admission decision."""

    name: str
    outcome: Outcome
    token: str | None
    age: timedelta | None
    allowed: bool
    target: Literal["correct", "other-user", "missing-run"] = "correct"


CLAIM_CASES = (
    ClaimCase("queued-unowned", Outcome.QUEUED, None, None, True),
    ClaimCase("attempted-unowned", Outcome.ATTEMPTED, None, None, True),
    ClaimCase("queued-foreign-live", Outcome.QUEUED, _FOREIGN, _LIVE, False),
    ClaimCase("attempted-foreign-live", Outcome.ATTEMPTED, _FOREIGN, _LIVE, False),
    ClaimCase("queued-foreign-stale", Outcome.QUEUED, _FOREIGN, _STALE, True),
    ClaimCase("attempted-foreign-stale", Outcome.ATTEMPTED, _FOREIGN, _STALE, True),
    ClaimCase("queued-cutoff-equal", Outcome.QUEUED, _FOREIGN, timedelta(), True),
    ClaimCase("attempted-cutoff-equal", Outcome.ATTEMPTED, _FOREIGN, timedelta(), True),
    ClaimCase("completed-unowned", Outcome.COMPLETED, None, None, False),
    ClaimCase("completed-foreign-stale", Outcome.COMPLETED, _FOREIGN, _STALE, False),
    ClaimCase("failed-unowned", Outcome.FAILED, None, None, False),
    ClaimCase("ambiguous-stale-token", Outcome.AMBIGUOUS, _FOREIGN, _STALE, False),
    ClaimCase("incomplete-unowned", Outcome.INCOMPLETE, None, None, False),
    ClaimCase("wrong-account", Outcome.ATTEMPTED, None, None, False, target="other-user"),
    ClaimCase("missing-run", Outcome.ATTEMPTED, None, None, False, target="missing-run"),
)


async def _users(session: AsyncSession) -> tuple[int, int]:
    """Seed real accounts so account-scoped CAS runs under foreign keys."""
    users = [User(email=f"lease-{uuid4()}@example.test", password_hash="x") for _ in range(2)]
    session.add_all(users)
    await session.flush()
    first, second = (user.id for user in users)
    assert isinstance(first, int)
    assert isinstance(second, int)
    return first, second


def _row(user_id: int, case: ClaimCase, *, stage: str = "classify") -> VaultPipelineRun:
    """Build only valid lease pairs and lifecycle attempt counts."""
    return VaultPipelineRun(
        user_id=user_id,
        stage=stage,
        outcome=case.outcome.value,
        attempt_count=0 if case.outcome is Outcome.QUEUED else 1,
        resume_claim_id=case.token,
        resume_claimed_at=None if case.age is None else _CUTOFF + case.age,
        fragments_seen=0,
        fragments_touched=0,
        fragments_lost=0,
    )


async def assert_claim_contract(session: AsyncSession, case: ClaimCase) -> None:
    """Run the real exact-account/run CAS on either dialect and inspect what it left."""
    user_id, other_user_id = await _users(session)
    row = _row(user_id, case)
    session.add(row)
    await session.commit()
    assert row.id is not None
    target = LeaseTarget(
        other_user_id if case.target == "other-user" else user_id,
        row.id + 1 if case.target == "missing-run" else row.id,
    )
    await session.refresh(row)
    original = row.resume_claim_id, row.resume_claimed_at, row.next_check_at
    claim = StepClaim(claim_id=_SELF, now=_NOW, stale_after=_STALE_AFTER, hold_until=_HOLD_UNTIL)

    assert await claim_run_for_step(session, target, claim) is case.allowed

    assert not session.in_transaction()
    await session.refresh(row)
    if case.allowed:
        assert row.resume_claim_id == _SELF
        assert row.resume_claimed_at is not None
        assert row.resume_claimed_at.replace(tzinfo=UTC) == _NOW
        assert row.next_check_at is not None
        assert row.next_check_at.replace(tzinfo=UTC) == _HOLD_UNTIL
    else:
        assert (row.resume_claim_id, row.resume_claimed_at, row.next_check_at) == original
    await session.commit()
