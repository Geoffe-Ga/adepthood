"""No write is committed early by a caller entering the account barrier (#4076).

``hold_account`` ends its caller's transaction before it waits, so a write the
caller had made and not committed would be committed there, outside the
transaction its author meant. These tests hand the barrier a session with each
kind of write in flight and assert the refusal, and that the write is still the
caller's to roll back. The other half matters as much: a session that wrote
nothing, or whose write is over, must pass, because a false alarm here is a
failed request.
"""

from __future__ import annotations

import ast
import logging
import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Final

import pytest
import pytest_asyncio
from sqlalchemy import delete, insert, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from models.user import User
from observability import ContentFreeFormatter
from services.account_egress_barrier import (
    WRITE_IN_FLIGHT_EVENT,
    WriteInFlightError,
    hold_account,
)
from services.creek_vault_client import LocalFallbackCreekVaultClient
from services.vault_pipeline_run_now import run_vault_pipeline_now
from session_writes import holds_uncommitted_write, register_session_write_tracking

_SRC: Final = Path(__file__).resolve().parents[1] / "src"
_NAME_BEFORE: Final = "before"
_NAME_WRITTEN: Final = "written"
_TEXTUAL_WRITE: Final = re.compile(
    r"\s*(insert|update|delete|merge|truncate|with)\b", re.IGNORECASE
)


def _user(name: str) -> User:
    """An account nobody has saved yet."""
    return User(
        email=f"{name}@example.com",
        password_hash="x",  # pragma: allowlist secret
        display_name=_NAME_BEFORE,
    )


@pytest_asyncio.fixture
async def user(db_session: AsyncSession) -> User:
    """A committed account, on a session with nothing in flight."""
    account = _user("barrier-writes")
    db_session.add(account)
    await db_session.commit()
    return account


async def _add(session: AsyncSession, _user_row: User) -> None:
    session.add(_user("pending"))


async def _change(_session: AsyncSession, user: User) -> None:
    user.display_name = _NAME_WRITTEN


async def _mark_deleted(session: AsyncSession, user: User) -> None:
    await session.delete(user)


async def _add_and_flush(session: AsyncSession, _user_row: User) -> None:
    session.add(_user("flushed"))
    await session.flush()


async def _insert(session: AsyncSession, _user_row: User) -> None:
    values = _user("inserted").model_dump(exclude={"id"})
    await session.execute(insert(User).values(**values))


async def _update(session: AsyncSession, user: User) -> None:
    await session.execute(
        update(User).where(col(User.id) == user.id).values(display_name=_NAME_WRITTEN)
    )


async def _delete(session: AsyncSession, user: User) -> None:
    await session.execute(delete(User).where(col(User.id) == user.id))


async def _flush_in_a_released_savepoint(session: AsyncSession, _user_row: User) -> None:
    async with session.begin_nested():
        session.add(_user("released"))


_Write = Callable[[AsyncSession, User], Awaitable[None]]

_PENDING: Final[tuple[_Write, ...]] = (_add, _change, _mark_deleted)
_SENT: Final[tuple[_Write, ...]] = (_add_and_flush, _insert, _update, _delete)


async def _names(session: AsyncSession) -> list[str | None]:
    """Every account's display name, as the database has it."""
    return list((await session.execute(select(User.display_name))).scalars().all())


@pytest.mark.asyncio
@pytest.mark.parametrize("write", [*_PENDING, *_SENT])
async def test_a_write_in_flight_is_refused_and_not_committed(
    db_session: AsyncSession, user: User, write: _Write
) -> None:
    """Unflushed, flushed or executed: the barrier raises and the caller can still undo it."""
    user_id = user.id
    assert user_id is not None
    await write(db_session, user)

    with pytest.raises(WriteInFlightError):
        async with hold_account(db_session, user_id):
            pytest.fail("the barrier was entered with a write in flight")

    await db_session.rollback()
    assert await _names(db_session) == [_NAME_BEFORE]


@pytest.mark.asyncio
async def test_a_call_site_with_a_pending_object_fails_loudly(
    db_session: AsyncSession, user: User, caplog: pytest.LogCaptureFixture
) -> None:
    """A real barriered call, reached with an object added: an error, not an early commit."""
    user_id = user.id
    assert user_id is not None
    db_session.add(_user("pending-at-a-call-site"))

    with pytest.raises(WriteInFlightError) as refused:
        await run_vault_pipeline_now(db_session, LocalFallbackCreekVaultClient(), user_id)

    [record] = [item for item in caplog.records if item.levelno == logging.ERROR]
    assert record.getMessage() == WRITE_IN_FLIGHT_EVENT
    assert refused.type.safe_code == WRITE_IN_FLIGHT_EVENT
    assert "example.com" not in ContentFreeFormatter().format(record)


async def _nothing(_session: AsyncSession, _user_row: User) -> None:
    """A session that has done nothing since its last commit."""


async def _read(session: AsyncSession, _user_row: User) -> None:
    await session.execute(select(User))


async def _commit_a_write(session: AsyncSession, user: User) -> None:
    await _update(session, user)
    await session.commit()
    await _read(session, user)


async def _roll_back_a_write(session: AsyncSession, user: User) -> None:
    await _update(session, user)
    await session.rollback()
    await _read(session, user)


async def _lose_a_unique_key_race(session: AsyncSession, user: User) -> None:
    """An insert the database refused, caught as ``services.invitations`` catches one."""
    await _read(session, user)
    with pytest.raises(IntegrityError):
        async with session.begin_nested():
            session.add(User(email=user.email, password_hash="x"))  # pragma: allowlist secret


async def _roll_back_a_savepoint(session: AsyncSession, user: User) -> None:
    """A savepoint undone with another released inside it."""
    await _read(session, user)
    lost = await session.begin_nested()
    await _update(session, user)
    await _flush_in_a_released_savepoint(session, user)
    await lost.rollback()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before",
    [
        _nothing,
        _read,
        _commit_a_write,
        _roll_back_a_write,
        _lose_a_unique_key_race,
        _roll_back_a_savepoint,
    ],
)
async def test_a_caller_with_nothing_in_flight_enters(
    db_session: AsyncSession, user: User, before: _Write
) -> None:
    """A read, or a write that is committed or undone, never trips the refusal."""
    user_id = user.id
    assert user_id is not None
    await before(db_session, user)

    async with hold_account(db_session, user_id):
        assert not db_session.in_transaction()


@pytest.mark.asyncio
async def test_a_write_outside_a_rolled_back_savepoint_is_still_in_flight(
    db_session: AsyncSession, user: User
) -> None:
    """The savepoint's rollback undid its own write, not the one made before it."""
    await _update(db_session, user)
    lost = await db_session.begin_nested()
    await _add_and_flush(db_session, user)
    await lost.rollback()

    assert holds_uncommitted_write(db_session)


@pytest.mark.asyncio
async def test_a_write_in_a_released_savepoint_is_still_in_flight(
    db_session: AsyncSession, user: User
) -> None:
    """Releasing a savepoint commits nothing: its write belongs to the open transaction."""
    await _flush_in_a_released_savepoint(db_session, user)

    assert holds_uncommitted_write(db_session)


def test_the_listeners_are_installed_once() -> None:
    """``database`` installed them at import, so another call installs nothing."""
    assert register_session_write_tracking() is False


def _textual_statements() -> dict[str, str]:
    """Every literal passed to ``text(...)`` in ``src/``, by where it is."""
    found: dict[str, str] = {}
    for path in _SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] == "text":
                literal = ast.unparse(node.args[0]).lstrip("f").strip("'\"") if node.args else ""
                found[f"{path.relative_to(_SRC)}:{node.lineno}"] = literal
    return found


def test_no_source_module_writes_through_textual_sql() -> None:
    """The one write the tracking cannot see is one nothing here makes.

    ``text("UPDATE ...")`` carries no statement kind, so it would slip past the
    refusal. Write it as ``update(...)`` instead, or teach the tracking about it.
    """
    statements = _textual_statements()
    assert any("pg_advisory_lock" in sql for sql in statements.values()), "the scan read nothing"
    assert {at: sql for at, sql in statements.items() if _TEXTUAL_WRITE.match(sql)} == {}
