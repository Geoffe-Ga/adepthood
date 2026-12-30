"""Restoring a backup must not resurrect what a user deleted (#3063 AC9-12).

A backup taken before a deletion still holds the deleted account and the
soft-deleted entry, and the deletion's own record (the audit row, the
``deleted_at`` stamp) lives in the same database, so restoring the backup
loses the record along with the deletion. The fix is to export content-free
tombstones *before* the restore and reapply them to the restored database
*before* cutover.

These drills run that sequence on a real file-backed SQLite database: seed,
snapshot (file copy), delete, export, restore the snapshot, reapply. Each one
first asserts that the resurrection is **observable** after the restore -- the
deleted account can sign in, the deleted entry can be read -- so the
after-reapply assertions cannot pass on an empty database.
"""

from __future__ import annotations

import json
import logging
import shutil
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlmodel import SQLModel, col

from domain import retention
from domain.account_deletion import POLICY
from main import app, lifespan
from models.journal_entry import VAULT_DESTINATION_WIDTH, JournalClassification, JournalEntry
from models.journal_withdrawal_obligation import (
    JournalWithdrawalObligation,
    JournalWithdrawalState,
)
from models.letter_source import LetterSource
from models.marginalia import Marginalia, MarginaliaKind
from models.promoted_quote import PromotedQuote
from models.restore_marker import RestoreMarker, RestoreState
from models.user import User
from models.voice_draft_retraction import VoiceDraftRetraction, VoiceDraftRetractionState
from services import restore_suppression
from services.account_deletion import (
    Account,
    AccountVaultDisposition,
    DeletionReceipt,
    ErasurePolicyGapError,
)
from services.journal_retention import PURGE_MIN_RETENTION_DAYS, purge_soft_deleted_entries
from services.restore_suppression import (
    RESTORE_ID_ENV_VAR,
    RESTORE_SUPPRESSION_REQUIRED_ENV_VAR,
    TOMBSTONE_FORMAT_VERSION,
    AccountTombstone,
    EntryTombstone,
    IntimateTombstone,
    ObligationTombstone,
    RestoreAlreadyCompleteError,
    RestoreNotReappliedError,
    RetentionGapError,
    TombstoneSet,
    assert_restore_reapplied,
    export_tombstones,
    reapply_tombstones,
)
from tests.helpers.account_seed import SeedAccount, seed_one_row_everywhere, seed_shared_tables
from tests.helpers.telemetry_canaries import SHORT_CANARY, assert_no_canary

_PASSWORD = "securepassword123"  # pragma: allowlist secret
_DB_FILE = "concurrent.db"
_SNAPSHOT_FILE = "snapshot.db"
_RESTORE_ID = "drill-1"
_GATE_RESTORE_ID = "r9"
# The tombstone file's complete, content-free field set. A new field is added
# here deliberately, after deciding it carries no email, prose or hash.
_TOMBSTONE_TOP_KEYS = {"version", "accounts", "entries", "intimate", "obligations"}
_ACCOUNT_KEYS = {"user_id", "deleted_at"}
_ENTRY_KEYS = {"entry_id", "user_id", "timestamp", "deleted_at"}
# #3214: an Intimate page and an owed withdrawal. The destination is the opaque
# vault fingerprint the obligation is bound to -- not a content hash, not a URL.
_INTIMATE_KEYS = {"entry_id", "user_id", "timestamp"}
_OBLIGATION_KEYS = {"entry_id", "user_id", "timestamp", "state", "destination"}
# A vault destination fingerprint, as dependencies.creek_vault records one.
_DESTINATION = "the-vault-the-copy-went-to"


@dataclass(frozen=True)
class _Person:
    """One signed-up account in the drill."""

    headers: dict[str, str]
    user_id: int
    email: str


@pytest.fixture(autouse=True)
def _gate_env_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test starts with the default-off gate, whatever the shell says."""
    monkeypatch.delenv(RESTORE_SUPPRESSION_REQUIRED_ENV_VAR, raising=False)
    monkeypatch.delenv(RESTORE_ID_ENV_VAR, raising=False)


async def _signup(client: AsyncClient, name: str) -> _Person:
    email = f"{name}@example.com"
    resp = await client.post("/auth/signup", json={"email": email, "password": _PASSWORD})
    assert resp.status_code == HTTPStatus.OK
    data = resp.json()
    return _Person({"Authorization": f"Bearer {data['token']}"}, data["user_id"], email)


async def _login_status(client: AsyncClient, person: _Person) -> int:
    resp = await client.post("/auth/login", json={"email": person.email, "password": _PASSWORD})
    return resp.status_code


async def _write(client: AsyncClient, person: _Person, body: str) -> int:
    resp = await client.post(
        "/journal/",
        json={"message": body, "classification": "personal"},
        headers=person.headers,
    )
    assert resp.status_code in {HTTPStatus.OK, HTTPStatus.CREATED}
    return int(resp.json()["id"])


async def _delete_account(client: AsyncClient, person: _Person) -> None:
    resp = await client.request(
        "DELETE", "/users/me", json={"confirm_email": person.email}, headers=person.headers
    )
    assert resp.status_code == HTTPStatus.OK


def _engine(factory: async_sessionmaker[AsyncSession]) -> AsyncEngine:
    engine = factory.kw["bind"]
    assert isinstance(engine, AsyncEngine)
    return engine


async def _snapshot(factory: async_sessionmaker[AsyncSession], tmp_path: Path) -> Path:
    """Copy the database file, with every pooled connection closed first."""
    await _engine(factory).dispose()
    target = tmp_path / _SNAPSHOT_FILE
    shutil.copyfile(tmp_path / _DB_FILE, target)
    return target


async def _restore(factory: async_sessionmaker[AsyncSession], snapshot: Path) -> None:
    """Swap the snapshot back in, as a restore into an empty database would."""
    await _engine(factory).dispose()
    shutil.copyfile(snapshot, snapshot.with_name(_DB_FILE))


async def _export(factory: async_sessionmaker[AsyncSession]) -> TombstoneSet:
    async with factory() as session:
        return await export_tombstones(session)


async def _entry_count(factory: async_sessionmaker[AsyncSession], user_id: int) -> int:
    async with factory() as session:
        result = await session.execute(
            select(func.count())
            .select_from(JournalEntry)
            .where(col(JournalEntry.user_id) == user_id)
        )
        return int(result.scalar_one())


async def _marker(
    factory: async_sessionmaker[AsyncSession], restore_id: str
) -> RestoreMarker | None:
    async with factory() as session:
        result = await session.execute(
            select(RestoreMarker).where(col(RestoreMarker.restore_id) == restore_id)
        )
        return result.scalar_one_or_none()


async def _make_intimate(client: AsyncClient, person: _Person, entry_id: int) -> None:
    """Reclassify the page Intimate through the API, as its writer would."""
    resp = await client.patch(
        f"/journal/{entry_id}", json={"classification": "intimate"}, headers=person.headers
    )
    assert resp.status_code == HTTPStatus.OK, resp.text


async def _owe(
    factory: async_sessionmaker[AsyncSession],
    person: _Person,
    entry_id: int,
    state: JournalWithdrawalState,
) -> None:
    """Record an open withdrawal obligation, as a DELETE the vault could not confirm leaves."""
    async with factory() as session:
        session.add(
            JournalWithdrawalObligation(
                user_id=person.user_id,
                journal_entry_id=entry_id,
                state=state.value,
                destination=_DESTINATION,
            )
        )
        await session.commit()


async def _obligation(
    factory: async_sessionmaker[AsyncSession], entry_id: int
) -> tuple[str, str | None] | None:
    """The page's obligation as ``(state, destination)``, or ``None`` when it has none."""
    async with factory() as session:
        row = (
            await session.execute(
                select(JournalWithdrawalObligation).where(
                    col(JournalWithdrawalObligation.journal_entry_id) == entry_id
                )
            )
        ).scalar_one_or_none()
        return None if row is None else (row.state, row.destination)


async def _classification(factory: async_sessionmaker[AsyncSession], entry_id: int) -> str:
    async with factory() as session:
        entry = await session.get(JournalEntry, entry_id)
        assert entry is not None
        return str(entry.classification)


@pytest.mark.asyncio
async def test_restored_backup_does_not_resurrect_deleted_account(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """A deleted account cannot sign in again after a restore plus reapply."""
    client, factory = concurrent_async_client, concurrent_session_factory
    alice = await _signup(client, "alice")
    bob = await _signup(client, "bob")
    await _write(client, alice, "alice's page")
    await _write(client, bob, "bob's page")
    snapshot = await _snapshot(factory, tmp_path)

    await _delete_account(client, alice)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    assert await _login_status(client, alice) == HTTPStatus.OK  # resurrection is real
    assert await _entry_count(factory, alice.user_id) == 1

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert await _login_status(client, alice) == HTTPStatus.UNAUTHORIZED
    assert await _entry_count(factory, alice.user_id) == 0
    assert await _login_status(client, bob) == HTTPStatus.OK
    assert await _entry_count(factory, bob.user_id) == 1
    assert receipt.accounts_reapplied == 1
    marker = await _marker(factory, _RESTORE_ID)
    assert marker is not None
    assert marker.state == RestoreState.COMPLETE.value
    assert marker.accounts_reapplied == 1


@pytest.mark.asyncio
async def test_restored_backup_does_not_resurrect_soft_deleted_entry(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """A deleted page is unreadable, unlisted and unexported after reapply."""
    client, factory = concurrent_async_client, concurrent_session_factory
    alice = await _signup(client, "alice")
    gone = await _write(client, alice, "the page alice deleted")
    kept = await _write(client, alice, "the page alice kept")
    snapshot = await _snapshot(factory, tmp_path)

    resp = await client.delete(f"/journal/{gone}", headers=alice.headers)
    assert resp.status_code == HTTPStatus.NO_CONTENT
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    resp = await client.get(f"/journal/{gone}", headers=alice.headers)
    assert resp.status_code == HTTPStatus.OK  # resurrection is real

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.entries_reapplied == 1
    resp = await client.get(f"/journal/{gone}", headers=alice.headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND
    listed = {
        item["id"]
        for item in (await client.get("/journal/", headers=alice.headers)).json()["items"]
    }
    assert gone not in listed
    assert kept in listed
    export = (await client.get("/users/me/export", headers=alice.headers)).json()
    exported = {entry["id"] for entry in export["records"]["journal_entries"]}
    assert gone not in exported
    assert kept in exported


@pytest.mark.asyncio
async def test_reapply_is_idempotent_and_survives_interruption(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A run killed midway converges on rerun; a completed restore refuses a third."""
    client, factory = concurrent_async_client, concurrent_session_factory
    alice = await _signup(client, "alice")
    carol = await _signup(client, "carol")
    snapshot = await _snapshot(factory, tmp_path)
    await _delete_account(client, alice)
    await _delete_account(client, carol)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    real_delete = restore_suppression.delete_account
    calls = 0

    async def _dies_on_second(
        session: AsyncSession,
        account: Account,
        *,
        vault_disposition: AccountVaultDisposition,
    ) -> DeletionReceipt:
        nonlocal calls
        calls += 1
        if calls == 2:
            msg = "synthetic crash mid-reapply"
            raise RuntimeError(msg)
        return await real_delete(session, account, vault_disposition=vault_disposition)

    monkeypatch.setattr(restore_suppression, "delete_account", _dies_on_second)
    with pytest.raises(RuntimeError, match="synthetic crash"):
        await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)
    marker = await _marker(factory, _RESTORE_ID)
    assert marker is not None
    assert marker.state == RestoreState.IN_PROGRESS.value
    assert await _login_status(client, alice) == HTTPStatus.UNAUTHORIZED
    assert await _login_status(client, carol) == HTTPStatus.OK

    monkeypatch.setattr(restore_suppression, "delete_account", real_delete)
    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)
    assert receipt.accounts_reapplied == 1
    assert receipt.accounts_absent == 1
    assert await _login_status(client, carol) == HTTPStatus.UNAUTHORIZED

    with pytest.raises(RestoreAlreadyCompleteError):
        await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)


async def _created_at(factory: async_sessionmaker[AsyncSession], user_id: int) -> datetime:
    async with factory() as session:
        user = await session.get(User, user_id)
        assert user is not None
        created = user.created_at
    return created if created.tzinfo else created.replace(tzinfo=UTC)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("offset", "survives"),
    [
        (timedelta(seconds=-1), True),  # created after the deletion: a reused id
        (timedelta(0), True),  # created the instant it was deleted: not the same account
        (timedelta(seconds=1), False),  # created before the deletion: the deleted account
    ],
)
async def test_tombstone_never_touches_a_reused_id(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    offset: timedelta,
    *,
    survives: bool,
) -> None:
    """An account created at or after the tombstone's instant is someone else."""
    client, factory = concurrent_async_client, concurrent_session_factory
    dana = await _signup(client, "dana")
    created = await _created_at(factory, dana.user_id)
    tombstones = TombstoneSet(
        accounts=(AccountTombstone(user_id=dana.user_id, deleted_at=created + offset),),
        entries=(),
    )

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    expected = HTTPStatus.OK if survives else HTTPStatus.UNAUTHORIZED
    assert await _login_status(client, dana) == expected
    assert receipt.identity_mismatches == (1 if survives else 0)


@pytest.mark.asyncio
async def test_entry_tombstone_for_another_owner_is_a_mismatch(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """An entry id now owned by a different account is never re-stamped."""
    client, factory = concurrent_async_client, concurrent_session_factory
    erin = await _signup(client, "erin")
    entry_id = await _write(client, erin, "erin's page")
    tombstones = TombstoneSet(
        accounts=(),
        entries=(
            EntryTombstone(
                entry_id=entry_id,
                user_id=erin.user_id + 1,
                timestamp=await _created(factory, entry_id),
                deleted_at=datetime.now(UTC),
            ),
        ),
    )

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.identity_mismatches == 1
    resp = await client.get(f"/journal/{entry_id}", headers=erin.headers)
    assert resp.status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_reapply_refuses_on_policy_gap(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A hole in the deletion policy or the retention registry changes nothing."""
    client, factory = concurrent_async_client, concurrent_session_factory
    fay = await _signup(client, "fay")
    tombstones = TombstoneSet(
        accounts=(
            AccountTombstone(user_id=fay.user_id, deleted_at=datetime.now(UTC) + timedelta(days=1)),
        ),
        entries=(),
    )

    with monkeypatch.context() as patched:
        patched.setattr(
            "domain.account_deletion.POLICY",
            {name: rule for name, rule in POLICY.items() if name != "habit"},
        )
        with pytest.raises(ErasurePolicyGapError):
            await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    with monkeypatch.context() as patched:
        patched.setattr(
            retention,
            "RETENTION",
            {name: rule for name, rule in retention.RETENTION.items() if name != "habit"},
        )
        with pytest.raises(RetentionGapError):
            await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert await _login_status(client, fay) == HTTPStatus.OK
    assert await _marker(factory, _RESTORE_ID) is None


@pytest.mark.asyncio
async def test_startup_gate_refuses_without_marker(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With the gate on, the app will not serve until this restore was reapplied."""
    del concurrent_async_client
    factory = concurrent_session_factory

    await assert_restore_reapplied(factory)  # default off: returns without a marker

    monkeypatch.setenv(RESTORE_SUPPRESSION_REQUIRED_ENV_VAR, "1")
    with pytest.raises(RestoreNotReappliedError, match="RESTORE_ID"):
        await assert_restore_reapplied(factory)

    monkeypatch.setenv(RESTORE_ID_ENV_VAR, _GATE_RESTORE_ID)
    with pytest.raises(RestoreNotReappliedError, match=f"RESTORE_ID={_GATE_RESTORE_ID}"):
        await assert_restore_reapplied(factory)

    with (
        patch("main.async_session_factory", new=factory),
        patch("main.require_database_schema_current", new=AsyncMock()),
        patch("main._seed_startup_data", new=AsyncMock()) as seed,
        pytest.raises(RestoreNotReappliedError),
    ):
        async with lifespan(app):
            pytest.fail("an unreapplied restore reached the serving lifespan")
    seed.assert_not_called()

    await reapply_tombstones(
        factory, TombstoneSet(accounts=(), entries=()), restore_id=_GATE_RESTORE_ID
    )
    await assert_restore_reapplied(factory)  # a complete marker satisfies the gate


@pytest.mark.parametrize("raw", ["yes", "on", "2"])
@pytest.mark.asyncio
async def test_startup_gate_refuses_an_unreadable_switch(
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
    raw: str,
) -> None:
    """A switch nobody can read fails closed rather than quietly serving."""
    monkeypatch.setenv(RESTORE_SUPPRESSION_REQUIRED_ENV_VAR, raw)
    with pytest.raises(RestoreNotReappliedError, match=RESTORE_SUPPRESSION_REQUIRED_ENV_VAR):
        await assert_restore_reapplied(concurrent_session_factory)


@pytest.mark.asyncio
async def test_tombstone_file_and_logs_are_content_free(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Neither the tombstone file nor any log line carries an email or a word written."""
    client, factory = concurrent_async_client, concurrent_session_factory
    name = SHORT_CANARY.lower()
    gina = await _signup(client, name)
    hal = await _signup(client, "hal")
    await _write(client, gina, SHORT_CANARY)
    page = await _write(client, hal, SHORT_CANARY)
    intimate = await _write(client, hal, SHORT_CANARY)
    pending = await _write(client, hal, SHORT_CANARY)
    snapshot = await _snapshot(factory, tmp_path)
    await client.delete(f"/journal/{page}", headers=hal.headers)
    await _make_intimate(client, hal, intimate)
    await _owe(factory, hal, pending, JournalWithdrawalState.PENDING_DELETE)
    await _delete_account(client, gina)

    caplog.set_level(logging.INFO)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)
    await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    document = tombstones.to_json()
    blob = json.dumps(document)
    assert_no_canary(blob, SHORT_CANARY)
    assert gina.email not in blob
    assert hal.email not in blob
    assert set(document) == _TOMBSTONE_TOP_KEYS
    for key, fields in (
        ("accounts", _ACCOUNT_KEYS),
        ("entries", _ENTRY_KEYS),
        ("intimate", _INTIMATE_KEYS),
        ("obligations", _OBLIGATION_KEYS),
    ):
        items = document[key]
        assert isinstance(items, list)
        assert items, f"no {key} tombstone -- the field check would be vacuous"
        assert all(set(item) == fields for item in items)

    records = [record for record in caplog.records if record.name.startswith("services.restore")]
    assert records, "reapply logged nothing -- the absence check would be vacuous"
    for record in caplog.records:
        rendered = f"{record.getMessage()} {record.__dict__!r}"
        assert_no_canary(rendered, SHORT_CANARY)
        assert gina.email not in rendered


def _document(**fields: object) -> dict[str, object]:
    """A current-format tombstone document: empty lists, with ``fields`` overriding."""
    return {
        "version": TOMBSTONE_FORMAT_VERSION,
        "accounts": [],
        "entries": [],
        "intimate": [],
        "obligations": [],
        **fields,
    }


_GOOD_ENTRY = {
    "entry_id": 1,
    "user_id": 1,
    "timestamp": "2025-12-01T09:30:00.123456+00:00",
    "deleted_at": "2026-01-01T00:00:00+00:00",
}
_GOOD_INTIMATE = {"entry_id": 2, "user_id": 1, "timestamp": "2025-12-02T09:30:00.123456+00:00"}
_GOOD_OBLIGATION = {
    "entry_id": 3,
    "user_id": 1,
    "timestamp": "2025-12-03T09:30:00.123456+00:00",
    "state": "pending_delete",
    "destination": _DESTINATION,
}


def test_tombstone_file_round_trips_and_rejects_junk() -> None:
    """A tombstone file survives JSON and a malformed one is refused, not guessed at."""
    original = TombstoneSet(
        accounts=(AccountTombstone(user_id=3, deleted_at=datetime(2026, 1, 2, tzinfo=UTC)),),
        entries=(
            EntryTombstone(
                entry_id=9,
                user_id=4,
                timestamp=datetime(2025, 12, 1, 9, 30, 0, 123456, tzinfo=UTC),
                deleted_at=datetime(2026, 1, 3, tzinfo=UTC),
            ),
        ),
        intimate=(
            IntimateTombstone(
                entry_id=10, user_id=4, timestamp=datetime(2025, 12, 2, 8, 0, 0, 1, tzinfo=UTC)
            ),
        ),
        obligations=(
            ObligationTombstone(
                entry_id=11,
                user_id=4,
                timestamp=datetime(2025, 12, 3, 8, 0, 0, 2, tzinfo=UTC),
                state=JournalWithdrawalState.PENDING_DELETE,
                destination=_DESTINATION,
            ),
            ObligationTombstone(
                entry_id=12,
                user_id=4,
                timestamp=datetime(2025, 12, 4, 8, 0, 0, 3, tzinfo=UTC),
                state=JournalWithdrawalState.UNCONFIRMED,
                destination=None,  # a copy made before destination binding
            ),
        ),
    )
    assert TombstoneSet.from_json(json.loads(json.dumps(original.to_json()))) == original
    junk_documents: tuple[object, ...] = (
        [],
        _document(version=99),
        # The first format carried no creation stamp; it cannot be reapplied safely.
        {
            "version": 1,
            "accounts": [],
            "entries": [{"entry_id": 1, "user_id": 1, "deleted_at": "2026-01-01T00:00:00+00:00"}],
        },
        # The second carried no Intimate pages or obligations: reapplying it
        # would silently forget both (#3214).
        {"version": 2, "accounts": [], "entries": [_GOOD_ENTRY]},
        {k: v for k, v in _document().items() if k != "obligations"},
        _document(accounts=[{"user_id": "x", "deleted_at": "2026-01-01T00:00:00+00:00"}]),
        _document(accounts=[{"user_id": 1, "deleted_at": "not a date"}]),
        _document(email="x@example.com"),
        # Entry stamps, field by field, in the current format.
        _document(entries=[{"entry_id": 1, "user_id": 1}]),
        _document(entries=[{k: v for k, v in _GOOD_ENTRY.items() if k != "timestamp"}]),
        _document(entries=[{**_GOOD_ENTRY, "timestamp": 123}]),
        _document(entries=[{**_GOOD_ENTRY, "timestamp": "not a date"}]),
        # Without an offset an instant names no moment: refused, never assumed UTC.
        _document(entries=[{**_GOOD_ENTRY, "timestamp": "2025-12-01T09:30:00.123456"}]),
        _document(entries=[{**_GOOD_ENTRY, "timestamp": "2025-12-01"}]),
        _document(accounts=[{"user_id": 1, "deleted_at": "2026-01-01T00:00:00"}]),
        # Intimate pages: exactly the identity fields, nothing written.
        _document(intimate=[{**_GOOD_INTIMATE, "message": "x"}]),
        _document(intimate=[{**_GOOD_INTIMATE, "timestamp": "2025-12-02T09:30:00"}]),
        _document(intimate=[{**_GOOD_INTIMATE, "entry_id": 0}]),
        # Obligations: only an open state, only a fingerprint-shaped binding.
        _document(obligations=[{**_GOOD_OBLIGATION, "state": "confirmed"}]),
        _document(obligations=[{**_GOOD_OBLIGATION, "state": 1}]),
        _document(obligations=[{**_GOOD_OBLIGATION, "destination": ""}]),
        _document(obligations=[{**_GOOD_OBLIGATION, "destination": 7}]),
        _document(
            obligations=[{**_GOOD_OBLIGATION, "destination": "v" * (VAULT_DESTINATION_WIDTH + 1)}]
        ),
        _document(obligations=[{k: v for k, v in _GOOD_OBLIGATION.items() if k != "timestamp"}]),
    )
    good = _document(
        entries=[_GOOD_ENTRY], intimate=[_GOOD_INTIMATE], obligations=[_GOOD_OBLIGATION]
    )
    parsed = TombstoneSet.from_json(good)  # the junk differs from this only
    assert (len(parsed.entries), len(parsed.intimate), len(parsed.obligations)) == (1, 1, 1)
    for junk in junk_documents:
        with pytest.raises(restore_suppression.MalformedTombstoneError):
            TombstoneSet.from_json(junk)


@pytest.mark.asyncio
async def test_restoring_a_post_delete_backup_after_a_purge_keeps_the_page_hidden(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """Smoke test: a backup taken after the soft delete restores the page still deleted.

    This does not prove the purge floor. The snapshot is taken after the
    delete, so it would pass with any window. The floor's proof is the
    property test in ``tests/test_journal_retention.py``: every backup leg's
    oldest live copy is younger than the floor. This test only pins the other
    half of the argument: a restored row that carries its ``deleted_at`` stamp
    stays out of every read path once the live entry has been purged.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    alice = await _signup(client, "alice")
    gone = await _write(client, alice, "the page alice deleted")
    kept = await _write(client, alice, "the page alice kept")
    resp = await client.delete(f"/journal/{gone}", headers=alice.headers)
    assert resp.status_code == HTTPStatus.NO_CONTENT
    async with factory() as session:
        await session.execute(
            update(JournalEntry)
            .where(col(JournalEntry.id) == gone)
            .values(deleted_at=datetime.now(UTC) - timedelta(days=PURGE_MIN_RETENTION_DAYS + 1))
        )
        await session.commit()
    oldest_live_backup = await _snapshot(factory, tmp_path)

    async with factory() as session:
        result = await purge_soft_deleted_entries(session, older_than_days=PURGE_MIN_RETENTION_DAYS)
    assert result.deleted == 1
    await _restore(factory, oldest_live_backup)

    assert await _entry_count(factory, alice.user_id) == 2  # the row is back...
    resp = await client.get(f"/journal/{gone}", headers=alice.headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND  # ...but still deleted
    listed = {
        item["id"]
        for item in (await client.get("/journal/", headers=alice.headers)).json()["items"]
    }
    assert listed == {kept}
    export = (await client.get("/users/me/export", headers=alice.headers)).json()
    assert {entry["id"] for entry in export["records"]["journal_entries"]} == {kept}


def _utc(stamp: datetime) -> datetime:
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)


async def _created(factory: async_sessionmaker[AsyncSession], entry_id: int) -> datetime:
    """The entry's stored ``timestamp``, read as UTC."""
    async with factory() as session:
        entry = await session.get(JournalEntry, entry_id)
        assert entry is not None
        return _utc(entry.timestamp)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("offset", "survives"),
    [
        (timedelta(microseconds=-1), True),  # a different page holding the id
        (timedelta(0), False),  # the very page the tombstone describes
        (timedelta(microseconds=1), True),  # a different page holding the id
    ],
)
async def test_entry_tombstone_never_touches_a_reused_id(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    offset: timedelta,
    *,
    survives: bool,
) -> None:
    """Only the page whose stored creation stamp matches the tombstone is re-deleted.

    After a restore the entry sequence rewinds, so a page the owner writes
    afterwards can take a deleted page's id. It cannot also share the deleted
    page's stored ``timestamp`` to the microsecond.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    ida = await _signup(client, "ida")
    entry_id = await _write(client, ida, "ida's page")
    created = await _created(factory, entry_id)
    tombstones = TombstoneSet(
        accounts=(),
        entries=(
            EntryTombstone(
                entry_id=entry_id,
                user_id=ida.user_id,
                timestamp=created + offset,
                deleted_at=datetime.now(UTC),
            ),
        ),
    )

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    resp = await client.get(f"/journal/{entry_id}", headers=ida.headers)
    assert resp.status_code == (HTTPStatus.OK if survives else HTTPStatus.NOT_FOUND)
    assert receipt.identity_mismatches == (1 if survives else 0)


@pytest.mark.asyncio
async def test_a_backdated_new_page_reusing_the_id_is_skipped(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A backdated new page is still a different page: its stamp is not the deleted one's."""
    client, factory = concurrent_async_client, concurrent_session_factory
    jo = await _signup(client, "jo")
    resp = await client.post(
        "/journal/",
        json={"message": "backdated", "classification": "personal", "entry_date": "2020-01-01"},
        headers=jo.headers,
    )
    assert resp.status_code in {HTTPStatus.OK, HTTPStatus.CREATED}
    entry_id = int(resp.json()["id"])
    deleted_page_created = datetime.now(UTC) - timedelta(days=3)
    assert await _created(factory, entry_id) != deleted_page_created
    tombstones = TombstoneSet(
        accounts=(),
        entries=(
            EntryTombstone(
                entry_id=entry_id,
                user_id=jo.user_id,
                timestamp=deleted_page_created,
                deleted_at=datetime.now(UTC) - timedelta(days=1),
            ),
        ),
    )

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.identity_mismatches == 1
    assert (
        await client.get(f"/journal/{entry_id}", headers=jo.headers)
    ).status_code == HTTPStatus.OK


@pytest.mark.asyncio
async def test_a_resurrected_page_edited_after_the_restore_is_still_suppressed(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """An edit, or any system write, after the restore does not make a deleted page new.

    The restored row's ``updated_at`` moves with every write; its creation
    stamp does not, so the page is still recognised and re-deleted.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    max_ = await _signup(client, "max")
    gone = await _write(client, max_, "the page max deleted")
    snapshot = await _snapshot(factory, tmp_path)
    resp = await client.delete(f"/journal/{gone}", headers=max_.headers)
    assert resp.status_code == HTTPStatus.NO_CONTENT
    tombstones = await _export(factory)
    await _restore(factory, snapshot)
    resp = await client.patch(
        f"/journal/{gone}", json={"title": "touched after the restore"}, headers=max_.headers
    )
    assert resp.status_code == HTTPStatus.OK  # resurrected, and now written to

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.entries_reapplied == 1
    assert receipt.identity_mismatches == 0
    resp = await client.get(f"/journal/{gone}", headers=max_.headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND


_VAULT_REF = "synthetic-vault-ref"
# A second, already-settled obligation on the same entry. Its marginalia id only
# has to differ from the seeded one (the obligation is unique per account and note).
_SETTLED_MARGINALIA_OFFSET = 1000


async def _seed_deletable_entry(factory: async_sessionmaker[AsyncSession], person: _Person) -> int:
    """Give ``person`` a row in every table, an entry offered to a vault, and two obligations.

    One obligation is still ``mirror_intent`` (an essay offered, not withdrawn);
    the other is already ``confirmed``. Returns the entry id.
    """
    async with factory() as session:
        shared = await seed_shared_tables(session)
        await seed_one_row_everywhere(
            session, SeedAccount(user_id=person.user_id, email=person.email), shared
        )
        entry_id = (
            await session.execute(
                select(col(JournalEntry.id)).where(col(JournalEntry.user_id) == person.user_id)
            )
        ).scalar_one()
        await session.execute(
            update(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .values(vault_ref=_VAULT_REF)
        )
        seeded = (
            await session.execute(
                select(VoiceDraftRetraction).where(
                    col(VoiceDraftRetraction.journal_entry_id) == entry_id
                )
            )
        ).scalar_one()
        seeded.state = VoiceDraftRetractionState.MIRROR_INTENT.value
        session.add(
            VoiceDraftRetraction(
                user_id=person.user_id,
                journal_entry_id=entry_id,
                marginalia_id=seeded.marginalia_id + _SETTLED_MARGINALIA_OFFSET,
                state=VoiceDraftRetractionState.CONFIRMED.value,
            )
        )
        await session.commit()
        assert entry_id is not None
        return entry_id


async def _delete_as_the_journal_route_does(
    factory: async_sessionmaker[AsyncSession], entry_id: int
) -> None:
    """What a successful DELETE /journal/{id} leaves behind, once Creek confirmed absence."""
    fragments = SQLModel.metadata.tables["corpusfragment"]
    async with factory() as session:
        await session.execute(delete(fragments).where(fragments.c["source_entry_id"] == entry_id))
        await session.execute(
            update(VoiceDraftRetraction)
            .where(col(VoiceDraftRetraction.journal_entry_id) == entry_id)
            .values(state=VoiceDraftRetractionState.CONFIRMED.value)
        )
        await session.execute(
            update(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .values(vault_ref=None, deleted_at=datetime.now(UTC))
        )
        await session.commit()


async def _retraction_states(factory: async_sessionmaker[AsyncSession], entry_id: int) -> list[str]:
    async with factory() as session:
        rows = await session.execute(
            select(col(VoiceDraftRetraction.state))
            .where(col(VoiceDraftRetraction.journal_entry_id) == entry_id)
            .order_by(col(VoiceDraftRetraction.marginalia_id))
        )
        return list(rows.scalars())


async def _vault_ref(factory: async_sessionmaker[AsyncSession], entry_id: int) -> str | None:
    async with factory() as session:
        entry = await session.get(JournalEntry, entry_id)
        assert entry is not None
        return entry.vault_ref


@pytest.mark.asyncio
async def test_reapply_reowes_resurrected_withdrawals_and_clears_the_vault_handle(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """A resurrected essay offer becomes an owed withdrawal; a settled one is untouched.

    The restored row also carries the remote handle the original delete had
    already cleared, and reapply clears it again.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    kai = await _signup(client, "kai")
    entry_id = await _seed_deletable_entry(factory, kai)
    snapshot = await _snapshot(factory, tmp_path)
    await _delete_as_the_journal_route_does(factory, entry_id)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    assert await _vault_ref(factory, entry_id) == _VAULT_REF  # resurrection is real
    mirrored, settled = VoiceDraftRetractionState.MIRROR_INTENT, VoiceDraftRetractionState.CONFIRMED
    assert await _retraction_states(factory, entry_id) == [mirrored.value, settled.value]

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.entries_reapplied == 1
    assert await _vault_ref(factory, entry_id) is None
    assert await _retraction_states(factory, entry_id) == [
        VoiceDraftRetractionState.PENDING.value,
        settled.value,
    ]


async def _fragments(factory: async_sessionmaker[AsyncSession], entry_id: int) -> int:
    fragments = SQLModel.metadata.tables["corpusfragment"]
    async with factory() as session:
        result = await session.execute(
            select(func.count())
            .select_from(fragments)
            .where(fragments.c["source_entry_id"] == entry_id)
        )
        return int(result.scalar_one())


@pytest.mark.asyncio
async def test_reapply_withdraws_the_resurrected_corpus_copy(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """The corpus fragment a restore brings back is withdrawn again.

    A deleted page's corpus copy would otherwise go on being read back as
    context for newer writing, which is the one thing deletion promises it won't.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    lia = await _signup(client, "lia")
    entry_id = await _seed_deletable_entry(factory, lia)
    assert await _fragments(factory, entry_id) == 1
    snapshot = await _snapshot(factory, tmp_path)
    await _delete_as_the_journal_route_does(factory, entry_id)
    assert await _fragments(factory, entry_id) == 0
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    assert await _fragments(factory, entry_id) == 1  # resurrection is real

    await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert await _fragments(factory, entry_id) == 0


@pytest.mark.asyncio
async def test_a_deleted_page_whose_owner_reuses_an_erased_id_is_still_suppressed(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """An erased account's id, handed to a new account, does not hide that account's deletions.

    A restore rewinds the id sequence (and SQLite reuses the highest freed id
    anyway), so a later signup can hold the id of an account erased earlier.
    Its soft-deleted page must still be exported and reapplied: a live
    database never holds an erased account's pages, so the account tombstone
    covers none of them (found by the C21 lifecycle machine, #3162).
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    gone = await _signup(client, "gone")
    await _delete_account(client, gone)
    heir = await _signup(client, "heir")
    assert heir.user_id == gone.user_id, "precondition: the erased id was handed out again"
    entry_id = await _write(client, heir, "the heir's page, later deleted")
    snapshot = await _snapshot(factory, tmp_path)
    resp = await client.delete(f"/journal/{entry_id}", headers=heir.headers)
    assert resp.status_code == HTTPStatus.NO_CONTENT
    tombstones = await _export(factory)
    assert [t.entry_id for t in tombstones.entries] == [entry_id]
    await _restore(factory, snapshot)

    await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    resp = await client.get(f"/journal/{entry_id}", headers=heir.headers)
    assert resp.status_code == HTTPStatus.NOT_FOUND
    assert await _login_status(client, heir) == HTTPStatus.OK


# ── Requests a restore would forget that are not deletions yet (#3214) ───────


async def _seed_offered_page(factory: async_sessionmaker[AsyncSession], person: _Person) -> int:
    """A Personal page offered to a vault, with a corpus copy and a mirrored essay; no obligation.

    The generic seed gives every table a row, the obligation table included;
    that row is cleared so the only obligation the drill sees is its own.
    """
    entry_id = await _seed_deletable_entry(factory, person)
    async with factory() as session:
        await session.execute(
            delete(JournalWithdrawalObligation).where(
                col(JournalWithdrawalObligation.user_id) == person.user_id
            )
        )
        await session.execute(
            update(JournalEntry)
            .where(col(JournalEntry.id) == entry_id)
            .values(classification=JournalClassification.PERSONAL.value)
        )
        await session.commit()
    return entry_id


async def _withdraw_locally_as_the_route_does(
    factory: async_sessionmaker[AsyncSession], entry_id: int, **entry_values: object
) -> None:
    """The local half every withdrawal commits: corpus copy gone, essay offers owed."""
    fragments = SQLModel.metadata.tables["corpusfragment"]
    async with factory() as session:
        await session.execute(delete(fragments).where(fragments.c["source_entry_id"] == entry_id))
        await session.execute(
            update(VoiceDraftRetraction)
            .where(
                col(VoiceDraftRetraction.journal_entry_id) == entry_id,
                col(VoiceDraftRetraction.state) == VoiceDraftRetractionState.MIRROR_INTENT.value,
            )
            .values(state=VoiceDraftRetractionState.PENDING.value)
        )
        if entry_values:
            await session.execute(
                update(JournalEntry).where(col(JournalEntry.id) == entry_id).values(**entry_values)
            )
        await session.commit()


_OWED_ESSAYS = [
    VoiceDraftRetractionState.PENDING.value,
    VoiceDraftRetractionState.CONFIRMED.value,
]


@pytest.mark.asyncio
async def test_reapply_restamps_an_intimate_page_and_withdraws_it_locally(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """A page made Intimate after the backup comes back Personal; reapply makes it Intimate again.

    Its corpus copy goes and its essay offer is owed, as the Intimate PATCH did
    it. The vault handle stays held, so the sweep still owes the remote copy.
    A second reapply of the same file finds nothing left to do.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    ivy = await _signup(client, "ivy")
    entry_id = await _seed_offered_page(factory, ivy)
    snapshot = await _snapshot(factory, tmp_path)
    await _withdraw_locally_as_the_route_does(
        factory, entry_id, classification=JournalClassification.INTIMATE.value
    )
    tombstones = await _export(factory)
    assert tombstones.intimate == (
        IntimateTombstone(
            entry_id=entry_id, user_id=ivy.user_id, timestamp=await _created(factory, entry_id)
        ),
    )
    await _restore(factory, snapshot)

    assert await _classification(factory, entry_id) == JournalClassification.PERSONAL.value
    assert await _fragments(factory, entry_id) == 1  # resurrection is real

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.intimate_reapplied == 1
    assert await _classification(factory, entry_id) == JournalClassification.INTIMATE.value
    assert await _fragments(factory, entry_id) == 0
    assert await _retraction_states(factory, entry_id) == _OWED_ESSAYS
    assert await _vault_ref(factory, entry_id) == _VAULT_REF

    again = await reapply_tombstones(factory, tombstones, restore_id="drill-2")
    assert (again.intimate_reapplied, again.intimate_absent) == (0, 1)


# What another page keeps of the withdrawn one: the words its margin quotes, and
# a letter that was read beside it and may retell it in any words (#4179).
_QUOTED = "the willow bent"
_RETOLD = "Last spring the willow bent, and so did we."


async def _seed_kept_words(
    factory: async_sessionmaker[AsyncSession], person: _Person, *, source: int, holder: int
) -> int:
    """Let page ``holder``'s margin quote page ``source`` and answer it with a letter; the note."""
    async with factory() as session:
        note = Marginalia(
            journal_entry_id=holder,
            user_id=person.user_id,
            kind=MarginaliaKind.CONNECTION,
            anchor_start=0,
            anchor_end=4,
            anchor_text="kept",
            note="You bent here before.",
            past_note=json.dumps({"quote": _QUOTED}),
            past_note_entry_id=source,
            essay=_RETOLD,
            essay_generated_at=datetime.now(UTC),
        )
        session.add(note)
        await session.flush()
        assert note.id is not None
        session.add(
            LetterSource(user_id=person.user_id, marginalia_id=note.id, journal_entry_id=source)
        )
        await session.commit()
        return note.id


async def _kept_words(
    factory: async_sessionmaker[AsyncSession], note_id: int
) -> tuple[str | None, int | None, str | None, int]:
    """The note's quote, the page it names, its letter, and how many pages that letter names."""
    async with factory() as session:
        note = await session.get(Marginalia, note_id)
        assert note is not None
        shown = await session.execute(
            select(func.count())
            .select_from(LetterSource)
            .where(col(LetterSource.marginalia_id) == note_id)
        )
        return note.past_note, note.past_note_entry_id, note.essay, int(shown.scalar_one())


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["deleted", "intimate"])
async def test_reapply_forgets_what_other_pages_kept_of_a_withdrawn_page(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    how: str,
) -> None:
    """Reapply forgets again the quotes and letters a withdrawn page left on other pages.

    Deleting a page or making it Intimate takes its words out of every other
    page's margin and removes each letter it was shown to. The backup still
    holds both, so reapplying either request has to forget them again. What
    another page kept of a page nobody withdrew stays as it was.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    wren = await _signup(client, "wren")
    withdrawn = await _write(client, wren, f"By the river {_QUOTED} without breaking.")
    untouched = await _write(client, wren, "Another page about the same willow.")
    holder = await _write(client, wren, "kept: the page whose margin remembers.")
    note_id = await _seed_kept_words(factory, wren, source=withdrawn, holder=holder)
    other_note = await _seed_kept_words(factory, wren, source=untouched, holder=holder)
    before = await _kept_words(factory, note_id)
    other_before = await _kept_words(factory, other_note)
    snapshot = await _snapshot(factory, tmp_path)
    if how == "deleted":
        resp = await client.delete(f"/journal/{withdrawn}", headers=wren.headers)
        assert resp.status_code == HTTPStatus.NO_CONTENT
    else:
        await _make_intimate(client, wren, withdrawn)
    assert await _kept_words(factory, note_id) == (None, None, None, 0)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    assert await _kept_words(factory, note_id) == before  # resurrection is real

    await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert await _kept_words(factory, note_id) == (None, None, None, 0)
    assert await _kept_words(factory, other_note) == other_before


@pytest.mark.asyncio
async def test_the_marker_row_keeps_the_obligation_and_intimate_counts(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """The durable receipt records every count the reapply reports, not only accounts and entries.

    After the backup a page is made Intimate, and the vault cannot confirm the
    withdrawal, so an obligation is owed too. The restore loses both. After the
    reapply, the ``restoremarker`` row read back from the database says one of
    each was re-applied (#3237).
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    ivy = await _signup(client, "ivy")
    entry_id = await _seed_offered_page(factory, ivy)
    snapshot = await _snapshot(factory, tmp_path)
    await _withdraw_locally_as_the_route_does(
        factory, entry_id, classification=JournalClassification.INTIMATE.value
    )
    await _owe(factory, ivy, entry_id, JournalWithdrawalState.PENDING_DELETE)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert (receipt.intimate_reapplied, receipt.obligations_reapplied) == (1, 1)
    marker = await _marker(factory, _RESTORE_ID)
    assert marker is not None
    assert marker.state == RestoreState.COMPLETE.value
    assert (marker.intimate_reapplied, marker.obligations_reapplied) == (1, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("state", "erased_here"),
    [(JournalWithdrawalState.PENDING_DELETE, False), (JournalWithdrawalState.UNCONFIRMED, True)],
)
async def test_reapply_rerecords_an_owed_withdrawal(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    state: JournalWithdrawalState,
    *,
    erased_here: bool,
) -> None:
    """A withdrawal owed after the backup is owed again, bound to the same vault.

    ``pending_delete``: the deletion is still in progress, and says so.
    ``unconfirmed``: the page was erased here, and the record of the copy that
    may remain survives the restore with it. Either way the corpus copy goes
    and the essay offer is owed. A second reapply finds nothing left to do.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    noa = await _signup(client, "noa")
    entry_id = await _seed_offered_page(factory, noa)
    snapshot = await _snapshot(factory, tmp_path)
    erased = {"deleted_at": datetime.now(UTC)} if erased_here else {}
    await _withdraw_locally_as_the_route_does(factory, entry_id, **erased)
    await _owe(factory, noa, entry_id, state)
    tombstones = await _export(factory)
    assert tombstones.obligations == (
        ObligationTombstone(
            entry_id=entry_id,
            user_id=noa.user_id,
            timestamp=await _created(factory, entry_id),
            state=state,
            destination=_DESTINATION,
        ),
    )
    await _restore(factory, snapshot)

    assert await _obligation(factory, entry_id) is None  # the record is lost
    assert await _fragments(factory, entry_id) == 1

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.obligations_reapplied == 1
    assert await _obligation(factory, entry_id) == (state.value, _DESTINATION)
    assert await _fragments(factory, entry_id) == 0
    assert await _retraction_states(factory, entry_id) == _OWED_ESSAYS
    again = await reapply_tombstones(factory, tombstones, restore_id="drill-2")
    assert (again.obligations_reapplied, again.obligations_absent) == (0, 1)


@pytest.mark.asyncio
async def test_reapply_owes_a_reviews_copy_without_withdrawing_the_review(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """A review that owes only its vault copy is staying (#3060).

    Its corpus copy and its essays are not what is owed, so the reapply records
    the debt again and leaves both where they are.
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    rue = await _signup(client, "rue")
    entry_id = await _seed_offered_page(factory, rue)
    snapshot = await _snapshot(factory, tmp_path)
    essays = await _retraction_states(factory, entry_id)
    await _owe(factory, rue, entry_id, JournalWithdrawalState.PENDING_WITHHOLD)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.obligations_reapplied == 1
    assert await _obligation(factory, entry_id) == (
        JournalWithdrawalState.PENDING_WITHHOLD.value,
        _DESTINATION,
    )
    assert await _fragments(factory, entry_id) == 1
    assert await _retraction_states(factory, entry_id) == essays


@pytest.mark.asyncio
async def test_reapplying_an_intimate_tier_owes_the_reviews_that_quote_the_page(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """The restored review says it is mirrored and current, from before the page went Intimate.

    What the live database had settled is lost with it, so the review is owed
    again rather than trusted (#3060).
    """
    client, factory = concurrent_async_client, concurrent_session_factory
    sol = await _signup(client, "sol")
    page_id = await _write(client, sol, "A line about the weir.")
    review_id = await _write(client, sol, "The week, and: A line about the weir.")
    async with factory() as session:
        review = await session.get_one(JournalEntry, review_id)
        review.vault_ref, review.vault_destination = "frag", _DESTINATION
        session.add(review)
        session.add(
            PromotedQuote(
                user_id=sol.user_id,
                source_entry_id=page_id,
                anchor_start=0,
                anchor_end=len("A line about the weir."),
                anchor_text="A line about the weir.",
                included_in_entry_id=review_id,
            )
        )
        await session.commit()
    snapshot = await _snapshot(factory, tmp_path)
    async with factory() as session:
        page = await session.get_one(JournalEntry, page_id)
        page.classification = JournalClassification.INTIMATE
        session.add(page)
        await session.commit()
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.intimate_reapplied == 1
    assert await _obligation(factory, review_id) == (
        JournalWithdrawalState.PENDING_WITHHOLD.value,
        _DESTINATION,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("owner_offset", "stamp_offset"),
    [(1, timedelta(0)), (0, timedelta(microseconds=1)), (0, timedelta(microseconds=-1))],
)
async def test_intimate_and_obligation_tombstones_never_touch_another_page(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    owner_offset: int,
    stamp_offset: timedelta,
) -> None:
    """The entry tombstone's identity check holds for both new kinds: same owner, same stamp."""
    client, factory = concurrent_async_client, concurrent_session_factory
    ora = await _signup(client, "ora")
    entry_id = await _write(client, ora, "ora's page, written after the restore")
    owner = ora.user_id + owner_offset
    stamp = await _created(factory, entry_id) + stamp_offset
    tombstones = TombstoneSet(
        accounts=(),
        entries=(),
        intimate=(IntimateTombstone(entry_id=entry_id, user_id=owner, timestamp=stamp),),
        obligations=(
            ObligationTombstone(
                entry_id=entry_id,
                user_id=owner,
                timestamp=stamp,
                state=JournalWithdrawalState.PENDING_DELETE,
                destination=_DESTINATION,
            ),
        ),
    )

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.identity_mismatches == len(tombstones.intimate) + len(tombstones.obligations)
    assert (receipt.intimate_reapplied, receipt.obligations_reapplied) == (0, 0)
    assert await _classification(factory, entry_id) == JournalClassification.PERSONAL.value
    assert await _obligation(factory, entry_id) is None


@pytest.mark.asyncio
async def test_an_interrupted_obligation_reapply_leaves_nothing_half_done(
    concurrent_async_client: AsyncClient,
    concurrent_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The local withdrawal and the obligation share one commit; a rerun converges."""
    client, factory = concurrent_async_client, concurrent_session_factory
    pia = await _signup(client, "pia")
    entry_id = await _seed_offered_page(factory, pia)
    snapshot = await _snapshot(factory, tmp_path)
    await _withdraw_locally_as_the_route_does(factory, entry_id)
    await _owe(factory, pia, entry_id, JournalWithdrawalState.PENDING_DELETE)
    tombstones = await _export(factory)
    await _restore(factory, snapshot)

    async def _dies(*_args: object, **_kwargs: object) -> None:
        msg = "synthetic crash mid-reapply"
        raise RuntimeError(msg)

    with monkeypatch.context() as patched:
        patched.setattr(restore_suppression, "record_obligation", _dies)
        with pytest.raises(RuntimeError, match="synthetic crash"):
            await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)
    marker = await _marker(factory, _RESTORE_ID)
    assert marker is not None
    assert marker.state == RestoreState.IN_PROGRESS.value
    assert await _fragments(factory, entry_id) == 1, "the local half rolled back with it"
    assert await _obligation(factory, entry_id) is None

    receipt = await reapply_tombstones(factory, tombstones, restore_id=_RESTORE_ID)

    assert receipt.obligations_reapplied == 1
    assert await _obligation(factory, entry_id) == (
        JournalWithdrawalState.PENDING_DELETE.value,
        _DESTINATION,
    )
    assert await _fragments(factory, entry_id) == 0
