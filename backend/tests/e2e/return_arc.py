"""Carry an e2e account's running Return to its finished close, for the relaunch journey.

Run it the way the frontend lane runs its other arrange modules: from
``backend``, with ``PYTHONPATH=src`` and ``DATABASE_URL`` naming the lane's
throwaway database::

    python -m tests.e2e.return_arc finish --email <EMAIL>

It writes a single JSON object to stdout and exits 0.

Why this exists at all: a Return is complete once its five weeks have been
lived through (:func:`domain.metta_return.is_return_complete`), a predicate on
``started_at`` alone. ``started_at`` is only ever written as "now" when the arc
is accepted, and no request schema accepts it, so a journey that has to stand
at the finished close cannot reach it over the wire short of waiting five
weeks. The honest arrange is this one: move the running arc's start back on the
lane's own throwaway Postgres, exactly as ``tests.e2e.program_anchor`` moves a
program's. Nothing on the request path is stubbed; the only thing faked is the
passage of time.

Failure is loud. A missing ``DATABASE_URL``, an address no account holds, or an
account with no running arc raises and exits non-zero; an arrange that quietly
finished nothing would leave the spec asserting a 409 it mistook for the gate.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import UTC, datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select

from database import normalize_database_url
from domain.metta_return import RETURN_TOTAL_DAYS
from models import User
from models.metta_return_arc import MettaReturnArc

#: URL of the lane's throwaway database, the only one this module will touch.
DATABASE_URL_ENV = "DATABASE_URL"

#: The one subcommand: finish the named account's running arc.
FINISH_COMMAND = "finish"

#: One day past the fifth week's close, so the finish holds for the whole run
#: whatever zone the lane's clock reads the day in.
FINISHED_DAYS_AGO = RETURN_TOTAL_DAYS + 1


class ReturnArcArrangeError(RuntimeError):
    """The arrange step cannot be carried out as asked."""


def _require_env(name: str) -> str:
    """Return the value of ``name``, or raise naming what to set."""
    value = os.environ.get(name, "").strip()
    if not value:
        msg = f"{name} is unset or blank; no Return can be arranged without it"
        raise ReturnArcArrangeError(msg)
    return value


async def _running_arc(session: AsyncSession, email: str) -> MettaReturnArc:
    """The running (not left) arc of the account registered as ``email``."""
    normalized = email.strip().lower()
    user = (
        (await session.execute(select(User).where(col(User.email) == normalized))).scalars().first()
    )
    if user is None or user.id is None:
        msg = f"no user is registered as {normalized!r}; sign the account up first"
        raise ReturnArcArrangeError(msg)
    arc = (
        (
            await session.execute(
                select(MettaReturnArc).where(
                    col(MettaReturnArc.user_id) == user.id,
                    col(MettaReturnArc.left_at).is_(None),
                )
            )
        )
        .scalars()
        .first()
    )
    if arc is None:
        msg = f"{normalized!r} has no running Return; begin one before finishing it"
        raise ReturnArcArrangeError(msg)
    return arc


async def finish(
    session: AsyncSession, email: str, *, now: datetime | None = None
) -> dict[str, object]:
    """Move ``email``'s running arc back past its fifth week, unpaused, and report it.

    The address is normalised the way the signup boundary stores it (stripped,
    lowercased), so a mixed-case address typed by a spec still resolves.

    Raises:
        ReturnArcArrangeError: No account holds that address, or it has no running arc.
    """
    arc = await _running_arc(session, email)
    moment = now if now is not None else datetime.now(UTC)
    arc.started_at = moment - timedelta(days=FINISHED_DAYS_AGO)
    arc.paused_at = None
    session.add(arc)
    await session.commit()
    return {"user_id": arc.user_id, "started_at": arc.started_at.isoformat()}


async def _run(email: str) -> dict[str, object]:
    """Finish ``email``'s arc against the lane database, disposing the engine after."""
    engine = create_async_engine(
        normalize_database_url(_require_env(DATABASE_URL_ENV)),
        poolclass=NullPool,
    )
    try:
        async with AsyncSession(engine, expire_on_commit=False) as session:
            return await finish(session, email)
    finally:
        await engine.dispose()


def main() -> None:
    """Parse ``finish --email``, run it, and write its one JSON line to stdout."""
    parser = argparse.ArgumentParser(description="Finish an e2e account's running Return.")
    subcommands = parser.add_subparsers(dest="command", required=True)
    finish_parser = subcommands.add_parser(FINISH_COMMAND, help="move the arc past week five")
    finish_parser.add_argument("--email", required=True, help="address the account signed up with")
    args = parser.parse_args()
    payload = asyncio.run(_run(str(args.email)))
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
