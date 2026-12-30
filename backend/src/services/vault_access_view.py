"""Who has read your Corpus, from the app's own copy of the vault's access log (#3886).

``GET /vault/access-log`` answers from ``vaultaccessrow`` -- the append-only
copy the recovery loop keeps (:mod:`services.vault_access_ingest`) -- so the
list does not disappear while the vault sleeps or after it is gone. Before
reading, the route copies whatever is new from a vault that is awake, so a read
made a moment ago is already there.

**The list.** Every row whose answer could carry the writer's writing
(``returns_content``) and every row written under an operator grant, newest
first, in plain words (:mod:`services.vault_access_copy`):

* the app's own stamp, on a call a session of this writer started -- "You,
  through the app"; on a call made outside any request -- "Adepthood, in the
  background";
* an agent the writer approved -- its name, as the agents list names it;
* an operator grant -- "Adepthood support, with your permission" or
  "Adepthood, security incident", with the grant's reason.

A row whose ``on_behalf_of`` is set but is neither ``background`` nor a session
id this deployment minted for this writer
(:func:`services.creek_vault_on_behalf_of.is_session_of`) is marked
``not_started_by_you``. The stamp and the value themselves never reach the list.

**The check.** The rows after the head the device remembers, plus that head's
own stored row, in the published fields, so the device re-hashes them itself.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Final

from sqlalchemy import ColumnElement, or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import vault_destination_fingerprint
from domain.creek_vault import CreekVaultPipelineClient
from domain.vault_access_log import (
    ACCESS_LOG_MAX_LIMIT,
    BACKGROUND_ON_BEHALF_OF,
    OPERATOR_GRANT_CONSUMER_PREFIX,
    VaultAccessOutcome,
    VaultOperatorReason,
    is_operator_grant,
    spell_at,
)
from models.vault_access_row import VaultAccessChainBreak, VaultAccessRow
from schemas.vault_access_log import (
    AccessChainCheckResponse,
    AccessChainRowResponse,
    AccessLogResponse,
    AccessLogRowResponse,
    AccessLogStatus,
)
from services.creek_vault_on_behalf_of import is_session_of
from services.vault_access_copy import (
    ACCESS_BACKGROUND,
    ACCESS_OPERATOR,
    ACCESS_YOU,
    GRANT_READERS,
    REASON_LABELS,
)
from services.vault_access_ingest import ingest_for, stored_head
from services.vault_agent_activity import Attribution, account_attribution
from services.vault_agent_activity_copy import (
    ACTIVITY_ADEPTHOOD,
    ACTIVITY_ADEPTHOOD_OR_AN_AGENT,
    ACTIVITY_OTHER_TOOL,
    TOOL_LABELS,
)

#: How many rows the list asks for when it names no ``limit``.
DEFAULT_ACCESS_LIMIT: Final = 50

#: The most rows one page of the list may ask for.
MAX_ACCESS_LIMIT: Final = 200

#: The words that mean "the app's own stamp", refined by whose session it was.
_APP_WORDS: Final = frozenset({ACTIVITY_ADEPTHOOD, ACTIVITY_ADEPTHOOD_OR_AN_AGENT})


@dataclass(frozen=True)
class AccessQuery:
    """One request for the list: a page of it, and where the device's head is."""

    limit: int = DEFAULT_ACCESS_LIMIT
    before: int | None = None
    since: int | None = None


@dataclass(frozen=True)
class _Reader:
    """Everything needed to put words to a row, for one account."""

    user_id: int
    secret: str
    attribution: Attribution

    def started_elsewhere(self, on_behalf_of: str | None) -> bool:
        """Whether a row names a session that was never this writer's."""
        return (
            on_behalf_of is not None
            and on_behalf_of != BACKGROUND_ON_BEHALF_OF
            and not is_session_of(self.user_id, on_behalf_of, self.secret)
        )

    def who(self, row: VaultAccessRow) -> str:
        """Plain words for who made the call; never the stamp itself."""
        if is_operator_grant(row.consumer):
            return _grant_reader(row)
        words = self.attribution.agent_for(row.consumer)
        return self._app_reader(row.on_behalf_of, words) if words in _APP_WORDS else words

    def _app_reader(self, on_behalf_of: str | None, words: str) -> str:
        """The app's own stamp, said for whose session made the call when that is known."""
        if on_behalf_of == BACKGROUND_ON_BEHALF_OF:
            return ACCESS_BACKGROUND
        if on_behalf_of is not None and not self.started_elsewhere(on_behalf_of):
            return ACCESS_YOU
        return words


def _grant_reader(row: VaultAccessRow) -> str:
    """Who read under an operator grant, by its reason."""
    reason = _reason(row)
    return ACCESS_OPERATOR if reason is None else GRANT_READERS[reason]


def _reason(row: VaultAccessRow) -> VaultOperatorReason | None:
    """The stored grant reason, read back into Creek's closed set."""
    return None if row.operator_reason is None else VaultOperatorReason(row.operator_reason)


def _listed() -> ColumnElement[bool]:
    """SQL: a row the list shows -- one that could carry writing, or one under a grant."""
    return or_(
        col(VaultAccessRow.returns_content).is_(True),
        col(VaultAccessRow.consumer).startswith(OPERATOR_GRANT_CONSUMER_PREFIX),
    )


def _row(row: VaultAccessRow, reader: _Reader) -> AccessLogRowResponse:
    """One stored row as the list renders it."""
    reason = _reason(row)
    return AccessLogRowResponse(
        seq=row.seq,
        at=row.at,
        who=reader.who(row),
        tool_label=TOOL_LABELS.get(row.tool, ACTIVITY_OTHER_TOOL),
        outcome=VaultAccessOutcome(row.outcome),
        operator_reason=reason,
        reason_label=None if reason is None else REASON_LABELS[reason],
        not_started_by_you=reader.started_elsewhere(row.on_behalf_of),
    )


def _chain_row(row: VaultAccessRow) -> AccessChainRowResponse:
    """One stored row in exactly the fields Creek hashes."""
    return AccessChainRowResponse(
        seq=row.seq,
        at=spell_at(row.at),
        consumer=row.consumer,
        tool=row.tool,
        outcome=VaultAccessOutcome(row.outcome),
        returns_content=row.returns_content,
        on_behalf_of=row.on_behalf_of,
        prev=row.prev,
        operator_reason=_reason(row),
    )


def _mine(user_id: int, destination: str) -> tuple[ColumnElement[bool], ColumnElement[bool]]:
    """SQL: this account's rows from this vault."""
    return (
        col(VaultAccessRow.user_id) == user_id,
        col(VaultAccessRow.destination) == destination,
    )


async def _page(
    session: AsyncSession, user_id: int, destination: str, query: AccessQuery
) -> list[VaultAccessRow]:
    """Up to ``limit + 1`` listed rows, newest first, below ``before``."""
    statement = (
        select(VaultAccessRow)
        .where(*_mine(user_id, destination), _listed())
        .order_by(col(VaultAccessRow.seq).desc())
        .limit(query.limit + 1)
    )
    if query.before is not None:
        statement = statement.where(col(VaultAccessRow.seq) < query.before)
    return list((await session.execute(statement)).scalars().all())


async def _check(
    session: AsyncSession, user_id: int, destination: str, since: int
) -> AccessChainCheckResponse:
    """The stored row at ``since`` and up to a page of rows after it, in ``seq`` order."""
    link_result = await session.execute(
        select(VaultAccessRow).where(*_mine(user_id, destination), col(VaultAccessRow.seq) == since)
    )
    link = link_result.scalars().first()
    tail_result = await session.execute(
        select(VaultAccessRow)
        .where(*_mine(user_id, destination), col(VaultAccessRow.seq) > since)
        .order_by(col(VaultAccessRow.seq))
        .limit(ACCESS_LOG_MAX_LIMIT)
    )
    tail = list(tail_result.scalars().all())
    head = await stored_head(session, user_id, destination)
    return AccessChainCheckResponse(
        since=since,
        link=None if link is None else _chain_row(link),
        tail=[_chain_row(row) for row in tail],
        complete=(tail[-1].seq if tail else since) >= head.seq,
    )


async def _broken_at(session: AsyncSession, user_id: int, destination: str) -> datetime | None:
    """When the vault's next batch was found not to continue the stored head, if still so."""
    head = await stored_head(session, user_id, destination)
    result = await session.execute(
        select(VaultAccessChainBreak.detected_at).where(
            col(VaultAccessChainBreak.user_id) == user_id,
            col(VaultAccessChainBreak.destination) == destination,
            col(VaultAccessChainBreak.stored_seq) == head.seq,
            col(VaultAccessChainBreak.resolved_at).is_(None),
        )
    )
    return result.scalars().first()


async def read_access_log(
    session: AsyncSession,
    user_id: int,
    client: CreekVaultPipelineClient,
    query: AccessQuery,
    *,
    secret: str,
) -> AccessLogResponse:
    """Copy what is new, then answer a page of the list and the device's check."""
    destination = await vault_destination_fingerprint(session, user_id)
    if destination is None:
        return AccessLogResponse(
            status=AccessLogStatus.UNAVAILABLE,
            vault=None,
            rows=[],
            next_before=None,
            chain_broken_at=None,
            check=None,
        )
    await ingest_for(session, user_id, client)
    reader = _Reader(user_id, secret, await account_attribution(session, user_id, secret))
    rows = await _page(session, user_id, destination, query)
    shown = rows[: query.limit]
    since = query.since
    check = None if since is None else await _check(session, user_id, destination, since)
    response = AccessLogResponse(
        status=AccessLogStatus.OK,
        vault=destination,
        rows=[_row(row, reader) for row in shown],
        next_before=shown[-1].seq if len(rows) > query.limit else None,
        chain_broken_at=await _broken_at(session, user_id, destination),
        check=check,
    )
    await session.commit()
    return response
