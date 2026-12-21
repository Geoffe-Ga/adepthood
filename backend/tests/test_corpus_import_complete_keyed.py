"""An upload run's pass with the owner's own key, admitted inside the press (#3815).

``POST /corpus/import/complete`` used to be keyless by construction: the pass it
starts runs in the background, and a relayed key never rides there (#3437). So
every bulk upload was classified without a model. Now, when the owner agreed
to their key for one upload, the press carries ``X-LLM-API-Key`` and spends it
*inside the request*: the classification job is admitted with the key and only
its job id is recorded. The tick carries the pass from there, keyless (#3994).

Pinned here, through the real HTTP adapter against a scripted managed vault so
the headers asserted are the ones a socket would have carried:

* the press admits classification with the key before it answers, and nothing
  after the request -- the tick's job reads, the linkers -- ever carries it;
* the key is in no row (the bulk run's, the pipeline's, a retained copy) and in
  no log line, even with at-rest encryption configured, which would otherwise
  retain it (R1-1);
* a press without the key, a press that joins a run already recorded, and a run
  resumed off any request are all keyless;
* an over-long key header is a 422, as on the reading routes;
* a dashboard row's Retry of classification spends the key the same way, and a
  linker's Retry never does: Creek takes a key on classification only until it
  advertises keyed links (Geoffe-Ga/Creek-Vault#2154).

Synthetic throughout: invented keys, no one's writing.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import Final

import pytest
import pytest_asyncio
from cryptography.fernet import Fernet
from httpx import AsyncClient, MockTransport
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from main import app
from models.user import User
from models.vault_bulk_import_run import BulkImportRunState, VaultBulkImportRun
from models.vault_classification_key import VaultClassificationKey
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import corpus_sort_run, journal_encryption, vault_bulk_import_run
from services.botmason import LLM_API_KEY_MAX_LENGTH
from services.creek_vault_client import HttpCreekVaultClient
from tests.provider_transport import ANTHROPIC_KEY
from tests.support.tick_vault import settle_served_vault, tick_while_bulk_runs_wait
from tests.test_onboarding_key_relay import _ManagedJobVault

_PASSWORD: Final = "secret12345"  # pragma: allowlist secret
_BYOK_HEADER: Final = "X-LLM-API-Key"
_COMPLETE: Final = "/corpus/import/complete"
_CLASSIFICATIONS: Final = "/v1/classifications"
_JOBS: Final = "/v1/jobs/"
_BATCH: Final = "c3" * 16
_LANDED: Final = 4
_STALE: Final = timedelta(hours=1)
#: Longer than the reading routes' header limit, and shaped like a key.
_OVERLONG_KEY: Final = "sk-ant-api03-" + "x" * LLM_API_KEY_MAX_LENGTH


@pytest.fixture(autouse=True)
def _encrypted(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Configure at-rest encryption, so a key that *could* be retained would be."""
    monkeypatch.setenv(journal_encryption.KEYS_ENV_VAR, Fernet.generate_key().decode())
    journal_encryption.reset_cache()
    yield
    journal_encryption.reset_cache()


@pytest_asyncio.fixture
async def vault(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[_ManagedJobVault]:
    """A managed vault that spends Anthropic keys and answers classification with a job."""
    tick_while_bulk_runs_wait(monkeypatch)
    script = _ManagedJobVault()
    async with AsyncClient(transport=MockTransport(script)) as http:
        client = HttpCreekVaultClient(
            "https://vault.example.test", "vault-key", http_client=http, pin_destination=False
        )
        app.dependency_overrides[get_creek_vault_client] = lambda: client
        try:
            yield script
        finally:
            script.release_jobs.set()
            await vault_bulk_import_run.wait_for_bulk_import_tasks()
            await settle_served_vault()
            await vault_bulk_import_run.close_bulk_import_tasks()
            await corpus_sort_run.close_corpus_sort_tasks()
            app.dependency_overrides.pop(get_creek_vault_client, None)


async def _signup(
    client: AsyncClient, session: AsyncSession, name: str
) -> tuple[dict[str, str], int]:
    """Create an account; its auth headers and id."""
    response = await client.post(
        "/auth/signup", json={"email": f"{name}@example.com", "password": _PASSWORD}
    )
    assert response.status_code == HTTPStatus.OK, response.text
    found = await session.execute(select(User.id).where(User.email == f"{name}@example.com"))
    user_id = found.scalar_one()
    assert isinstance(user_id, int)
    return {"Authorization": f"Bearer {response.json()['token']}"}, user_id


async def _press(
    client: AsyncClient, headers: dict[str, str], key: str | None = None
) -> dict[str, object]:
    """Press complete for the batch, with the owner's key when given; the response body."""
    sent = headers if key is None else {**headers, _BYOK_HEADER: key}
    response = await client.post(
        _COMPLETE, json={"batch_id": _BATCH, "landed": _LANDED}, headers=sent
    )
    assert response.status_code == HTTPStatus.ACCEPTED, response.text
    assert key is None or key not in response.text
    return dict(response.json())


async def _finish(vault: _ManagedJobVault) -> None:
    """Let the vault answer its jobs, then let every driver end and the ticks carry every pass."""
    vault.release_jobs.set()
    await vault_bulk_import_run.wait_for_bulk_import_tasks()
    await settle_served_vault()


def _classification_keys(vault: _ManagedJobVault) -> list[str | None]:
    """The key each classification submit carried, in order."""
    return [key for path, key in vault.peer.sends if path == _CLASSIFICATIONS]


def _keyed_after_classification(vault: _ManagedJobVault) -> list[str]:
    """Every send other than a classification submit that carried a key."""
    return [path for path, key in vault.peer.sends if key is not None and path != _CLASSIFICATIONS]


async def _every_stored_value(session: AsyncSession, user_id: int) -> str:
    """Every column of every row this account's pass wrote, as one string."""
    bulk = await session.execute(
        select(VaultBulkImportRun)
        .where(col(VaultBulkImportRun.user_id) == user_id)
        .execution_options(populate_existing=True)
    )
    stages = await session.execute(
        select(VaultPipelineRun)
        .where(col(VaultPipelineRun.user_id) == user_id)
        .execution_options(populate_existing=True)
    )
    rows = [*bulk.scalars().all(), *stages.scalars().all()]
    assert rows, "the press recorded nothing"
    return repr([row.model_dump() for row in rows])


@pytest.mark.asyncio
async def test_a_keyed_press_admits_classification_with_the_key_before_it_answers(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """The key leaves on the classification submit inside the request, and only there."""
    headers, user_id = await _signup(async_client, db_session, "keyed_press")

    await _press(async_client, headers, ANTHROPIC_KEY)

    # Answered before any job was let finish: the submit was this request's.
    assert _classification_keys(vault) == [ANTHROPIC_KEY], vault.peer.sends
    assert list(vault.sources.values()) == ["request_key:anthropic"]
    stage = (
        await db_session.execute(
            select(VaultPipelineRun).where(col(VaultPipelineRun.user_id) == user_id)
        )
    ).scalar_one()
    assert stage.job_id in vault.sources
    assert stage.outcome == VaultPipelineOutcome.ATTEMPTED.value
    bulk = (
        await db_session.execute(
            select(VaultBulkImportRun).where(col(VaultBulkImportRun.user_id) == user_id)
        )
    ).scalar_one()
    assert bulk.dispatched_at is not None

    await _finish(vault)

    assert _classification_keys(vault) == [ANTHROPIC_KEY], vault.peer.sends
    assert _keyed_after_classification(vault) == [], vault.peer.sends
    assert any(path.startswith(_JOBS) for path, _key in vault.peer.sends)


@pytest.mark.asyncio
async def test_the_key_is_in_no_row_and_no_log_and_is_never_retained(
    async_client: AsyncClient,
    db_session: AsyncSession,
    vault: _ManagedJobVault,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Spent and gone: no run row, no pipeline row, no retained copy, no log line holds it."""
    caplog.set_level(logging.DEBUG)
    headers, user_id = await _signup(async_client, db_session, "keyless_storage")

    await _press(async_client, headers, ANTHROPIC_KEY)
    await _finish(vault)

    assert _classification_keys(vault) == [ANTHROPIC_KEY]
    stored = await _every_stored_value(db_session, user_id)
    assert ANTHROPIC_KEY not in stored
    assert ANTHROPIC_KEY[-12:] not in stored
    retained = await db_session.execute(
        select(VaultClassificationKey).where(col(VaultClassificationKey.user_id) == user_id)
    )
    assert retained.first() is None
    assert ANTHROPIC_KEY not in caplog.text
    assert ANTHROPIC_KEY[-12:] not in caplog.text
    finished = (
        await db_session.execute(
            select(VaultBulkImportRun)
            .where(col(VaultBulkImportRun.user_id) == user_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert finished.state == BulkImportRunState.COMPLETED.value


@pytest.mark.asyncio
async def test_a_press_without_the_key_relays_nothing(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """A press after "Not now", or with no saved key, is admitted keyless."""
    headers, _user_id = await _signup(async_client, db_session, "keyless_press")

    await _press(async_client, headers)
    await _finish(vault)

    assert _classification_keys(vault) == [None], vault.peer.sends
    assert vault.peer.keyed() == []


@pytest.mark.asyncio
async def test_a_press_that_joins_a_recorded_run_spends_no_key(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """Pressing again joins the batch's run; the key it carries goes nowhere."""
    headers, _user_id = await _signup(async_client, db_session, "joining_press")
    await _press(async_client, headers)
    await _finish(vault)

    await _press(async_client, headers, ANTHROPIC_KEY)
    await _finish(vault)

    assert _classification_keys(vault) == [None], vault.peer.sends
    assert vault.peer.keyed() == []


@pytest.mark.asyncio
async def test_a_resumed_run_never_has_a_key(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """A run recovery picks up off any request climbs keyless."""
    _headers, user_id = await _signup(async_client, db_session, "resumed_run")
    db_session.add(
        VaultBulkImportRun(
            user_id=user_id,
            batch_id=_BATCH,
            landed=_LANDED,
            state=BulkImportRunState.RUNNING.value,
            owner_id="f" * 32,
            heartbeat_at=datetime.now(UTC) - _STALE,
        )
    )
    await db_session.commit()
    client = app.dependency_overrides[get_creek_vault_client]()
    factory = async_sessionmaker(db_session.bind, class_=AsyncSession, expire_on_commit=False)

    async def _resolve(_session: AsyncSession, _user_id: int) -> HttpCreekVaultClient:
        """The account's vault, as recovery resolves it."""
        assert isinstance(client, HttpCreekVaultClient)
        return client

    await vault_bulk_import_run.resume_bulk_import_runs(factory, _resolve)
    await _finish(vault)

    assert _classification_keys(vault) == [None], vault.peer.sends
    assert vault.peer.keyed() == []


@pytest.mark.asyncio
async def test_an_overlong_key_header_is_refused(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """The reading routes' header limit: a 422, nothing recorded, nothing sent."""
    headers, user_id = await _signup(async_client, db_session, "overlong_press")

    response = await async_client.post(
        _COMPLETE,
        json={"batch_id": _BATCH, "landed": _LANDED},
        headers={**headers, _BYOK_HEADER: _OVERLONG_KEY},
    )

    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, response.text
    assert _OVERLONG_KEY not in response.text
    recorded = await db_session.execute(
        select(VaultBulkImportRun).where(col(VaultBulkImportRun.user_id) == user_id)
    )
    assert recorded.first() is None
    assert vault.peer.sends == []


@pytest.mark.asyncio
async def test_a_key_of_an_unknown_vendor_relays_nothing(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """A header that names no vendor this app knows is no key at all."""
    headers, _user_id = await _signup(async_client, db_session, "unknown_vendor")

    await _press(async_client, headers, "not-a-provider-key")
    await _finish(vault)

    assert _classification_keys(vault) == [None], vault.peer.sends


@pytest.mark.asyncio
async def test_a_classification_retry_spends_the_key_inside_the_press(
    async_client: AsyncClient, db_session: AsyncSession, vault: _ManagedJobVault
) -> None:
    """The dashboard row's Retry, after the owner agreed: keyed admission, nothing retained."""
    headers, user_id = await _signup(async_client, db_session, "keyed_retry")

    response = await async_client.post(
        "/vault/pipeline/stages/classify/run",
        headers={**headers, _BYOK_HEADER: ANTHROPIC_KEY},
    )

    assert response.status_code == HTTPStatus.ACCEPTED, response.text
    assert _classification_keys(vault) == [ANTHROPIC_KEY], vault.peer.sends
    await _finish(vault)
    assert _keyed_after_classification(vault) == []
    assert ANTHROPIC_KEY not in await _every_stored_value(db_session, user_id)
    retained = await db_session.execute(
        select(VaultClassificationKey).where(col(VaultClassificationKey.user_id) == user_id)
    )
    assert retained.first() is None
