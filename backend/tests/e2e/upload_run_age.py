r"""Age the lane owner's left-behind upload run past the sweep's idle window (#4004).

Run from ``backend`` with ``PYTHONPATH=src`` and ``DATABASE_URL`` naming the
lane's throwaway database::

    python -m tests.e2e.upload_run_age age --email <EMAIL> --run <UPLOAD_RUN>
    python -m tests.e2e.upload_run_age show --email <EMAIL> --run <UPLOAD_RUN>

A Seed run whose client never presses ``POST /corpus/import/complete`` is
finished by the recovery loop's sweep
(:func:`services.upload_run_sweep.finish_quiet_upload_runs`) once the run's
newest receipt is older than :data:`services.upload_run_sweep.UPLOAD_RUN_IDLE_WINDOW`
-- ten minutes on the wall clock the live server reads. A browser journey
cannot wait that out, so ``age`` moves the run's receipts back past the window,
which is the one thing the passing minutes would have done. Nothing else is
touched: the live server's own recovery loop finds the run on its next tick,
starts its pass and drives it to the vault exactly as it would in production.

``show`` answers the stored outcome the journey asserts first: the
``vaultbulkimportrun`` row for (account, ``batch_id`` = the run), or ``None``
before the sweep has started one.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import UTC, datetime, timedelta
from typing import Final
from urllib.parse import urlsplit

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select

from database import normalize_database_url
from models.upload_receipt import UploadReceipt
from models.user import User
from models.vault_bulk_import_run import VaultBulkImportRun
from services.upload_run_sweep import UPLOAD_RUN_IDLE_WINDOW

AGE_COMMAND: Final = "age"
SHOW_COMMAND: Final = "show"

#: How far past the idle window the run is moved, so a tick that reads its clock
#: a moment before this command's is still well past the boundary.
AGE_MARGIN: Final = timedelta(minutes=1)

#: The prefix every lane database carries; nothing else is ever rewritten.
_LANE_DATABASE_PREFIX: Final = "adepthood_e2e_"


class UploadRunAgeError(RuntimeError):
    """A refusal: the wrong database, an unknown account or a run never sent."""


async def _owner_id(session: AsyncSession, email: str) -> int:
    """Resolve the lane account by its normalised email."""
    owner = (
        await session.execute(select(col(User.id)).where(User.email == email.strip().lower()))
    ).scalar_one_or_none()
    if owner is None:
        msg = "no account with that email exists in the lane database"
        raise UploadRunAgeError(msg)
    return owner


async def age(
    session: AsyncSession, email: str, upload_run: str, *, now: datetime
) -> dict[str, object]:
    """Move this account's receipts for ``upload_run`` back past the idle window."""
    user_id = await _owner_id(session, email)
    result = await session.execute(
        update(UploadReceipt)
        .where(col(UploadReceipt.user_id) == user_id)
        .where(col(UploadReceipt.upload_run) == upload_run)
        .values(created_at=now - UPLOAD_RUN_IDLE_WINDOW - AGE_MARGIN)
    )
    aged = int(getattr(result, "rowcount", 0))
    if aged == 0:
        await session.rollback()
        msg = "no receipts for that upload run on that account"
        raise UploadRunAgeError(msg)
    await session.commit()
    return {"aged": aged}


async def show(session: AsyncSession, email: str, upload_run: str) -> dict[str, object]:
    """The bulk run the sweep (or a press) started for this batch, if any."""
    user_id = await _owner_id(session, email)
    row = (
        await session.execute(
            select(VaultBulkImportRun)
            .where(col(VaultBulkImportRun.user_id) == user_id)
            .where(col(VaultBulkImportRun.batch_id) == upload_run)
        )
    ).scalar_one_or_none()
    if row is None:
        return {"run": None}
    return {"run": {"landed": row.landed, "state": row.state}}


def require_lane_database_url() -> str:
    """The lane's throwaway database, or a refusal: no other database is ever written."""
    url = os.environ.get("DATABASE_URL", "").strip()
    if not urlsplit(url).path.removeprefix("/").startswith(_LANE_DATABASE_PREFIX):
        msg = f"a throwaway {_LANE_DATABASE_PREFIX} DATABASE_URL is required"
        raise UploadRunAgeError(msg)
    return normalize_database_url(url)


async def run(command: str, email: str, upload_run: str) -> dict[str, object]:
    """Run one command against the lane database."""
    engine = create_async_engine(require_lane_database_url(), poolclass=NullPool)
    try:
        async with AsyncSession(engine, expire_on_commit=False) as session:
            if command == AGE_COMMAND:
                return await age(session, email, upload_run, now=datetime.now(UTC))
            return await show(session, email, upload_run)
    finally:
        await engine.dispose()


def main() -> None:
    """Age or show the lane owner's upload run."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=[AGE_COMMAND, SHOW_COMMAND])
    parser.add_argument("--email", required=True)
    parser.add_argument("--run", required=True)
    args = parser.parse_args()
    answer = asyncio.run(run(args.command, args.email, args.run))
    sys.stdout.write(json.dumps(answer) + "\n")


if __name__ == "__main__":
    main()
