"""One account's vault address, credential and activation are never another's (#3058, claim C20).

``tests/test_creek_vault_tenancy.py`` and ``tests/test_per_user_vault_config.py``
prove which client each account is handed, and ``tests/security/test_idor.py``
that the pages a vault answers are the caller's own. These tests hold the rest:
what actually goes over the wire when two accounts press the same button, and
that nothing one account can press changes the other's connection, activation or
teardown.

Alice always has the richer vault and Bob is always the one asking, naming her
wherever a request has room for a name.
"""

from __future__ import annotations

from collections.abc import Iterator
from http import HTTPStatus
from typing import Final

import httpx
import pytest
import sqlalchemy as sa
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select, update

from main import app
from models.vault_activation import VaultActivation, VaultActivationState, VaultTeardownReceipt
from services import journal_encryption
from services.creek_provisioning_client import CreekProvisioningJob, get_creek_provisioning_client
from services.creek_vault_client import HttpCreekVaultClient
from services.user_vault_config import store_vault_config
from tests.helpers import oauth as accounts

pytestmark = pytest.mark.asyncio

_ALICE_KEY: Final = "alice-vault-credential-91ad"  # pragma: allowlist secret
_BOB_KEY: Final = "bob-vault-credential-c07e"  # pragma: allowlist secret

_CONNECTION: Final = "/vault/connection"
_ACTIVATION: Final = "/vault/activation"


class _Creek:
    """A provisioning control plane that answers any job and remembers what it was asked."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []

    def _answer(
        self, verb: str, subject: str, activation_id: str, state: str
    ) -> CreekProvisioningJob:
        self.calls.append((verb, subject))
        return CreekProvisioningJob(
            job_id=f"job-for-{subject}" if verb == "activate" else subject,
            activation_id=activation_id,
            state=state,
            attempts=0,
            retryable=False,
            failure_reason=None,
            attested_confidential=None,
        )

    async def activate(self, activation_id: str, consumer_identity: str) -> CreekProvisioningJob:
        """Accept one activation and name its job after the consumer that asked."""
        return self._answer("activate", consumer_identity, activation_id, "pending")

    async def status(self, job_id: str) -> CreekProvisioningJob:
        """Read one job."""
        return self._answer("status", job_id, "unread", "pending")

    async def retry(self, job_id: str) -> CreekProvisioningJob:
        """Retry one job."""
        return self._answer("retry", job_id, "unread", "pending")

    async def delete(self, job_id: str) -> CreekProvisioningJob:
        """Accept one teardown."""
        return self._answer("delete", job_id, "unread", "deleting")


@pytest.fixture(autouse=True)
def _keyed(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Encrypt stored credentials, as production must, and connect no deployment vault."""
    monkeypatch.setenv(journal_encryption.KEYS_ENV_VAR, Fernet.generate_key().decode())
    monkeypatch.delenv("CREEK_VAULT_URL", raising=False)
    monkeypatch.delenv("CREEK_VAULT_OWNER_USER_ID", raising=False)
    journal_encryption.reset_cache()
    yield
    journal_encryption.reset_cache()


@pytest.fixture
def creek(monkeypatch: pytest.MonkeyPatch) -> _Creek:
    """Open managed activation to every account and answer it from :class:`_Creek`."""
    monkeypatch.setattr(
        "routers.vault_activation.managed_vault_activation_is_available", lambda _user_id: True
    )
    control_plane = _Creek()
    monkeypatch.setitem(
        app.dependency_overrides, get_creek_provisioning_client, lambda: control_plane
    )
    return control_plane


@pytest.fixture
def dialled(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str | None]]:
    """The host and credential of every request the real vault client sends."""
    sent: list[tuple[str, str | None]] = []

    def _vault(request: httpx.Request) -> httpx.Response:
        sent.append((request.url.host, request.headers.get("authorization")))
        return httpx.Response(HTTPStatus.SERVICE_UNAVAILABLE)

    def _build(url: str, api_key: str, *, managed: bool) -> HttpCreekVaultClient:
        return HttpCreekVaultClient(
            url,
            api_key,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(_vault)),
            managed=managed,
        )

    async def _dialable(_session: AsyncSession, _vault_url: str) -> bool:
        return False

    monkeypatch.setattr("services.creek_vault_stored_client.build_connected_vault_client", _build)
    monkeypatch.setattr("services.creek_vault_stored_client.stored_host_is_undialable", _dialable)
    return sent


async def _row(session: AsyncSession, table: str, user_id: int) -> dict[str, object]:
    """One account's row of ``table``, exactly as the database holds it."""
    found = await session.execute(
        sa.select(sa.text("*")).select_from(sa.table(table)).where(sa.column("user_id") == user_id),
    )
    return dict(found.mappings().one())


async def _managed(session: AsyncSession, user_id: int, name: str, state: str) -> str:
    """Give ``user_id`` a managed vault in ``state`` under a job of its own; return the job."""
    await accounts.connect_managed_vault(session, user_id, name)
    job_id = f"job-{name}"
    await session.execute(
        update(VaultActivation)
        .where(col(VaultActivation.user_id) == user_id)
        .values(creek_job_id=job_id, state=state, failure_reason=None)
    )
    await session.commit()
    return job_id


async def test_each_check_opens_the_callers_vault_with_the_callers_credential(
    async_client: AsyncClient, db_session: AsyncSession, dialled: list[tuple[str, str | None]]
) -> None:
    """The address and the credential on the wire are both the caller's, whoever they name."""
    alice, alice_id = await accounts.signup(async_client, "alice_wire")
    bob, bob_id = await accounts.signup(async_client, "bob_wire")
    alice_url, bob_url = accounts.vault_url_for("alice"), accounts.vault_url_for("bob")
    await store_vault_config(db_session, alice_id, vault_url=alice_url, api_key=_ALICE_KEY)
    await store_vault_config(db_session, bob_id, vault_url=bob_url, api_key=_BOB_KEY)
    await db_session.commit()

    named = await async_client.post(
        f"{_CONNECTION}/check",
        params={"user_id": alice_id, "vault_url": alice_url},
        json={"user_id": alice_id, "vault_url": alice_url},
        headers=bob,
    )
    by_bob = set(dialled)
    dialled.clear()
    await async_client.post(f"{_CONNECTION}/check", headers=alice)

    assert named.status_code == HTTPStatus.OK
    assert by_bob == {(httpx.URL(bob_url).host, f"Bearer {_BOB_KEY}")}
    assert set(dialled) == {(httpx.URL(alice_url).host, f"Bearer {_ALICE_KEY}")}


async def test_no_request_replaces_or_removes_another_accounts_connection(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Connecting and disconnecting reach only the caller's own row, ciphertext and all."""

    async def _public(_host: str) -> tuple[str, ...]:
        return ("8.8.8.8",)

    monkeypatch.setattr("services.creek_vault_url_resolution.resolve_host_addresses", _public)
    _alice, alice_id = await accounts.signup(async_client, "alice_row")
    bob, bob_id = await accounts.signup(async_client, "bob_row")
    await store_vault_config(
        db_session, alice_id, vault_url=accounts.vault_url_for("alice"), api_key=_ALICE_KEY
    )
    await db_session.commit()
    before = await _row(db_session, "uservaultconfig", alice_id)
    assert _ALICE_KEY not in str(before)

    connected = await async_client.put(
        _CONNECTION,
        params={"user_id": alice_id},
        json={"vault_url": accounts.vault_url_for("bob"), "api_key": _BOB_KEY},
        headers=bob,
    )
    bobs = await _row(db_session, "uservaultconfig", bob_id)
    removed = await async_client.delete(_CONNECTION, params={"user_id": alice_id}, headers=bob)
    again = await async_client.delete(_CONNECTION, params={"user_id": alice_id}, headers=bob)

    assert connected.status_code == HTTPStatus.OK
    assert bobs["vault_url"] == accounts.vault_url_for("bob")
    assert (removed.status_code, again.status_code) == (HTTPStatus.NO_CONTENT,) * 2
    assert await _row(db_session, "uservaultconfig", alice_id) == before


@pytest.mark.parametrize("state", [VaultActivationState.READY, VaultActivationState.FAILED])
async def test_an_activation_is_invisible_and_untouchable_from_another_account(
    async_client: AsyncClient, db_session: AsyncSession, creek: _Creek, state: VaultActivationState
) -> None:
    """Bob sees no activation, can retry or recover none, and starts only one of his own."""
    _alice, alice_id = await accounts.signup(async_client, "alice_activation")
    bob, bob_id = await accounts.signup(async_client, "bob_activation")
    await _managed(db_session, alice_id, "alice", state.value)
    before = await _row(db_session, "vaultactivation", alice_id)

    seen = await async_client.get(_ACTIVATION, params={"user_id": alice_id}, headers=bob)
    retried = await async_client.post(f"{_ACTIVATION}/retry", headers=bob)
    recovered = await async_client.post(f"{_ACTIVATION}/recover", headers=bob)
    assert creek.calls == []
    started = await async_client.post(_ACTIVATION, params={"user_id": alice_id}, headers=bob)

    assert seen.json()["active"] is False
    assert (retried.status_code, recovered.status_code) == (HTTPStatus.CONFLICT,) * 2
    assert started.status_code == HTTPStatus.ACCEPTED
    bobs = await _row(db_session, "vaultactivation", bob_id)
    assert creek.calls == [("activate", bobs["consumer_identity"])]
    assert bobs["activation_id"] != before["activation_id"]
    assert bobs["consumer_identity"] != before["consumer_identity"]
    assert await _row(db_session, "vaultactivation", alice_id) == before


async def test_deleting_an_account_tears_down_only_its_own_vault(
    async_client: AsyncClient, db_session: AsyncSession, creek: _Creek
) -> None:
    """The teardown Creek is asked for, and the receipt kept, are for the deleted account's job."""
    _alice, alice_id = await accounts.signup(async_client, "alice_teardown")
    bob, bob_id = await accounts.signup(async_client, "bob_teardown")
    alice_job = await _managed(db_session, alice_id, "alice", VaultActivationState.READY.value)
    bob_job = await _managed(db_session, bob_id, "bob", VaultActivationState.READY.value)
    connection = await _row(db_session, "uservaultconfig", alice_id)
    activation = await _row(db_session, "vaultactivation", alice_id)

    deleted = await async_client.request(
        "DELETE", "/users/me", headers=bob, json={"confirm_email": "bob_teardown@example.com"}
    )

    assert deleted.status_code == HTTPStatus.OK, deleted.text
    assert ("delete", bob_job) in creek.calls
    assert alice_job not in {subject for _verb, subject in creek.calls}
    receipts = await db_session.execute(select(VaultTeardownReceipt.creek_job_id))
    assert list(receipts.scalars()) == [bob_job]
    assert await _row(db_session, "uservaultconfig", alice_id) == connection
    assert await _row(db_session, "vaultactivation", alice_id) == activation
