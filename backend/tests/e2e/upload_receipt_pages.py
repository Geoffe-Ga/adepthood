r"""Arrange, count and clear the lane owner's receipts for the dashboard's paging (#3883).

Run from ``backend`` with ``PYTHONPATH=src`` and ``DATABASE_URL`` naming the
lane's throwaway database::

    python -m tests.e2e.upload_receipt_pages arrange --email <EMAIL>
    python -m tests.e2e.upload_receipt_pages count --email <EMAIL>
    python -m tests.e2e.upload_receipt_pages clear --email <EMAIL>

"See where everything went" must reach every receipt, and "x of y files" must
count documents, not attempts. A lane journey cannot import a folder of more
than a hundred notes twice in the time it has, so ``arrange`` writes what such
an account holds: :data:`REIMPORTED` documents each sent twice -- more than one
page of receipts -- and one document that settled ``degraded`` and was then
sent again and accepted. Names and digests only, as every receipt is.

``count`` answers the account's documents by the outcome of each one's newest
receipt, worked out here in Python from every row rather than by the server's
query, so the journey has a second opinion to hold the screen to. ``clear``
removes exactly the rows ``arrange`` wrote.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from typing import Final
from urllib.parse import urlsplit

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col, select

from database import normalize_database_url
from domain.corpus_import import ImportDestination
from domain.creek_vault import VaultUploadStatus
from models import User
from models.upload_receipt import RECEIPT_VAULT_STATUSES, UploadReceipt
from services.creek_vault_upload import upload_external_id

ARRANGE_COMMAND: Final = "arrange"
COUNT_COMMAND: Final = "count"
CLEAR_COMMAND: Final = "clear"

#: Every arranged file's name starts so, which is how ``clear`` finds its own.
ARRANGED_PREFIX: Final = "paging-e2e-"

#: Documents sent twice each: their receipts fill more than one page of 100.
REIMPORTED: Final = 60

#: The one document whose first send could not be confirmed and whose second landed.
RESENT_NAME: Final = f"{ARRANGED_PREFIX}resent.md"

#: How many receipts ``arrange`` writes.
ARRANGED_RECEIPTS: Final = REIMPORTED * 2 + 2

_ACCEPTED: Final = VaultUploadStatus.ACCEPTED.value
_DEGRADED: Final = VaultUploadStatus.DEGRADED.value


class ReceiptPagesError(RuntimeError):
    """The lane account's receipts cannot be arranged as asked."""


async def _owner_id(session: AsyncSession, email: str) -> int:
    """Resolve the lane account by its normalised email."""
    owner = (
        await session.execute(select(User).where(User.email == email.strip().lower()))
    ).scalar_one_or_none()
    if owner is None or owner.id is None:
        msg = "no account with that email exists in the lane database"
        raise ReceiptPagesError(msg)
    return owner.id


def _receipt(user_id: int, filename: str, vault_status: str) -> UploadReceipt:
    """One settled attempt at sending ``filename``, addressed as the server addresses it."""
    return UploadReceipt(
        user_id=user_id,
        filename=filename,
        batch=None,
        external_id=upload_external_id(user_id, filename),
        vault_ref=None,
        destination=ImportDestination.VAULT.value,
        vault_status=vault_status,
    )


def arranged_attempts() -> list[tuple[str, str]]:
    """Every arranged attempt, oldest first: the folder twice, then the resent document."""
    names = [f"{ARRANGED_PREFIX}{index:03d}.md" for index in range(REIMPORTED)]
    folder = [(name, _ACCEPTED) for name in names]
    return [*folder, *folder, (RESENT_NAME, _DEGRADED), (RESENT_NAME, _ACCEPTED)]


async def arrange(session: AsyncSession, email: str) -> dict[str, object]:
    """Write the arranged receipts, one commit per attempt so ids keep their order."""
    user_id = await _owner_id(session, email)
    for filename, vault_status in arranged_attempts():
        session.add(_receipt(user_id, filename, vault_status))
        await session.flush()
    await session.commit()
    return {"receipts": ARRANGED_RECEIPTS}


async def count(session: AsyncSession, email: str) -> dict[str, object]:
    """Each document once, by its newest receipt's outcome, every outcome named."""
    user_id = await _owner_id(session, email)
    rows = await session.execute(
        select(col(UploadReceipt.external_id), col(UploadReceipt.vault_status))
        .where(col(UploadReceipt.user_id) == user_id)
        .order_by(col(UploadReceipt.id))
    )
    # Oldest first, so each document's last write is its newest receipt.
    newest: dict[str, str] = {row.external_id: row.vault_status for row in rows.all()}
    outcomes = list(newest.values())
    return {"sent": {status: outcomes.count(status) for status in RECEIPT_VAULT_STATUSES}}


async def clear(session: AsyncSession, email: str) -> dict[str, object]:
    """Remove this account's arranged receipts and no other row."""
    user_id = await _owner_id(session, email)
    await session.execute(
        delete(UploadReceipt)
        .where(col(UploadReceipt.user_id) == user_id)
        .where(col(UploadReceipt.filename).startswith(ARRANGED_PREFIX))
    )
    await session.commit()
    return {"cleared": True}


def require_lane_database_url() -> str:
    """The lane's throwaway database, or a refusal: no other database is ever written."""
    url = os.environ.get("DATABASE_URL", "").strip()
    if not urlsplit(url).path.removeprefix("/").startswith("adepthood_e2e_"):
        msg = "a throwaway adepthood_e2e_ DATABASE_URL is required"
        raise ReceiptPagesError(msg)
    return normalize_database_url(url)


_COMMANDS: Final = {ARRANGE_COMMAND: arrange, COUNT_COMMAND: count, CLEAR_COMMAND: clear}


async def run(command: str, email: str) -> dict[str, object]:
    """Run one command against the lane database."""
    engine = create_async_engine(require_lane_database_url(), poolclass=NullPool)
    try:
        async with AsyncSession(engine, expire_on_commit=False) as session:
            return await _COMMANDS[command](session, email)
    finally:
        await engine.dispose()


def main() -> None:
    """Arrange, count or clear the lane owner's arranged receipts."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=list(_COMMANDS))
    parser.add_argument("--email", required=True)
    args = parser.parse_args()
    answer = asyncio.run(run(args.command, args.email))
    sys.stdout.write(json.dumps(answer) + "\n")


if __name__ == "__main__":
    main()
