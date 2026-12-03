"""The vault access log, copied off the vault and shown to its owner (#3886).

A scripted Creek serves ``GET /v1/access-log`` from a chain these tests build
with the producer's own arithmetic, behind the real adapter. Pinned here:

* **Copied, chain-checked.** One recovery tick copies every row after the
  stored head; the next asks only for what is new.
* **A break stores nothing.** A vault whose history was rewritten after the app
  copied it -- a row removed and every later hash recomputed -- or whose log
  shrank under the stored head has nothing of its batch kept; one content-free
  break row records it, once, and the event names the account and nothing else.
* **The owner's list.** ``GET /vault/access-log`` answers from the app's copy,
  newest first, in plain words, paged; operator rows carry their reason; a row
  naming a session this writer never had is marked; the device's check carries
  the head's own row and what follows, in the published fields.
* **Tenant-tight and content-free.** One account never sees another's rows,
  and no stamp or session id reaches the list.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from typing import Any, Final
from urllib.parse import parse_qs

import httpx
import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import CreekVaultPipelineClient
from domain.vault_access_log import (
    GENESIS_HASH,
    VaultAccessOutcome,
    VaultAccessRow,
    VaultOperatorReason,
    canonical_fields,
    row_hash,
    spell_at,
)
from main import app
from models.vault_access_row import VaultAccessChainBreak
from models.vault_access_row import VaultAccessRow as StoredRow
from routers.auth import session_signing_secret
from services.creek_vault_client import HttpCreekVaultClient
from services.creek_vault_on_behalf_of import session_on_behalf_of
from services.user_vault_config import store_vault_config
from services.vault_access_copy import (
    ACCESS_BACKGROUND,
    ACCESS_SECURITY,
    ACCESS_SUPPORT,
    ACCESS_YOU,
)
from services.vault_access_ingest import (
    CHAIN_BROKEN_EVENT,
    IngestOutcome,
    ResolveClient,
    ingest_vault_access_logs,
)
from services.vault_agent_activity_copy import ACTIVITY_SOMETHING_ELSE

_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_KEY: Final = "access-log-vault-key-0123456789"  # pragma: allowlist secret
_VAULT_URL: Final = "https://access.vaults.example"
_START: Final = datetime(2026, 11, 30, 9, 0, tzinfo=UTC)
_MINORS: Final = ["0.54", "0.53", "0.22"]
_CAPABILITIES: Final = (
    Path(__file__).parent
    / "fixtures"
    / "creek_access_log_v054"
    / "examples"
    / "capabilities"
    / "success.json"
)
_FOREIGN_SESSION: Final = "s_00000000000000000000000000000000"


def _handshake(*, offered: bool = True) -> dict[str, Any]:
    """The vendored 0.54 capability document, with or without ``access-log``."""
    document: dict[str, Any] = json.loads(_CAPABILITIES.read_bytes())
    names = [name for name in document["capabilities"] if offered or name != "access-log"]
    return document | {"capabilities": names, "supported_contract_minors": _MINORS}


def _chain(specs: list[dict[str, Any]], *, start_prev: str = GENESIS_HASH) -> list[VaultAccessRow]:
    """Rows with consecutive ``seq`` and a correct ``prev`` chain, from field overrides."""
    rows: list[VaultAccessRow] = []
    prev = start_prev
    for index, spec in enumerate(specs, start=1):
        row = VaultAccessRow(
            seq=spec.get("seq", index),
            at=_START + timedelta(minutes=index),
            consumer=spec.get("consumer", "adepthood"),
            tool=spec.get("tool", "creek.reflect"),
            outcome=spec.get("outcome", VaultAccessOutcome.ADMITTED),
            returns_content=spec.get("returns_content", True),
            on_behalf_of=spec.get("on_behalf_of", "background"),
            prev=prev,
            operator_reason=spec.get("operator_reason"),
        )
        rows.append(row)
        prev = row_hash(row)
    return rows


class _Creek:
    """A vault whose access log is ``rows``, served by cursor, behind a real handshake."""

    def __init__(self, rows: list[VaultAccessRow], *, offered: bool = True) -> None:
        """Serve ``rows`` as the whole log."""
        self.rows = rows
        self.offered = offered
        self.cursors: list[int] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the handshake, or one page of the log after ``after``."""
        if request.url.path == "/v1/capabilities":
            return httpx.Response(HTTPStatus.OK, json=_handshake(offered=self.offered))
        query = parse_qs(request.url.query.decode())
        after, limit = int(query["after"][0]), int(query["limit"][0])
        self.cursors.append(after)
        page = [row for row in self.rows if row.seq > after][:limit]
        last = self.rows[-1] if self.rows else None
        head = (
            {"seq": 0, "hash": GENESIS_HASH}
            if last is None
            else {"seq": last.seq, "hash": row_hash(last)}
        )
        body = {"status": "ok", "rows": [canonical_fields(row) for row in page], "head": head}
        return httpx.Response(HTTPStatus.OK, json=body)

    def client(self) -> CreekVaultPipelineClient:
        """A real adapter over this vault."""
        return HttpCreekVaultClient(
            _VAULT_URL,
            _KEY,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(self)),
            managed=True,
        )


async def _signup(client: AsyncClient, name: str) -> tuple[dict[str, str], int, str]:
    """A fresh account: its bearer header, id, and the session id its token earns."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK
    body = response.json()
    token = body["token"]
    jti = jwt.decode(token, options={"verify_signature": False})["jti"]
    user_id = int(body["user_id"])
    session_id = session_on_behalf_of(user_id, jti, session_signing_secret())
    return {"Authorization": f"Bearer {token}"}, user_id, session_id


async def _connect(session: AsyncSession, user_id: int) -> None:
    """Give the account a vault of its own."""
    await store_vault_config(session, user_id, vault_url=_VAULT_URL, api_key=_KEY)
    await session.commit()


def _factory(session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """A session factory on the test's own engine."""
    return async_sessionmaker(session.bind, class_=AsyncSession, expire_on_commit=False)


def _resolver(vaults: dict[int, _Creek]) -> ResolveClient:
    """Resolve each account to a fresh adapter over its own scripted vault."""

    async def _resolve(_session: AsyncSession, user_id: int) -> CreekVaultPipelineClient:
        return vaults[user_id].client()

    return _resolve


async def _stored(session: AsyncSession, user_id: int) -> list[StoredRow]:
    """The account's copied rows, by ``seq``."""
    result = await session.execute(
        select(StoredRow)
        .where(col(StoredRow.user_id) == user_id)
        .order_by(col(StoredRow.seq))
        .execution_options(populate_existing=True)
    )
    return list(result.scalars().all())


async def _breaks(session: AsyncSession, user_id: int) -> list[VaultAccessChainBreak]:
    """The account's recorded chain breaks."""
    result = await session.execute(
        select(VaultAccessChainBreak).where(col(VaultAccessChainBreak.user_id) == user_id)
    )
    return list(result.scalars().all())


@pytest.fixture(autouse=True)
def _clear_overrides() -> Iterator[None]:
    """No test leaves its scripted vault installed."""
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


def _serve(creek: _Creek) -> None:
    """Make every request's vault an adapter over ``creek``."""
    app.dependency_overrides[get_creek_vault_client] = creek.client


# --- the copy --------------------------------------------------------------------


@pytest.mark.asyncio
async def test_one_tick_copies_the_log_and_the_next_asks_only_for_what_is_new(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Every row is kept with its own hash; the second tick starts after the stored head."""
    _, user_id, _ = await _signup(async_client, "copy_new")
    await _connect(db_session, user_id)
    creek = _Creek(_chain([{}, {"tool": "creek.journal", "returns_content": False}]))

    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))
    creek.rows = _chain([{}, {"tool": "creek.journal", "returns_content": False}, {}])
    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    stored = await _stored(db_session, user_id)
    assert [row.seq for row in stored] == [1, 2, 3]
    assert [row.hash for row in stored] == [row_hash(row) for row in creek.rows]
    assert creek.cursors == [0, 2]
    assert await _breaks(db_session, user_id) == []


@pytest.mark.asyncio
async def test_a_rewritten_history_stores_nothing_and_is_recorded_once(
    async_client: AsyncClient, db_session: AsyncSession, caplog: pytest.LogCaptureFixture
) -> None:
    """Row 2 deleted and every later hash recomputed: nothing new is kept."""
    _, user_id, _ = await _signup(async_client, "rewritten")
    await _connect(db_session, user_id)
    original = _chain([{}, {}, {}])
    creek = _Creek(original[:2])
    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    rewritten = _chain([{}, {"tool": "creek.wheel"}, {}, {}])
    creek.rows = rewritten
    with caplog.at_level(logging.WARNING):
        await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))
        await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    assert [row.seq for row in await _stored(db_session, user_id)] == [1, 2]
    (broken,) = await _breaks(db_session, user_id)
    assert broken.stored_seq == 2
    events = [record for record in caplog.records if record.msg == CHAIN_BROKEN_EVENT]
    assert events
    assert all(getattr(record, "user_id", None) == user_id for record in events)
    assert all(not hasattr(record, "on_behalf_of") for record in events)


@pytest.mark.asyncio
async def test_a_log_that_shrank_under_the_stored_head_is_a_break(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A truncated vault log answers no rows and a lower head: recorded, nothing stored."""
    _, user_id, _ = await _signup(async_client, "truncated")
    await _connect(db_session, user_id)
    creek = _Creek(_chain([{}, {}]))
    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    creek.rows = creek.rows[:1]
    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    assert len(await _stored(db_session, user_id)) == 2
    assert [b.stored_seq for b in await _breaks(db_session, user_id)] == [2]


@pytest.mark.asyncio
async def test_a_vault_not_offering_the_log_is_asked_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """No capability, no read, no break."""
    _, user_id, _ = await _signup(async_client, "unoffered")
    await _connect(db_session, user_id)
    creek = _Creek(_chain([{}]), offered=False)

    await ingest_vault_access_logs(_factory(db_session), _resolver({user_id: creek}))

    assert creek.cursors == []
    assert await _stored(db_session, user_id) == []
    assert await _breaks(db_session, user_id) == []


@pytest.mark.asyncio
async def test_each_account_copies_only_its_own_vaults_log(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Two accounts, two vaults: each copy holds its own vault's rows and no other's."""
    _, alpha, _ = await _signup(async_client, "alpha_copy")
    _, beta, _ = await _signup(async_client, "beta_copy")
    await _connect(db_session, alpha)
    await _connect(db_session, beta)
    vaults = {alpha: _Creek(_chain([{}, {}])), beta: _Creek(_chain([{"tool": "creek.wheel"}]))}

    await ingest_vault_access_logs(_factory(db_session), _resolver(vaults))

    assert [r.tool for r in await _stored(db_session, alpha)] == ["creek.reflect"] * 2
    assert [r.tool for r in await _stored(db_session, beta)] == ["creek.wheel"]


# --- the owner's list -------------------------------------------------------------


def _mixed_log(session_id: str) -> list[VaultAccessRow]:
    """A log with one row of every kind the list words differently."""
    return _chain(
        [
            {"on_behalf_of": session_id},
            {"on_behalf_of": "background"},
            {"tool": "creek.handshake", "returns_content": False},
            {"consumer": "claude-desktop", "on_behalf_of": None, "tool": "creek.wheel"},
            {"on_behalf_of": _FOREIGN_SESSION},
            {
                "consumer": "operator-grant:g_41c9e2",
                "on_behalf_of": None,
                "operator_reason": VaultOperatorReason.OWNER_DATA_RECOVERY,
            },
            {
                "consumer": "operator-grant:g_9",
                "on_behalf_of": None,
                "operator_reason": VaultOperatorReason.SECURITY_INCIDENT,
                "outcome": VaultAccessOutcome.REFUSED,
            },
        ]
    )


@pytest.mark.asyncio
async def test_the_list_names_every_reader_in_plain_words_newest_first(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """You, the background, an unknown stamp, a stranger's session, and two grants."""
    headers, user_id, session_id = await _signup(async_client, "list_words")
    await _connect(db_session, user_id)
    _serve(_Creek(_mixed_log(session_id)))

    response = await async_client.get("/vault/access-log", headers=headers)

    assert response.status_code == HTTPStatus.OK
    body = response.json()
    assert body["status"] == "ok"
    assert body["chain_broken_at"] is None
    assert body["check"] is None
    rows = body["rows"]
    assert [row["seq"] for row in rows] == [7, 6, 5, 4, 2, 1]
    assert [row["who"] for row in rows] == [
        ACCESS_SECURITY,
        ACCESS_SUPPORT,
        "Adepthood",
        ACTIVITY_SOMETHING_ELSE,
        ACCESS_BACKGROUND,
        ACCESS_YOU,
    ]
    assert [row["not_started_by_you"] for row in rows] == [False, False, True, False, False, False]
    assert rows[0]["operator_reason"] == "security_incident"
    assert rows[0]["reason_label"] == "A security incident"
    assert rows[0]["outcome"] == "refused"
    assert rows[1]["reason_label"] == "You asked to recover your writing"
    assert rows[5]["tool_label"] == "Asked for a reflection"
    assert set(rows[0]) == {
        "seq",
        "at",
        "who",
        "tool_label",
        "outcome",
        "operator_reason",
        "reason_label",
        "not_started_by_you",
    }
    assert session_id not in response.text.split('"check"')[0]
    assert "operator-grant" not in response.text


@pytest.mark.asyncio
async def test_the_list_pages_back_with_before(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Two rows a page, then the rest, then nothing more."""
    headers, user_id, _ = await _signup(async_client, "list_pages")
    await _connect(db_session, user_id)
    _serve(_Creek(_chain([{}, {}, {}])))

    first = (await async_client.get("/vault/access-log?limit=2", headers=headers)).json()
    second = (
        await async_client.get(
            f"/vault/access-log?limit=2&before={first['next_before']}", headers=headers
        )
    ).json()

    assert [row["seq"] for row in first["rows"]] == [3, 2]
    assert first["next_before"] == 2
    assert [row["seq"] for row in second["rows"]] == [1]
    assert second["next_before"] is None


@pytest.mark.asyncio
async def test_the_check_carries_the_heads_row_and_the_rows_after_it_in_published_fields(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """``since`` 2: row 2 as ``link`` and rows 3-4 as ``tail``, each re-hashable."""
    headers, user_id, _ = await _signup(async_client, "check")
    await _connect(db_session, user_id)
    log = _chain(
        [
            {},
            {},
            {},
            {
                "consumer": "operator-grant:g_1",
                "operator_reason": VaultOperatorReason.OWNER_REQUESTED_SUPPORT,
            },
        ]
    )
    _serve(_Creek(log))

    body = (await async_client.get("/vault/access-log?since=2", headers=headers)).json()

    check = body["check"]
    assert check["since"] == 2
    assert check["complete"] is True
    assert check["link"]["seq"] == 2
    assert [row["seq"] for row in check["tail"]] == [3, 4]
    assert check["tail"][0]["prev"] == row_hash(log[1])
    assert check["tail"][0]["at"] == spell_at(log[2].at)
    assert check["tail"][1]["operator_reason"] == "owner_requested_support"
    assert body["vault"] is not None


@pytest.mark.asyncio
async def test_a_broken_chain_is_shown_to_its_owner(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The view's own copy pass finds the rewrite and says so; the stored rows stand."""
    headers, user_id, _ = await _signup(async_client, "shown_break")
    await _connect(db_session, user_id)
    creek = _Creek(_chain([{}, {}]))
    _serve(creek)
    await async_client.get("/vault/access-log", headers=headers)

    creek.rows = _chain([{"tool": "creek.wheel"}, {}, {}])
    body = (await async_client.get("/vault/access-log", headers=headers)).json()

    assert body["chain_broken_at"] is not None
    assert [row["seq"] for row in body["rows"]] == [2, 1]


@pytest.mark.asyncio
async def test_the_notice_clears_once_the_vault_log_continues_the_copy_again(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A break is current only until a pass finds the log extending the copy again."""
    headers, user_id, _ = await _signup(async_client, "healed_break")
    await _connect(db_session, user_id)
    original = _chain([{}, {}])
    creek = _Creek(original)
    _serve(creek)
    await async_client.get("/vault/access-log", headers=headers)
    creek.rows = _chain([{"tool": "creek.wheel"}, {}, {}])
    broken = (await async_client.get("/vault/access-log", headers=headers)).json()

    creek.rows = original
    healed = (await async_client.get("/vault/access-log", headers=headers)).json()

    assert broken["chain_broken_at"] is not None
    assert healed["chain_broken_at"] is None
    (record,) = await _breaks(db_session, user_id)
    assert record.resolved_at is not None


@pytest.mark.asyncio
async def test_an_account_with_no_vault_is_unavailable(async_client: AsyncClient) -> None:
    """Nothing to have a log of: ``unavailable``, no rows, no check."""
    headers, _, _ = await _signup(async_client, "no_vault")

    body = (await async_client.get("/vault/access-log?since=0", headers=headers)).json()

    assert body == {
        "status": "unavailable",
        "vault": None,
        "rows": [],
        "next_before": None,
        "chain_broken_at": None,
        "check": None,
    }


@pytest.mark.asyncio
async def test_the_rows_kept_while_the_vault_sleeps_are_still_shown(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A vault that stops answering does not empty the list: it is read from the copy."""
    headers, user_id, _ = await _signup(async_client, "asleep")
    await _connect(db_session, user_id)
    _serve(_Creek(_chain([{}])))
    await async_client.get("/vault/access-log", headers=headers)

    _serve(_Creek(_chain([{}]), offered=False))
    body = (await async_client.get("/vault/access-log", headers=headers)).json()

    assert [row["seq"] for row in body["rows"]] == [1]


def test_the_ingest_outcomes_are_a_closed_set() -> None:
    """Three ways a pass ends, and no more."""
    assert {outcome.value for outcome in IngestOutcome} == {"copied", "broken", "unoffered"}
