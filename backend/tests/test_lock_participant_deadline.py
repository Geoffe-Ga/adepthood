"""A content-lock participant hears the vault's late busy answer as busy (#3860).

Creek's content-lock participants wait ``creek._fslock.DEFAULT_LOCK_TIMEOUT_SECONDS``
(10 s) for the lock and then refuse with ``503 temporarily_unavailable`` and
``Retry-After``. Adepthood used to call those routes on the standing departures,
whose ``read`` phase is :data:`_VAULT_TIMEOUT_SECONDS`, also 10 s. The two timers
raced, and the busy answer landed just after adepthood stopped listening. So
while a long upload or pass held the lock, every one of these calls read as a
timeout (``vault_timeout``) rather than a busy vault: the 2026-11-29 RCA saw
journal writes log ``vault_timeout`` from 17:43 to 17:53.

``MockTransport`` enforces no timeouts, so the vault here is modelled as one that
answers after ``answers_after`` seconds. If the call's ``read`` budget or its
whole-request ``asyncio`` deadline is shorter, the model raises the timeout that
clock would have raised. Both clocks are checked, because widening only one of
them is the bug #3493 documented.
"""

from __future__ import annotations

import asyncio
import types
from collections.abc import AsyncGenerator, Awaitable, Callable, Sequence
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http import HTTPStatus

import httpx
import pytest
import pytest_asyncio
from httpx import MockTransport

from domain.creek_vault import (
    CreekCapability,
    CreekVaultUnavailableError,
    VaultErrorCode,
    VaultIngestRequest,
    VaultLinkStage,
    VaultTierCeiling,
    VaultVoiceDraftRequest,
)
from domain.vault_classification_scope import CLASSIFICATION_SCOPE_SINCE_MINOR
from domain.vault_journal_revision import JOURNAL_REVISIONS_SINCE_MINOR
from services import creek_vault_client
from services.creek_vault_client import (
    _COLD_EMBEDDING_DEADLINE_SECONDS,
    _VAULT_HTTP_TIMEOUT,
    _VAULT_TIMEOUT_SECONDS,
    _VAULT_TOTAL_DEADLINE_SECONDS,
    CONTRACT_MINOR,
    HttpCreekVaultClient,
)
from services.creek_vault_lock_wait import call_budget
from services.creek_vault_telemetry import VaultCallTimedOutError
from tests.test_creek_vault_http_client import _handshake_payload

_VAULT_URL = "https://vault.example.test"
_VAULT_API_KEY = "creek-vault-lock-wait-key"  # pragma: allowlist secret
_CAPABILITIES_SEGMENT = "/v1/capabilities"
_CONTRACT_HEADER = "X-Creek-Contract-Version"
_CREATED_AT = datetime(2026, 11, 29, 17, 43, tzinfo=UTC)
_ENTRY_ID = 3860
_REVISION = 2
_VOICE_DRAFT_ID = "adepthood-voicedraft-0123456789abcdef0123456789abcdef"

#: Creek's content-lock wait, ``creek._fslock.DEFAULT_LOCK_TIMEOUT_SECONDS``.
_CREEK_LOCK_WAIT_SECONDS = 10.0
#: When the busy answer arrives: the lock wait, then the refusal on its way back.
_LOCK_WAIT_THEN_BUSY_SECONDS = 11.2
#: The wait Creek names on the busy refusal.
_CREEK_RETRY_AFTER = 30

_LOCK_PARTICIPANT_CAPABILITIES = (
    CreekCapability.JOURNAL.value,
    CreekCapability.JOURNAL_WITHDRAW.value,
    CreekCapability.VOICE_DRAFTS.value,
    # The shared handshake helper has no translation for this one, so it is
    # named here as Creek publishes it.
    "pipeline",
)


def _busy(_request: httpx.Request) -> httpx.Response:
    """Creek's lock-wait refusal: ``503 temporarily_unavailable`` with a ``Retry-After``."""
    return httpx.Response(
        HTTPStatus.SERVICE_UNAVAILABLE,
        json={
            "code": "temporarily_unavailable",
            "message": "temporarily_unavailable",
            "request_id": "req-lock",
        },
        headers={"Retry-After": str(_CREEK_RETRY_AFTER)},
    )


@dataclass
class _LockedVault:
    """A vault whose content lock is held: every lock participant answers busy, late.

    The probe answers at once, because Creek's handshake does not take the
    content lock. Every other request answers ``answers_after`` seconds later,
    or raises what the call's own clock would have raised first.
    """

    answers_after: float
    minors: Sequence[str]
    deadlines: list[float] = field(default_factory=list)
    requests: list[httpx.Request] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        """Answer the probe now; answer a lock participant busy, late."""
        if request.url.path.endswith(_CAPABILITIES_SEGMENT):
            document = _handshake_payload(
                capabilities=list(_LOCK_PARTICIPANT_CAPABILITIES),
                supported_contract_minors=list(self.minors),
            )
            # A vault listing 0.52 also says it honours revisions, as Creek does.
            document["journal_revisions"] = JOURNAL_REVISIONS_SINCE_MINOR in self.minors
            return httpx.Response(HTTPStatus.OK, json=document)
        self.requests.append(request)
        read = request.extensions["timeout"]["read"]
        if read is not None and read < self.answers_after:
            raise httpx.ReadTimeout("read phase expired", request=request)
        if self.deadlines and self.deadlines[-1] < self.answers_after:
            raise TimeoutError
        return _busy(request)


class _DeadlineRecordingAsyncio(types.ModuleType):
    """The ``asyncio`` module as the adapter sees it, recording each whole-request deadline."""

    def __init__(self, recorded: list[float]) -> None:
        """Delegate everything to :mod:`asyncio` and record ``timeout``'s delay."""
        super().__init__("asyncio")
        self._recorded = recorded

    def __getattr__(self, name: str) -> object:
        """Everything but ``timeout`` is the real module's."""
        return getattr(asyncio, name)

    def timeout(self, delay: float | None) -> AbstractAsyncContextManager[object]:
        """Record the deadline, then apply it for real."""
        if delay is not None:
            self._recorded.append(delay)
        return asyncio.timeout(delay)


_VaultFactory = Callable[[_LockedVault], Awaitable[HttpCreekVaultClient]]


@pytest_asyncio.fixture
async def locked_vaults(monkeypatch: pytest.MonkeyPatch) -> AsyncGenerator[_VaultFactory, None]:
    """Build real, handshaken adapters over locked vaults whose deadlines are recorded."""
    created: list[httpx.AsyncClient] = []

    async def _build(vault: _LockedVault) -> HttpCreekVaultClient:
        """Point a real adapter at ``vault`` on the pooled client's phase budgets."""
        monkeypatch.setattr(
            creek_vault_client, "asyncio", _DeadlineRecordingAsyncio(vault.deadlines)
        )
        http = httpx.AsyncClient(transport=MockTransport(vault), timeout=_VAULT_HTTP_TIMEOUT)
        created.append(http)
        client = HttpCreekVaultClient(
            _VAULT_URL, _VAULT_API_KEY, http_client=http, pin_destination=False
        )
        await client.handshake()
        vault.deadlines.clear()
        return client

    yield _build
    for http in created:
        await http.aclose()


def _entry(revision: int | None) -> VaultIngestRequest:
    """One journal entry, sent the way a save sends it."""
    return VaultIngestRequest(
        entry_id=_ENTRY_ID,
        body="An entry written while a long upload held the lock.",
        tier=VaultTierCeiling.PERSONAL,
        tier_ceiling=VaultTierCeiling.PERSONAL,
        created_at=_CREATED_AT,
        revision=revision,
    )


def _voice_draft() -> VaultVoiceDraftRequest:
    """One Voice Draft, as the mirror sends it."""
    return VaultVoiceDraftRequest(
        external_id=_VOICE_DRAFT_ID,
        content="A drafted reply.",
        tier=VaultTierCeiling.PERSONAL,
        tier_ceiling=VaultTierCeiling.PERSONAL,
    )


_Call = Callable[[HttpCreekVaultClient], Awaitable[object]]


@dataclass(frozen=True)
class _Participant:
    """One adepthood call onto a Creek content-lock participant route."""

    minors: tuple[str, ...]
    call: _Call
    declared_minor: str


_STANDING_MINORS = (CONTRACT_MINOR,)
_REVISIONED_MINORS = (CONTRACT_MINOR, JOURNAL_REVISIONS_SINCE_MINOR)
_SCOPED_MINORS = (CONTRACT_MINOR, CLASSIFICATION_SCOPE_SINCE_MINOR)

_PARTICIPANTS: dict[str, _Participant] = {
    "ingest": _Participant(
        _STANDING_MINORS, lambda client: client.ingest(_entry(None)), CONTRACT_MINOR
    ),
    "ingest-revisioned": _Participant(
        _REVISIONED_MINORS,
        lambda client: client.ingest(_entry(_REVISION)),
        JOURNAL_REVISIONS_SINCE_MINOR,
    ),
    "withdraw": _Participant(
        _STANDING_MINORS,
        lambda client: client.withdraw_journal_entry(_ENTRY_ID, _REVISION),
        CONTRACT_MINOR,
    ),
    "withdraw-revisioned": _Participant(
        _REVISIONED_MINORS,
        lambda client: client.withdraw_journal_entry(_ENTRY_ID, _REVISION),
        JOURNAL_REVISIONS_SINCE_MINOR,
    ),
    "upsert-voice-draft": _Participant(
        _STANDING_MINORS, lambda client: client.upsert_voice_draft(_voice_draft()), CONTRACT_MINOR
    ),
    "delete-voice-draft": _Participant(
        _STANDING_MINORS,
        lambda client: client.delete_voice_draft(_VOICE_DRAFT_ID, VaultTierCeiling.PERSONAL),
        CONTRACT_MINOR,
    ),
    "classify-corpus": _Participant(
        _STANDING_MINORS, lambda client: client.classify_corpus(), CONTRACT_MINOR
    ),
    "classify-journal-entries": _Participant(
        _SCOPED_MINORS,
        lambda client: client.classify_journal_entries([_ENTRY_ID]),
        CLASSIFICATION_SCOPE_SINCE_MINOR,
    ),
    "link-embeddings": _Participant(
        _STANDING_MINORS,
        lambda client: client.link_corpus(VaultLinkStage.EMBEDDINGS),
        CONTRACT_MINOR,
    ),
}


def test_the_deadline_outlasts_creeks_lock_wait() -> None:
    """The standing whole-request deadline a lock participant reads to outlasts the lock wait.

    The standing ``read`` phase does not, which is the race this fix ends.
    """
    assert _VAULT_TOTAL_DEADLINE_SECONDS > _LOCK_WAIT_THEN_BUSY_SECONDS
    assert _VAULT_TIMEOUT_SECONDS <= _CREEK_LOCK_WAIT_SECONDS


@pytest.mark.asyncio
@pytest.mark.parametrize("name", list(_PARTICIPANTS))
async def test_a_busy_answer_after_the_lock_wait_is_busy_not_a_timeout(
    name: str, locked_vaults: _VaultFactory
) -> None:
    """The busy refusal at 11.2 s reaches the caller as a busy vault with its wait."""
    participant = _PARTICIPANTS[name]
    vault = _LockedVault(answers_after=_LOCK_WAIT_THEN_BUSY_SECONDS, minors=participant.minors)
    client = await locked_vaults(vault)

    with pytest.raises(CreekVaultUnavailableError) as raised:
        await participant.call(client)

    assert not isinstance(raised.value, VaultCallTimedOutError)
    assert raised.value.code is VaultErrorCode.TEMPORARILY_UNAVAILABLE
    assert raised.value.retry_after_seconds == _CREEK_RETRY_AFTER


@pytest.mark.asyncio
@pytest.mark.parametrize("name", list(_PARTICIPANTS))
async def test_a_lock_participant_runs_under_the_widened_phase_budgets(
    name: str, locked_vaults: _VaultFactory
) -> None:
    """Only ``read`` moves, the ``asyncio`` deadline moves with it, and the minor is kept."""
    participant = _PARTICIPANTS[name]
    vault = _LockedVault(answers_after=0.0, minors=participant.minors)
    client = await locked_vaults(vault)

    with pytest.raises(CreekVaultUnavailableError):
        await participant.call(client)

    (request,) = vault.requests
    budgets = request.extensions["timeout"]
    assert budgets["read"] == _VAULT_TOTAL_DEADLINE_SECONDS
    assert (budgets["connect"], budgets["write"], budgets["pool"]) == (_VAULT_TIMEOUT_SECONDS,) * 3
    assert vault.deadlines == [_VAULT_TOTAL_DEADLINE_SECONDS]
    assert request.headers[_CONTRACT_HEADER] == participant.declared_minor


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", [VaultLinkStage.EDDIES, VaultLinkStage.THREADS])
async def test_a_cold_embedding_stage_keeps_its_longer_deadline(
    stage: VaultLinkStage, locked_vaults: _VaultFactory
) -> None:
    """The clustering stages' own, longer budget is not narrowed to the lock participant's."""
    vault = _LockedVault(answers_after=0.0, minors=_STANDING_MINORS)
    client = await locked_vaults(vault)

    with pytest.raises(CreekVaultUnavailableError):
        await client.link_corpus(stage)

    (request,) = vault.requests
    assert request.extensions["timeout"]["read"] == _COLD_EMBEDDING_DEADLINE_SECONDS
    assert _COLD_EMBEDDING_DEADLINE_SECONDS > _VAULT_TOTAL_DEADLINE_SECONDS


_OWN_STAGE_BUDGET_SECONDS = 45.0
_STANDING_SECONDS = 30.0


@pytest.mark.parametrize(
    ("deadline", "waits_on_content_lock", "expected"),
    [
        (None, False, None),
        (None, True, _STANDING_SECONDS),
        (_OWN_STAGE_BUDGET_SECONDS, True, _OWN_STAGE_BUDGET_SECONDS),
        (_OWN_STAGE_BUDGET_SECONDS, False, _OWN_STAGE_BUDGET_SECONDS),
    ],
)
def test_call_budget_widens_only_a_lock_participant_without_its_own_deadline(
    deadline: float | None, *, waits_on_content_lock: bool, expected: float | None
) -> None:
    """A named deadline always wins; a lock participant otherwise reads to the standing one."""
    budget = call_budget(
        deadline, waits_on_content_lock=waits_on_content_lock, standing=_STANDING_SECONDS
    )

    assert budget == expected


@pytest.mark.asyncio
async def test_a_lock_participant_follows_the_standing_deadline_at_call_time(
    monkeypatch: pytest.MonkeyPatch, locked_vaults: _VaultFactory
) -> None:
    """Moving the standing deadline moves a lock participant's ``read`` phase with it."""
    moved = _VAULT_TOTAL_DEADLINE_SECONDS + _CREEK_LOCK_WAIT_SECONDS
    vault = _LockedVault(answers_after=0.0, minors=_STANDING_MINORS)
    client = await locked_vaults(vault)
    monkeypatch.setattr(creek_vault_client, "_VAULT_TOTAL_DEADLINE_SECONDS", moved)

    with pytest.raises(CreekVaultUnavailableError):
        await client.ingest(_entry(None))

    (request,) = vault.requests
    assert request.extensions["timeout"]["read"] == moved
