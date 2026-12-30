"""Only an explicit Finish classifies, and only that entry (#3859).

Until #3859 every journal save, the autosave the editor fires every 1.5 s
included, ended by driving the vault pipeline: a whole-corpus LLM
classification job plus temporal linking. Creek skipped what it had already
stamped, but still walked and parsed the whole ~13k-fragment corpus under the
vault's content lock, and on a shared-cpu-1x vault that blocked a Seed upload.

The frontend already tells the two apart: the Finish write is the one ``PATCH``
carrying ``status: "finished"``, and an autosave sends the body and title
alone. Pinned here, through the routes:

- a plain autosave (the create, then body PATCHes) replicates and starts no
  pipeline stage at all, whole-corpus or scoped;
- a Finish asks for a pass over that entry's own fragments and nothing else,
  whether it carries the body or only the status;
- an Intimate entry, a vault that cannot scope, and a vault that fails all
  leave the Finish succeeding with nothing else asked of the vault;
- the off-request pass outlasts the hold Creek puts on a submit while the
  consumer's own job runs, inside the deadline that bounds a relayed key;
- a Finish whose replication outruns the foreground budget still classifies
  once the continuation lands it, and an autosave's continuation does not;
- a Finish classifies only under a standing journal corpus grant, re-read
  under the barrier, so "What reflections draw on" decides it (#4002).
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import asynccontextmanager
from http import HTTPStatus
from typing import Final, cast

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from dependencies.creek_vault import get_creek_vault_client
from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultClassificationPass,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
)
from main import app
from models.journal_entry import JournalClassification, JournalEntry
from models.vault_pipeline_run import VaultPipelineRun
from routers import journal as journal_router
from services import journal_finish_classify as finish_classify
from services.creek_vault_telemetry import VaultCallTimedOutError
from services.journal_finish_classify import classify_finished_entry
from services.journal_vault_write import wait_for_deferred_journal_writes
from tests.test_journal_vault_write import SequencedVaultClient
from tests.test_journal_vault_write import _signup as _signup_without_consent
from tests.vault_client_doubles import bind_every_account_to_a_recorded_vault

_JOURNAL: Final = "/journal/"
_BODY: Final = "I sat with the thing I have been avoiding."
_MORE: Final = "I sat with the thing I have been avoiding, and it softened."

_PIPELINE_CAPABILITIES: Final = frozenset(
    {
        CreekCapability.JOURNAL,
        CreekCapability.JOURNAL_WITHDRAW,
        CreekCapability.PIPELINE,
    }
)


class _UnscopedVault(SequencedVaultClient):
    """A pipeline vault from before 0.40: it can only classify the whole corpus."""

    def __init__(self) -> None:
        """Advertise the pipeline and count every whole-corpus call."""
        super().__init__(capabilities=_PIPELINE_CAPABILITIES)
        self.corpus_passes = 0
        self.link_stages: list[VaultLinkStage] = []

    async def classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Count a whole-corpus pass; no save may reach this."""
        self.corpus_passes += 1
        return VaultClassificationPass(
            total=13_000,
            classified=0,
            preserved_manual=0,
            preserved_llm=13_000,
            privacy_tiers_assigned=0,
            retiered=0,
            praxis_marked=0,
            tags_extracted=0,
            complete=True,
        )

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass | VaultPipelineJob:
        """Record a linker stage; no save may reach this either."""
        self.link_stages.append(stage)
        return VaultLinkPass(
            stage=stage,
            fragment_count=0,
            link_count=0,
            largest_cluster_fragments=0,
            clusters_split=0,
            oversized_discarded=0,
        )


class _ScopedVault(_UnscopedVault):
    """A 0.40 vault: it can also classify named journal entries."""

    def __init__(self, *, scoped_error: Exception | None = None) -> None:
        """Record each scoped pass, or fail it with ``scoped_error``."""
        super().__init__()
        self.scoped_passes: list[tuple[int, ...]] = []
        self._scoped_error = scoped_error

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Record the entry ids, then fail or report a one-fragment pass."""
        self.scoped_passes.append(tuple(entry_ids))
        if self._scoped_error is not None:
            raise self._scoped_error
        return VaultClassificationPass(
            total=1,
            classified=1,
            preserved_manual=0,
            preserved_llm=0,
            privacy_tiers_assigned=0,
            retiered=0,
            praxis_marked=0,
            tags_extracted=0,
            complete=True,
        )


@pytest.fixture(autouse=True)
def _recorded_vault(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Serve the doubles as recorded vaults, and unbind them afterwards."""
    bind_every_account_to_a_recorded_vault(monkeypatch)
    yield
    app.dependency_overrides.pop(get_creek_vault_client, None)


_CONSENT: Final = "/corpus/consent/journal"


async def _signup(client: AsyncClient, username: str) -> dict[str, str]:
    """Sign up a writer who has turned on sorting for their journal (#4002).

    A Finish classifies only under that grant, so every test here that expects
    a pass starts from a consenting writer; the tests of the gate itself use
    :func:`_signup_without_consent` or revoke.
    """
    headers = await _signup_without_consent(client, username)
    await _decide(client, headers, granted=True)
    return headers


async def _decide(client: AsyncClient, headers: dict[str, str], *, granted: bool) -> None:
    """Record the writer's journal corpus decision."""
    resp = await client.put(_CONSENT, json={"granted": granted}, headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text


def _serve(vault: SequencedVaultClient) -> None:
    """Make ``vault`` the routes' vault for this test."""
    app.dependency_overrides[get_creek_vault_client] = lambda: vault


async def _create(client: AsyncClient, headers: dict[str, str], **extra: str) -> int:
    """The editor's first autosave: a create carrying the body."""
    resp = await client.post(_JOURNAL, json={"message": _BODY, **extra}, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED, resp.text
    return int(resp.json()["id"])


async def _patch(
    client: AsyncClient, headers: dict[str, str], entry_id: int, body: dict[str, str]
) -> None:
    """One PATCH of the entry, asserting it saved."""
    resp = await client.patch(f"{_JOURNAL}{entry_id}", json=body, headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text


async def _pipeline_rows(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every pipeline attempt this test recorded."""
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_a_plain_autosave_starts_no_pipeline_stage(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The default path: a create and two body autosaves replicate, and nothing else."""
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "autosave_only")

    entry_id = await _create(async_client, headers)
    await _patch(async_client, headers, entry_id, {"message": _MORE, "title": "Draft"})
    await _patch(async_client, headers, entry_id, {"message": _MORE + " Again."})

    assert len(vault.ingest_calls) == 3
    assert vault.corpus_passes == 0
    assert vault.link_stages == []
    assert vault.scoped_passes == []
    assert await _pipeline_rows(db_session) == []


@pytest.mark.asyncio
async def test_finish_classifies_only_the_finished_entry(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The Finish write (full body + title + status) asks for its own entry alone."""
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "finisher")
    entry_id = await _create(async_client, headers)

    await _patch(
        async_client,
        headers,
        entry_id,
        {"message": _MORE, "title": "Done", "status": "finished"},
    )
    await wait_for_deferred_journal_writes()

    assert vault.scoped_passes == [(entry_id,)]
    assert vault.corpus_passes == 0
    assert vault.link_stages == []
    assert await _pipeline_rows(db_session) == []


@pytest.mark.asyncio
async def test_a_status_only_finish_classifies_an_entry_the_vault_holds(
    async_client: AsyncClient,
) -> None:
    """A capture's create-then-finish sends no body twice, yet still classifies."""
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "capture_finisher")
    entry_id = await _create(async_client, headers)

    await _patch(async_client, headers, entry_id, {"status": "finished"})
    await wait_for_deferred_journal_writes()

    assert len(vault.ingest_calls) == 1
    assert vault.scoped_passes == [(entry_id,)]
    assert vault.corpus_passes == 0


@pytest.mark.asyncio
async def test_an_intimate_finish_asks_the_vault_nothing(async_client: AsyncClient) -> None:
    """An entry that never left for the vault is never classified there."""
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "intimate_finisher")
    entry_id = await _create(async_client, headers, classification="intimate")

    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    assert vault.ingest_calls == []
    assert vault.scoped_passes == []
    assert vault.corpus_passes == 0


@pytest.mark.asyncio
async def test_a_vault_that_cannot_scope_is_not_asked_for_the_corpus(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Against a pre-0.40 vault a Finish classifies nothing rather than everything."""
    vault = _UnscopedVault()
    _serve(vault)
    headers = await _signup(async_client, "old_vault_finisher")
    entry_id = await _create(async_client, headers)

    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    assert len(vault.ingest_calls) == 2
    assert vault.corpus_passes == 0
    assert vault.link_stages == []
    assert await _pipeline_rows(db_session) == []


@pytest.mark.parametrize(
    "error",
    [
        CreekCapabilityUnsupportedError("vault lists no 0.40"),
        CreekVaultUnavailableError("vault call failed"),
        VaultCallTimedOutError("creek vault call failed"),
    ],
    ids=["unsupported", "unavailable", "timed-out"],
)
@pytest.mark.asyncio
async def test_a_failed_scoped_pass_still_finishes_the_entry(
    async_client: AsyncClient, error: Exception
) -> None:
    """The entry is already saved; a vault that refuses the pass costs nobody it."""
    vault = _ScopedVault(scoped_error=error)
    _serve(vault)
    headers = await _signup(async_client, f"failed_pass_{type(error).__name__}")
    entry_id = await _create(async_client, headers)

    resp = await async_client.patch(
        f"{_JOURNAL}{entry_id}", json={"message": _MORE, "status": "finished"}, headers=headers
    )
    await wait_for_deferred_journal_writes()

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["status"] == "finished"
    assert vault.scoped_passes == [(entry_id,)]
    assert vault.corpus_passes == 0


class _HeldVault(_ScopedVault):
    """A 0.40 vault whose handshakes after the first wait until the test lets them."""

    def __init__(self) -> None:
        """Answer the create's handshake at once, then hold."""
        super().__init__()
        self.answer = asyncio.Event()
        self._handshakes = 0

    async def handshake(self) -> HandshakeResult:
        """Hold every handshake after the first."""
        self._handshakes += 1
        if self._handshakes > 1:
            await self.answer.wait()
        return await super().handshake()


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({"message": _MORE, "status": "finished"}, "finish"),
        ({"message": _MORE}, "autosave"),
    ],
    ids=["finish", "autosave"],
)
@pytest.mark.asyncio
async def test_a_deferred_replication_carries_whether_it_was_a_finish(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    body: dict[str, str],
    expected: str,
) -> None:
    """Past the foreground budget, the continuation classifies a Finish and only a Finish."""
    monkeypatch.setattr(journal_router, "JOURNAL_FOREGROUND_REPLICATION_SECONDS", 0.05)
    vault = _HeldVault()
    _serve(vault)
    headers = await _signup(async_client, f"deferred_{expected}")
    entry_id = await _create(async_client, headers)
    asyncio.get_running_loop().call_later(2.0, vault.answer.set)

    await _patch(async_client, headers, entry_id, body)
    assert vault.scoped_passes == []
    vault.answer.set()
    await wait_for_deferred_journal_writes()

    assert len(vault.ingest_calls) == 2
    assert vault.scoped_passes == ([(entry_id,)] if expected == "finish" else [])
    assert vault.corpus_passes == 0


@pytest.mark.asyncio
async def test_the_seam_itself_never_dials_for_an_intimate_entry() -> None:
    """Defence in depth: called directly, the seam refuses an Intimate entry before any dial.

    The routes already keep an Intimate entry from reaching it; this pins the
    seam's own guard, so a future caller cannot route one past it.
    """
    vault = _ScopedVault()
    entry = JournalEntry(
        id=41,
        user_id=1,
        sender="user",
        message=_BODY,
        classification=JournalClassification.INTIMATE,
    )

    await classify_finished_entry(cast("AsyncSession", None), vault, entry)

    assert vault.scoped_passes == []


class _QueuedVault(_ScopedVault):
    """A 0.40 vault whose scoped pass waits behind the consumer's own running job.

    Creek answers a scoped ``POST /v1/classifications`` only once the same
    consumer's active pipeline job has ended, or after ``OWN_JOB_WAIT_SECONDS``
    (#4038). A bulk upload's ladder is such a job, so after an import every
    Finish's scoped pass waits here until the test lets it go.
    """

    def __init__(self) -> None:
        """Hold every scoped pass until :attr:`job_ended` is set."""
        super().__init__()
        self.job_ended = asyncio.Event()

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Wait for the running job to end, then record the pass."""
        await self.job_ended.wait()
        return await super().classify_journal_entries(entry_ids)


#: Far below the five seconds a Finish used to wait on a queued scoped pass.
_FINISH_ANSWER_SECONDS: Final = 1.0


@pytest.mark.asyncio
async def test_a_finish_answers_before_its_scoped_pass_is_accepted(
    async_client: AsyncClient,
) -> None:
    """A vault busy with the consumer's own job no longer holds the Finish open (#4038)."""
    vault = _QueuedVault()
    _serve(vault)
    headers = await _signup(async_client, "queued_finisher")
    entry_id = await _create(async_client, headers)

    resp = await asyncio.wait_for(
        async_client.patch(
            f"{_JOURNAL}{entry_id}",
            json={"message": _MORE, "title": "Done", "status": "finished"},
            headers=headers,
        ),
        _FINISH_ANSWER_SECONDS,
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["status"] == "finished"
    assert vault.scoped_passes == []
    vault.job_ended.set()
    await wait_for_deferred_journal_writes()
    assert vault.scoped_passes == [(entry_id,)]
    assert vault.corpus_passes == 0


class _BarrierGate:
    """Holds the off-request pass before it takes the account barrier.

    The pass is otherwise scheduled before the test's next request and wins
    the barrier, so a delete would queue behind it rather than land first.
    """

    def __init__(self) -> None:
        """Start closed: no pass reaches the barrier until :meth:`open`."""
        self._opened = asyncio.Event()

    def open(self) -> None:
        """Let every waiting pass on to the barrier."""
        self._opened.set()

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Wrap the pass's ``hold_account`` so it waits for the gate first."""
        real = finish_classify.hold_account
        gate = self

        @asynccontextmanager
        async def gated(session: AsyncSession, user_id: int) -> AsyncIterator[None]:
            await gate._opened.wait()
            async with real(session, user_id):
                yield

        monkeypatch.setattr(finish_classify, "hold_account", gated)


#: Far below FINISH_CLASSIFY_SECONDS, so no pass can be skipped by timing out.
_RE_READ_SECONDS: Final = 2.0


@pytest.mark.parametrize(
    "change",
    [
        ("delete", None),
        ("patch", {"classification": "intimate"}),
    ],
    ids=["deleted", "moved-to-intimate"],
)
@pytest.mark.asyncio
async def test_an_entry_changed_before_its_pass_is_not_classified(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    change: tuple[str, dict[str, str] | None],
) -> None:
    """The off-request pass re-reads the entry: one deleted or made Intimate meanwhile is skipped.

    The change commits while the pass waits before the barrier, so only the
    re-read can stop it; the vault answers at once, so no timeout can.
    """
    gate = _BarrierGate()
    gate.install(monkeypatch)
    vault = _ScopedVault()
    _serve(vault)
    verb, body = change
    headers = await _signup(async_client, f"changed_before_pass_{verb}")
    entry_id = await _create(async_client, headers)
    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    if verb == "delete":
        resp = await async_client.delete(f"{_JOURNAL}{entry_id}", headers=headers)
        assert resp.status_code in {HTTPStatus.OK, HTTPStatus.NO_CONTENT}, resp.text
    else:
        assert body is not None
        await _patch(async_client, headers, entry_id, body)
    gate.open()
    await asyncio.wait_for(wait_for_deferred_journal_writes(), _RE_READ_SECONDS)

    assert vault.scoped_passes == []


@pytest.mark.asyncio
async def test_an_unchanged_entry_is_classified_once_the_barrier_frees(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The control for the test above: with nothing changed, the same gated pass submits."""
    gate = _BarrierGate()
    gate.install(monkeypatch)
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "unchanged_before_pass")
    entry_id = await _create(async_client, headers)
    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    gate.open()
    await asyncio.wait_for(wait_for_deferred_journal_writes(), _RE_READ_SECONDS)

    assert vault.scoped_passes == [(entry_id,)]


@pytest.mark.asyncio
async def test_a_finish_without_the_switch_on_asks_the_vault_nothing(
    async_client: AsyncClient,
) -> None:
    """Sorting follows the switch (#4002): no grant, no pass, and the Finish still lands."""
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup_without_consent(async_client, "finisher_without_consent")
    entry_id = await _create(async_client, headers)

    resp = await async_client.patch(
        f"{_JOURNAL}{entry_id}",
        json={"message": _MORE, "title": "Done", "status": "finished"},
        headers=headers,
    )
    await wait_for_deferred_journal_writes()

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert resp.json()["status"] == "finished"
    assert vault.ingest_calls, "the save itself still replicates"
    assert vault.scoped_passes == []
    assert vault.corpus_passes == 0


@pytest.mark.asyncio
async def test_a_switch_turned_off_before_the_pass_stops_it(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The grant is re-read under the barrier: one withdrawn after the Finish is honoured."""
    gate = _BarrierGate()
    gate.install(monkeypatch)
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "revoked_before_pass")
    entry_id = await _create(async_client, headers)
    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    await _decide(async_client, headers, granted=False)
    gate.open()
    await asyncio.wait_for(wait_for_deferred_journal_writes(), _RE_READ_SECONDS)

    assert vault.scoped_passes == []


#: A deadline the test can outlast quickly.
_SHORT_DEADLINE_SECONDS: Final = 0.1


@pytest.mark.asyncio
async def test_a_pass_that_never_reaches_the_barrier_ends_at_its_deadline(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A relayed key cannot outlive the Finish for long: the whole pass is bounded (#4038)."""
    monkeypatch.setattr(finish_classify, "FINISH_PASS_DEADLINE_SECONDS", _SHORT_DEADLINE_SECONDS)
    gate = _BarrierGate()
    gate.install(monkeypatch)
    vault = _ScopedVault()
    _serve(vault)
    headers = await _signup(async_client, "deadline_before_pass")
    entry_id = await _create(async_client, headers)
    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})

    await asyncio.wait_for(wait_for_deferred_journal_writes(), _RE_READ_SECONDS)

    assert vault.scoped_passes == []


#: Creek's own hold on a scoped submit while the consumer's job runs
#: (``OWN_JOB_WAIT_SECONDS``, ``creek_mcp/httpapi/pipeline.py``).
_CREEK_OWN_JOB_WAIT_SECONDS: Final = 10.0
#: Past the five seconds a pass used to give up at, and inside Creek's hold.
_HOLD_SECONDS: Final = 9.0
#: Enough loop turns for a timer that came due to fire and cancel its task.
_TURNS_FOR_A_DUE_TIMER: Final = 5


class _HoldingVault(_ScopedVault):
    """A 0.40 vault that holds the submit for :data:`_HOLD_SECONDS`, then admits it.

    The hold passes on the event loop's clock rather than the wall's: the clock
    jumps, every timer that came due fires, and only a pass still waiting is
    recorded. So the test is exact about the bound and waits for nothing.
    """

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Let the hold elapse, then record the pass if the caller is still there."""
        loop = asyncio.get_running_loop()
        started = loop.time
        with pytest.MonkeyPatch.context() as clock:
            clock.setattr(loop, "time", lambda: started() + _HOLD_SECONDS)
            for _ in range(_TURNS_FOR_A_DUE_TIMER):
                await asyncio.sleep(0)
        return await super().classify_journal_entries(entry_ids)


@pytest.mark.asyncio
async def test_a_submit_the_vault_holds_for_its_own_job_is_still_recorded(
    async_client: AsyncClient,
) -> None:
    """The off-request submit outlasts Creek's hold, so a Finish mid-ladder classifies (#4040)."""
    vault = _HoldingVault()
    _serve(vault)
    headers = await _signup(async_client, "held_submit")
    entry_id = await _create(async_client, headers)

    await _patch(async_client, headers, entry_id, {"message": _MORE, "status": "finished"})
    await wait_for_deferred_journal_writes()

    assert vault.scoped_passes == [(entry_id,)]


def test_the_submit_bound_sits_between_creeks_hold_and_the_passs_deadline() -> None:
    """Long enough to hear Creek's answer, short enough that the relayed key's bound stands."""
    assert finish_classify.FINISH_CLASSIFY_SECONDS > _CREEK_OWN_JOB_WAIT_SECONDS
    assert finish_classify.FINISH_CLASSIFY_SECONDS < finish_classify.FINISH_PASS_DEADLINE_SECONDS
