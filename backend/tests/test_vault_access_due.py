"""An idle vault is never dialled by the access-log copy, and a used one is copied (#4151).

A managed vault stops itself after 300 quiet seconds and any request wakes it.
These tests move a clock by hand and count every request a scripted Creek
receives, behind the real adapter:

* **Idle costs nothing.** Tick after tick over a vault nothing has reached sends
  it no request, and a copy never owes another copy.
* **Used is copied, rarely.** A call this app makes, or one an agent or operator
  is let make straight to the vault, is followed by one copy of exactly what is
  new: when the vault goes quiet, before it stops, or every quarter of an hour
  while it is used without a pause -- and never beside a call in progress.
* **One worker copies.** Two workers that each saw the same activity send one copy.
* **Unanswered stays owed.** A vault that is not there is retried on a growing
  wait that a restart does not reset, and a fresh contact ends it.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Callable, Iterator
from datetime import timedelta
from http import HTTPStatus
from pathlib import Path
from typing import Final

import httpx
import pytest
import pytest_asyncio
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import resolve_creek_vault_client
from domain.creek_vault import CreekVaultError, CreekVaultPipelineClient
from models.user import User
from models.vault_access_copy import VaultAccessCopy
from models.vault_access_row import VaultAccessRow
from observability import ContentFreeFormatter
from services import journal_encryption, vault_access_ingest
from services import oauth_tokens as oauth_tokens_module
from services.user_vault_config import store_vault_config
from services.vault_access_due import (
    CLAIM_LEASE,
    DIRECT_CALL_SETTLE,
    IN_CALL_HOLD,
    LONGEST_WAIT,
    QUIET_BEFORE_COPY,
    RETRY_WAIT_FIRST,
    RETRY_WAIT_MAX,
    VaultContacts,
    claim,
    record_contacts,
    retry_wait,
)
from services.vault_access_ingest import ResolveClient, ingest_vault_access_logs
from tests.helpers import oauth as oauth_flow
from tests.support.access_log_vault import (
    ACCESS_LOG_VAULT_KEY,
    ACCESS_LOG_VAULT_URL,
    AccessLogVault,
    TickClock,
    access_chain,
    factory_on,
    resolving,
)

#: The recovery loop's interval (``main._PROVISIONING_RECOVERY_INTERVAL_SECONDS``).
_TICK: Final = timedelta(seconds=30)
#: How long Creek's managed vault stays up with nothing to do (``IDLE_EXIT_SECONDS``).
_VAULT_STOPS_AFTER: Final = timedelta(seconds=300)
#: Ticks in an hour: twelve times that.
_AN_HOUR_OF_TICKS: Final = 120
#: Everything one copy sends: a handshake, then one page of the log.
_ONE_COPY: Final = ["/v1/capabilities", "/v1/access-log"]
#: What an error's message may quote, and no log line may.
_PRIVATE_DETAIL: Final = "a made-up private detail"


class _Worker:
    """One web worker: its own memory of contacts, over the shared database."""

    def __init__(self, session: AsyncSession, clock: TickClock, resolve: ResolveClient) -> None:
        """Start having seen nothing."""
        self.contacts = VaultContacts(clock=clock)
        self._clock = clock
        self._factory = factory_on(session)
        self._resolve = resolve

    def use(self, user_id: int) -> None:
        """This app makes one call to the account's vault, which ends at once."""
        with self.contacts.calling(user_id):
            pass

    async def tick(self) -> None:
        """One recovery tick, now."""
        await ingest_vault_access_logs(
            self._factory, self._resolve, contacts=self.contacts, now=self._clock()
        )


@pytest.fixture
def clock() -> TickClock:
    """The time every worker reads."""
    return TickClock()


async def _account(session: AsyncSession, name: str) -> int:
    """An account with a vault of its own."""
    user = User(email=f"{name}@example.com", password_hash="x")  # pragma: allowlist secret
    session.add(user)
    await session.flush()
    assert user.id is not None
    await store_vault_config(
        session, user.id, vault_url=ACCESS_LOG_VAULT_URL, api_key=ACCESS_LOG_VAULT_KEY
    )
    await session.commit()
    return user.id


@pytest_asyncio.fixture
async def user_id(db_session: AsyncSession) -> AsyncIterator[int]:
    """The one account most of these tests need."""
    yield await _account(db_session, "copy_due")


async def _copied(session: AsyncSession, user_id: int) -> list[int]:
    """The ``seq`` of every row copied for the account."""
    result = await session.execute(
        select(VaultAccessRow.seq)
        .where(col(VaultAccessRow.user_id) == user_id)
        .order_by(col(VaultAccessRow.seq))
    )
    return list(result.scalars().all())


async def _state(session: AsyncSession, user_id: int) -> VaultAccessCopy | None:
    """The account's copy row as it stands now."""
    result = await session.execute(
        select(VaultAccessCopy)
        .where(col(VaultAccessCopy.user_id) == user_id)
        .execution_options(populate_existing=True)
    )
    return result.scalars().first()


# --- idle ------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_vault_nobody_has_used_is_never_dialled(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """An hour of ticks in two workers over a connected, unused vault: no request at all."""
    vault = AccessLogVault(access_chain([{}]))
    workers = [_Worker(db_session, clock, resolving({user_id: vault})) for _ in range(2)]

    for _ in range(_AN_HOUR_OF_TICKS):
        clock.advance(_TICK)
        for worker in workers:
            await worker.tick()

    assert vault.received == []


@pytest.mark.asyncio
async def test_after_one_use_there_is_one_copy_and_then_silence(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """The copy follows the call; an hour of ticks afterwards sends nothing more."""
    vault = AccessLogVault(access_chain([{}, {}]))
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)

    for _ in range(_AN_HOUR_OF_TICKS):
        clock.advance(_TICK)
        await worker.tick()

    assert vault.received == _ONE_COPY
    assert await _copied(db_session, user_id) == [1, 2]
    state = await _state(db_session, user_id)
    assert state is not None
    assert state.due_by is None


@pytest.mark.asyncio
async def test_the_rows_a_copys_own_handshake_adds_owe_no_copy(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Creek logs every handshake: the log grows by the copy itself, and nothing follows."""
    vault = AccessLogVault(access_chain([{}]))
    vault.logs_handshakes = True
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)

    for _ in range(_AN_HOUR_OF_TICKS):
        clock.advance(_TICK)
        await worker.tick()

    assert vault.received == _ONE_COPY
    assert await _copied(db_session, user_id) == [1, 2], "the copy holds its own handshake's row"


# --- in use ----------------------------------------------------------------------


def test_the_copy_after_a_use_finds_the_vault_still_awake() -> None:
    """Quiet, plus one tick each to be noted and to be found due, inside Creek's window."""
    assert QUIET_BEFORE_COPY + 2 * _TICK < _VAULT_STOPS_AFTER


@pytest.mark.asyncio
async def test_steady_use_is_copied_every_quarter_of_an_hour_not_every_tick(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Two workers serving one writer without a pause: a copy every quarter of an hour."""
    vault = AccessLogVault(access_chain([{}]))
    workers = [_Worker(db_session, clock, resolving({user_id: vault})) for _ in range(2)]

    for _ in range(_AN_HOUR_OF_TICKS):
        for worker in workers:
            worker.use(user_id)
        clock.advance(_TICK)
        for worker in workers:
            await worker.tick()

    copies = vault.received.count("/v1/access-log")
    assert vault.received == _ONE_COPY * copies
    assert copies == timedelta(hours=1) // (LONGEST_WAIT + _TICK)


@pytest.mark.asyncio
async def test_no_copy_starts_beside_a_call_in_progress(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """A reflection one worker is waiting on holds the overdue copy back in both."""
    vault = AccessLogVault(access_chain([{}]))
    serving, other = (_Worker(db_session, clock, resolving({user_id: vault})) for _ in range(2))
    serving.use(user_id)

    with serving.contacts.calling(user_id):
        for _ in range(_AN_HOUR_OF_TICKS):
            clock.advance(_TICK)
            await serving.tick()
            await other.tick()
        assert vault.received == []

    clock.advance(IN_CALL_HOLD)
    await other.tick()
    assert vault.received == _ONE_COPY


@pytest.mark.asyncio
async def test_the_next_use_copies_only_what_is_new(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Rows written while the vault slept and woke are asked for after the stored head."""
    vault = AccessLogVault(access_chain([{}, {}]))
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)
    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()

    clock.advance(timedelta(days=3))
    vault.rows = access_chain([{}, {}, {}, {}])
    worker.use(user_id)
    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()

    assert vault.cursors == [0, 2]
    assert await _copied(db_session, user_id) == [1, 2, 3, 4]


# --- what owes a copy ------------------------------------------------------------


class _AnsweredBy:
    """The connection pool the resolver's adapters borrow from, answered by a scripted vault."""

    def __init__(self, vault: AccessLogVault) -> None:
        """Answer every request from ``vault``."""
        self._client = httpx.AsyncClient(transport=httpx.MockTransport(vault))

    def get(self) -> httpx.AsyncClient:
        """The one client."""
        return self._client


async def _resolved_over(
    monkeypatch: pytest.MonkeyPatch, session: AsyncSession, user_id: int, vault: AccessLogVault
) -> CreekVaultPipelineClient:
    """The client the app's own resolver builds, its connections answered by ``vault``."""

    async def _dialable(_session: AsyncSession, _url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    monkeypatch.setattr("services.creek_vault_client._PINNED_VAULT_HTTP_POOL", _AnsweredBy(vault))
    return await resolve_creek_vault_client(session, user_id)


@pytest.mark.asyncio
async def test_a_call_through_the_resolver_owes_a_copy_and_the_copy_owes_none(
    monkeypatch: pytest.MonkeyPatch, db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """The real resolver and adapter: a wheel read is noted; a handshake and a log read are not."""
    vault = AccessLogVault(access_chain([{}]))
    contacts = VaultContacts(clock=clock)
    monkeypatch.setattr("dependencies.creek_vault.VAULT_CONTACTS", contacts)
    client = await _resolved_over(monkeypatch, db_session, user_id, vault)

    await client.handshake()
    await client.access_log(0, 1)
    assert contacts.take() == {}

    vault.answering = False
    with pytest.raises(CreekVaultError):
        await client.wheel()
    assert list(contacts.take()) == [user_id], "a lost answer may still be in the log"


@pytest.mark.asyncio
async def test_the_loop_run_through_the_resolver_never_feeds_itself(
    monkeypatch: pytest.MonkeyPatch, db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """The loop's own dials come from the noted resolver, and still one use is one copy."""
    vault = AccessLogVault(access_chain([{}]))
    worker = _Worker(db_session, clock, resolve_creek_vault_client)
    monkeypatch.setattr("dependencies.creek_vault.VAULT_CONTACTS", worker.contacts)
    await _resolved_over(monkeypatch, db_session, user_id, vault)
    worker.use(user_id)

    for _ in range(_AN_HOUR_OF_TICKS):
        clock.advance(_TICK)
        await worker.tick()

    assert vault.received == _ONE_COPY


@pytest.mark.asyncio
async def test_a_direct_call_is_copied_once_its_reused_yes_has_run_out(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Calls the vault served on the same yes, without asking again, are in the copy."""
    vault = AccessLogVault(access_chain([{"consumer": "claude-desktop"}]))
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.contacts.reached_directly(user_id)

    clock.advance(DIRECT_CALL_SETTLE + QUIET_BEFORE_COPY - timedelta(seconds=1))
    await worker.tick()
    assert vault.received == []

    vault.rows = access_chain([{"consumer": "claude-desktop"}] * 3)
    clock.advance(timedelta(seconds=1))
    await worker.tick()
    clock.advance(timedelta(hours=1))
    await worker.tick()

    assert vault.received == _ONE_COPY
    assert await _copied(db_session, user_id) == [1, 2, 3]


@pytest.mark.asyncio
async def test_a_copy_taken_inside_a_reused_yes_is_followed_by_another(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """An overdue copy does not close the window the agent may still be calling in."""
    vault = AccessLogVault(access_chain([{}]))
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)
    await record_contacts(factory_on(db_session), worker.contacts)
    clock.advance(LONGEST_WAIT)
    worker.contacts.reached_directly(user_id)
    await worker.tick()
    assert await _copied(db_session, user_id) == [1]

    vault.rows = access_chain([{}, {"consumer": "claude-desktop"}])
    clock.advance(DIRECT_CALL_SETTLE + QUIET_BEFORE_COPY)
    await worker.tick()

    assert await _copied(db_session, user_id) == [1, 2]
    assert vault.received == _ONE_COPY * 2


@pytest.mark.asyncio
async def test_an_agents_token_check_owes_a_copy_and_a_refused_one_does_not(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    clock: TickClock,
) -> None:
    """The vault's own question, asked through the real route with a really minted token."""
    monkeypatch.setenv("OAUTH_ISSUER_URL", oauth_flow.ISSUER)
    oauth_flow.install_signing_keys(monkeypatch)
    bearer = oauth_flow.install_handoff_bearer(monkeypatch, tmp_path)
    code, client_id, _resource, agents_owner = await oauth_flow.approved_code(
        async_client, db_session, "direct_agent"
    )
    exchanged = await oauth_flow.exchange(
        async_client, oauth_flow.code_exchange_form(code, client_id)
    )
    claims = oauth_flow.token_status_claims(exchanged.json()["access_token"])
    contacts = VaultContacts(clock=clock)
    monkeypatch.setattr(oauth_tokens_module, "VAULT_CONTACTS", contacts)

    refused = await async_client.post(
        oauth_flow.AGENT_TOKEN_STATUS_PATH, json=claims | {"sub": "nobody"}, headers=bearer
    )
    assert refused.json() == {"active": False}
    assert contacts.take() == {}

    allowed = await async_client.post(
        oauth_flow.AGENT_TOKEN_STATUS_PATH, json=claims, headers=bearer
    )
    assert allowed.status_code == HTTPStatus.OK
    assert allowed.json() == {"active": True}
    noted = contacts.take()
    assert list(noted) == [agents_owner]
    assert noted[agents_owner].until == clock() + DIRECT_CALL_SETTLE


# --- two workers -----------------------------------------------------------------


@pytest.mark.asyncio
async def test_two_workers_that_saw_the_same_activity_send_one_copy(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """The second worker's note is of a call the first worker's copy already holds."""
    vault = AccessLogVault(access_chain([{}]))
    first, second = (_Worker(db_session, clock, resolving({user_id: vault})) for _ in range(2))
    first.use(user_id)
    second.use(user_id)

    clock.advance(QUIET_BEFORE_COPY)
    await first.tick()
    clock.advance(timedelta(seconds=1))
    await second.tick()
    clock.advance(LONGEST_WAIT)
    await first.tick()

    assert vault.received == _ONE_COPY


@pytest.mark.asyncio
async def test_a_leased_copy_is_left_alone_until_its_worker_is_lost(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """One worker holds the copy; another takes it only once the lease has run out."""
    contacts = VaultContacts(clock=clock)
    with contacts.calling(user_id):
        pass
    await record_contacts(factory_on(db_session), contacts)
    clock.advance(QUIET_BEFORE_COPY)

    assert await claim(db_session, user_id, clock()) is not None
    assert await claim(db_session, user_id, clock()) is None

    clock.advance(CLAIM_LEASE)
    assert await claim(db_session, user_id, clock()) is not None


@pytest.mark.asyncio
async def test_a_call_made_while_a_copy_is_read_owes_the_next_one(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Another worker's call lands mid-copy: settling this copy does not forget it."""
    vault = AccessLogVault(access_chain([{}]))
    other = VaultContacts(clock=clock)

    async def _resolve(_session: AsyncSession, account: int) -> CreekVaultPipelineClient:
        clock.advance(timedelta(seconds=1))
        with other.calling(account):
            pass
        await record_contacts(factory_on(db_session), other)
        return vault.client()

    worker = _Worker(db_session, clock, _resolve)
    worker.use(user_id)
    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()

    state = await _state(db_session, user_id)
    assert state is not None
    assert state.due_by is not None
    assert state.claimed_until is None

    quiet = _Worker(db_session, clock, resolving({user_id: vault}))
    for _ in range(2):
        clock.advance(LONGEST_WAIT)
        await quiet.tick()
    assert vault.received == _ONE_COPY * 2


# --- a copy that does not finish -------------------------------------------------


@pytest.mark.asyncio
async def test_a_long_log_is_carried_on_by_the_next_tick(
    monkeypatch: pytest.MonkeyPatch, db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """Six rows at one a page and four pages a pass: two ticks, and no more."""
    monkeypatch.setattr(vault_access_ingest, "ACCESS_LOG_MAX_LIMIT", 1)
    vault = AccessLogVault(access_chain([{}] * 6))
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)

    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()
    assert await _copied(db_session, user_id) == [1, 2, 3, 4]
    for _ in range(3):
        clock.advance(_TICK)
        await worker.tick()

    assert await _copied(db_session, user_id) == [1, 2, 3, 4, 5, 6]
    assert vault.cursors == [0, 1, 2, 3, 4, 5]


@pytest.mark.asyncio
async def test_an_unanswered_copy_waits_longer_each_time_and_across_restarts(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """A fresh worker, which remembers nothing, keeps the wait the database holds."""
    vault = AccessLogVault(access_chain([{}]))
    vault.answering = False
    resolve = resolving({user_id: vault})
    first = _Worker(db_session, clock, resolve)
    first.use(user_id)
    clock.advance(QUIET_BEFORE_COPY)
    await first.tick()
    assert len(vault.received) == 1

    clock.advance(RETRY_WAIT_FIRST - timedelta(seconds=1))
    await _Worker(db_session, clock, resolve).tick()
    assert len(vault.received) == 1

    clock.advance(timedelta(seconds=1))
    await _Worker(db_session, clock, resolve).tick()
    assert len(vault.received) == 2

    clock.advance(RETRY_WAIT_FIRST)
    await _Worker(db_session, clock, resolve).tick()
    assert len(vault.received) == 2, "the second wait is twice the first"

    vault.answering = True
    clock.advance(RETRY_WAIT_FIRST)
    await _Worker(db_session, clock, resolve).tick()
    assert await _copied(db_session, user_id) == [1]


@pytest.mark.asyncio
async def test_a_fresh_contact_ends_the_wait(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """In use again after many failures: the ordinary wait applies, not the hours-long one."""
    vault = AccessLogVault(access_chain([{}]))
    vault.answering = False
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)
    for _ in range(10):
        clock.advance(RETRY_WAIT_MAX)
        await worker.tick()
    failed = len(vault.received)

    vault.answering = True
    clock.advance(timedelta(seconds=5))
    worker.use(user_id)
    await worker.tick()
    assert len(vault.received) == failed, "not at once, beside whoever is using it"

    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()
    assert await _copied(db_session, user_id) == [1]


def test_the_wait_doubles_to_its_ceiling() -> None:
    """One minute, two, four, and never more than six hours however often it fails."""
    assert [retry_wait(n) for n in range(3)] == [RETRY_WAIT_FIRST * n for n in (1, 2, 4)]
    assert retry_wait(9) == RETRY_WAIT_MAX
    assert retry_wait(10_000) == RETRY_WAIT_MAX


@pytest.mark.asyncio
async def test_a_vault_that_will_not_serve_its_log_is_not_asked_again(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """An older vault answered: there is nothing to copy, so nothing stays owed."""
    vault = AccessLogVault(access_chain([{}]), offered=False)
    worker = _Worker(db_session, clock, resolving({user_id: vault}))
    worker.use(user_id)

    for _ in range(_AN_HOUR_OF_TICKS):
        await worker.tick()
        clock.advance(_TICK)

    assert vault.received == ["/v1/capabilities"]


async def _tick_beside_a_healthy_account(
    session: AsyncSession, clock: TickClock, user_id: int, failing: ResolveClient
) -> None:
    """One tick owing two copies: ``user_id``'s resolves through ``failing``, the other is fine.

    The other account's log is copied whatever happened to the first, and the
    first stays owed, with a wait before it is tried again.
    """
    other = await _account(session, "copy_due_other")
    vault = AccessLogVault(access_chain([{}]))

    async def _resolve(resolving_in: AsyncSession, account: int) -> CreekVaultPipelineClient:
        return await failing(resolving_in, account) if account == user_id else vault.client()

    worker = _Worker(session, clock, _resolve)
    worker.use(user_id)
    clock.advance(timedelta(seconds=1))
    worker.use(other)
    clock.advance(QUIET_BEFORE_COPY)
    await worker.tick()

    assert await _copied(session, other) == [1]
    state = await _state(session, user_id)
    assert state is not None
    assert state.due_by is not None
    assert state.attempts == 1
    assert state.claimed_until is None


@pytest.fixture
def use_new_key(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[], None]]:
    """Encrypt under a key of its own from each call on, retiring the one before."""

    def _use() -> None:
        monkeypatch.setenv(journal_encryption.KEYS_ENV_VAR, Fernet.generate_key().decode())
        journal_encryption.reset_cache()

    yield _use
    monkeypatch.undo()
    journal_encryption.reset_cache()


def _copy_faults(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    """Everything the copy logged about an account it could not copy."""
    return [record for record in caplog.records if record.name == vault_access_ingest.logger.name]


@pytest.mark.asyncio
async def test_a_credential_under_a_retired_key_leaves_its_copy_owed(
    db_session: AsyncSession,
    clock: TickClock,
    use_new_key: Callable[[], None],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The real resolver cannot read the stored credential: retried later, not an error."""
    use_new_key()
    locked_out = await _account(db_session, "copy_due_retired_key")
    use_new_key()

    await _tick_beside_a_healthy_account(db_session, clock, locked_out, resolve_creek_vault_client)

    [record] = _copy_faults(caplog)
    assert record.getMessage() == "vault_access_ingest_fault"
    assert record.levelno == logging.WARNING


@pytest.mark.asyncio
@pytest.mark.parametrize("bug", [RuntimeError, KeyError, CreekVaultError])
async def test_an_unexpected_error_is_named_by_type_and_the_rest_are_copied(
    db_session: AsyncSession,
    clock: TickClock,
    user_id: int,
    caplog: pytest.LogCaptureFixture,
    bug: type[Exception],
) -> None:
    """A bug on one account's way is an error an operator can see, without its message."""

    async def _broken(_session: AsyncSession, _account: int) -> CreekVaultPipelineClient:
        raise bug(_PRIVATE_DETAIL)

    await _tick_beside_a_healthy_account(db_session, clock, user_id, _broken)

    [record] = _copy_faults(caplog)
    assert record.getMessage() == "vault_access_ingest_unexpected_error"
    assert record.levelno == logging.ERROR
    line = ContentFreeFormatter().format(record)
    assert f"{bug.__name__}: message_withheld" in line
    assert _PRIVATE_DETAIL not in line


# --- contacts that cannot be written ---------------------------------------------


@pytest.mark.asyncio
async def test_contacts_survive_a_database_that_is_away(
    db_session: AsyncSession, clock: TickClock, user_id: int
) -> None:
    """A tick that cannot write keeps its notes for the one that can."""
    contacts = VaultContacts(clock=clock)
    with contacts.calling(user_id):
        pass

    def _away() -> AsyncSession:
        raise OperationalError("connect", None, OSError("database is away"))

    await record_contacts(_away, contacts)  # type: ignore[arg-type]
    await record_contacts(factory_on(db_session), contacts)

    assert await _state(db_session, user_id) is not None
    assert contacts.take() == {}
