"""One account linking two Workshop accounts at the same moment, on a real PostgreSQL (#4176).

SQLite with one shared session can express neither a row lock nor two
transactions interleaving. Here each request has its own session, and both are
held at the point between "this account has no link" and "write one": the exact
interleaving in which a check with nothing holding the account lets both write.
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import TYPE_CHECKING

import pytest
from sqlmodel import col, select

from models.auth_identity import AuthIdentity
from services import workshop_link
from services.workshop_link import LinkOutcome, link_workshop_account
from tests.helpers.feedback_triage import make_account

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from tests.integration.session_per_request import SessionPerRequest

pytestmark = pytest.mark.integration

# How long a request about to write waits for its twin. Two that are not kept
# apart always meet; when one is held back, the other goes on once this runs out.
_RENDEZVOUS_SECONDS = 1.0
_WORKSHOP_USERS = ("user_2workshopAda", "user_2workshopBea")


def _hold_before_writing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Hold each write until both requests have passed the check, if both can."""
    write: Callable[..., Awaitable[bool]] = workshop_link._insert  # noqa: SLF001
    arrived: list[object] = []
    both_here = asyncio.Event()

    async def _held(*args: object) -> bool:
        arrived.append(args)
        if len(arrived) == len(_WORKSHOP_USERS):
            both_here.set()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(both_here.wait(), timeout=_RENDEZVOUS_SECONDS)
        return await write(*args)

    monkeypatch.setattr(workshop_link, "_insert", _held)


@pytest.mark.asyncio
async def test_an_account_is_linked_to_one_workshop_account_at_most(
    pair: SessionPerRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One request links; the other is told the account is already linked."""
    async with pair.factory() as session:
        account = await make_account(session, "workshop_race@example.com")
    _hold_before_writing(monkeypatch)

    async def _link(workshop_user: str) -> LinkOutcome:
        async with pair.factory() as session:
            return await link_workshop_account(session, account.user_id, workshop_user)

    outcomes = await asyncio.gather(*(_link(user) for user in _WORKSHOP_USERS))

    assert set(outcomes) == {LinkOutcome.LINKED, LinkOutcome.ALREADY_LINKED}
    async with pair.factory() as session:
        links = await session.execute(
            select(AuthIdentity.id).where(col(AuthIdentity.user_id) == account.user_id)
        )
        assert len(links.all()) == 1
