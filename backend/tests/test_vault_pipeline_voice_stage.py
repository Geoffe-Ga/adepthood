"""The ladder's voice rung: Creek's ``/v1`` voice pass, run only where it is offered (#3816).

A managed vault's ``07-Voice/`` stays empty unless something runs the voice
pass, and nothing on a managed vault has a shell. Creek-Vault#2153 publishes
``POST /v1/voice-profiles`` as a durable job, model-judged from 0.50
(Creek-Vault#2161). Pinned here, against the real adapter on a scripted vault:

* where the rung sits (after classification, whose voice register it reads),
  which occasions climb it (never a journal write) and how long it stands down;
* that a vault offering the model-judged pass runs it once, at 0.50, and lands
  its counts on the row;
* that a vault which does not offer it -- no name, or the name below 0.50, where
  the pass still ranked by keyword -- is sent nothing and records no voice row;
* that a voice pass no model could run fails with its reason and does not stop
  the linkers;
* that a bulk import does not wait on a voice rung its vault never ran;
* that the dashboard's single press runs voice alone, or says the vault
  cannot;
* and that the pass spends the writer's own key exactly as classification does
  (ADR 0009, amendment 2026-12-22): the stored copy on a background submit, the
  press's own key on a press, and a key its vendor refused is forgotten.
"""

from __future__ import annotations

import copy
from collections.abc import AsyncGenerator, Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
import pytest_asyncio
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col, select

from domain.creek_vault import (
    VaultJobFailureCode,
    VaultKeyProvider,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineStage,
    VaultProviderKey,
    VaultVoicePass,
)
from models.vault_classification_key import VaultClassificationKey
from models.vault_pipeline_run import VaultPipelineOutcome, VaultPipelineRun
from services import journal_encryption
from services.creek_vault_pipeline_results import StageCounts, counts_from_result
from services.creek_vault_pipeline_retry_state import admits_job
from services.creek_vault_pipeline_scope import (
    LADDER,
    STAGES_BY_TRIGGER,
    VaultPipelineTrigger,
    due_stages,
    offered_rungs,
)
from services.vault_bulk_import_pass import pass_settled
from services.vault_pass_start import drive_vault_pipeline
from services.vault_pipeline_run_now import RunNowRefusal
from services.vault_pipeline_stage_now import StageNowState, run_vault_stage_now
from tests.support.tick_vault import (
    CLASSIFICATIONS_PATH,
    LINKS_PATH,
    VOICE_JOB,
    VOICE_PATH,
    TickVault,
    example,
    settle_on_ticks,
    tick_vault_client,
    voice_capabilities,
)
from tests.test_creek_vault_pipeline import _OWNER, _seed_owner

_VOICE_MINOR = "0.50"
_PROFILES = 4
_SAMPLES_WRITTEN = 37
_SAMPLES_REMOVED = 2
_INFERENCE_UNAVAILABLE = VaultJobFailureCode.INFERENCE_UNAVAILABLE.value
_KEY_REJECTED = VaultJobFailureCode.REQUEST_KEY_REJECTED.value
#: The writer's own key, stored for background passes or agreed to for one press.
_STORED_SECRET = "sk-ant-api03-VOICEstoredKEYcanaryAAAA"  # pragma: allowlist secret
_PRESS_SECRET = "sk-proj-VOICEpressKEYcanaryBBBB"  # pragma: allowlist secret
_CLUSTERING_WINDOW = timedelta(hours=6)
_JUST_UNDER = timedelta(minutes=1)
#: A classification that landed well before any press.
_LONG_AGO = timedelta(days=1)

#: The ladder a vault offering voice climbs, and the one any other vault does.
_WITH_VOICE = ["classify", "voice", "embeddings", "eddies", "threads"]
_WITHOUT_VOICE = ["classify", "embeddings", "eddies", "threads"]


@pytest.fixture
def _encrypted(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """A throwaway at-rest key: a stored provider key is never written without one."""
    monkeypatch.setenv(journal_encryption.KEYS_ENV_VAR, Fernet.generate_key().decode())
    journal_encryption.reset_cache()
    yield
    journal_encryption.reset_cache()


async def _store_key(session: AsyncSession) -> None:
    """Seed the owner's stored key, as an earlier keyed classification would have kept it."""
    session.add(
        VaultClassificationKey(
            user_id=_OWNER, provider=VaultKeyProvider.ANTHROPIC.value, api_key=_STORED_SECRET
        )
    )
    await session.commit()


async def _stored_keys(session: AsyncSession) -> list[int]:
    """The accounts with a stored key, as committed."""
    session.expire_all()
    result = await session.execute(select(VaultClassificationKey))
    return [row.user_id for row in result.scalars().all()]


@pytest_asyncio.fixture(autouse=True)
async def _a_live_owner(db_session: AsyncSession) -> AsyncGenerator[None, None]:
    """A live owner row, so the tick's steps find the account still live."""
    await _seed_owner(db_session)
    yield


def _below_0_50(capabilities: dict[str, Any]) -> dict[str, Any]:
    """A vault advertising ``voice-profiles`` whose newest minor is 0.49: the keyword pass."""
    changed = copy.deepcopy(capabilities)
    changed["supported_contract_minors"] = [
        minor for minor in changed["supported_contract_minors"] if minor != _VOICE_MINOR
    ]
    return changed


def _unnamed(capabilities: dict[str, Any]) -> dict[str, Any]:
    """A 0.50 vault that does not advertise ``voice-profiles``."""
    changed = copy.deepcopy(capabilities)
    changed["capabilities"] = [name for name in changed["capabilities"] if name != "voice-profiles"]
    return changed


async def _rows(session: AsyncSession) -> list[VaultPipelineRun]:
    """Every row, oldest first, as committed."""
    session.expire_all()
    result = await session.execute(select(VaultPipelineRun).order_by(col(VaultPipelineRun.id)))
    return list(result.scalars().all())


async def _drive(vault: TickVault, session: AsyncSession, trigger: VaultPipelineTrigger) -> None:
    """Drive one pass for ``trigger`` over ``vault`` and carry it to its end on ticks."""
    async with tick_vault_client(vault) as client:
        await client.handshake()
        await drive_vault_pipeline(session, client, user_id=_OWNER, trigger=trigger)
        await settle_on_ticks(session, client)


def _completed(stage: VaultPipelineStage, *, at: datetime | None = None) -> VaultPipelineRun:
    """One completed row of ``stage``."""
    return VaultPipelineRun(
        user_id=_OWNER,
        stage=stage.value,
        trigger=VaultPipelineTrigger.BULK_IMPORT.value,
        outcome=VaultPipelineOutcome.COMPLETED.value,
        attempt_count=1,
        fragments_seen=1,
        fragments_touched=1,
        fragments_lost=0,
        ran_at=datetime.now(UTC) if at is None else at,
    )


# -- Where the rung sits ---------------------------------------------------------


def test_voice_follows_classification_whose_register_it_reads() -> None:
    """Classification, then voice, then the linkers, in that order."""
    assert [stage.value for stage in LADDER] == _WITH_VOICE


def test_a_journal_write_never_climbs_voice_and_every_import_does() -> None:
    """The cheap occasion stays cheap; every deliberate one includes the voice pass."""
    assert VaultPipelineStage.VOICE not in STAGES_BY_TRIGGER[VaultPipelineTrigger.JOURNAL_WRITE]
    for trigger in (
        VaultPipelineTrigger.DOCUMENT_IMPORT,
        VaultPipelineTrigger.BULK_IMPORT,
        VaultPipelineTrigger.ON_DEMAND,
    ):
        assert VaultPipelineStage.VOICE in STAGES_BY_TRIGGER[trigger]


def test_voice_stands_down_for_the_clustering_window() -> None:
    """A voice pass five hours fifty-nine minutes old is not due again; six hours old is."""
    now = datetime.now(UTC)
    trigger = VaultPipelineTrigger.DOCUMENT_IMPORT
    recent = {VaultPipelineStage.VOICE.value: now - _CLUSTERING_WINDOW + _JUST_UNDER}
    stale = {VaultPipelineStage.VOICE.value: now - _CLUSTERING_WINDOW}
    assert VaultPipelineStage.VOICE not in due_stages(trigger, recent, now)
    assert VaultPipelineStage.VOICE in due_stages(trigger, stale, now)


def test_voice_is_dropped_from_a_plan_unless_the_vault_offers_it() -> None:
    """Only the voice rung is gated; every other rung stays in order."""
    assert [stage.value for stage in offered_rungs(LADDER, voice=False)] == _WITHOUT_VOICE
    assert offered_rungs(LADDER, voice=True) == LADDER


def test_voice_is_always_admitted_as_a_job() -> None:
    """Creek answers the voice route only with a durable handle."""
    assert admits_job(object(), VaultPipelineStage.VOICE)


def test_a_voice_pass_lands_its_three_counts() -> None:
    """Profiles seen, samples written, stale samples removed: completed, nothing else."""
    landed = VaultVoicePass(
        profiles=_PROFILES, samples_written=_SAMPLES_WRITTEN, samples_removed=_SAMPLES_REMOVED
    )
    assert counts_from_result(landed) == (
        VaultPipelineOutcome.COMPLETED,
        StageCounts(seen=_PROFILES, touched=_SAMPLES_WRITTEN, lost=_SAMPLES_REMOVED),
    )


def test_a_link_pass_still_lands_as_before() -> None:
    """The voice branch changes nothing for a linker."""
    landed = VaultLinkPass(
        stage=VaultLinkStage.EDDIES,
        fragment_count=3,
        link_count=2,
        largest_cluster_fragments=1,
        clusters_split=0,
        oversized_discarded=1,
    )
    assert counts_from_result(landed) == (
        VaultPipelineOutcome.COMPLETED,
        StageCounts(seen=3, touched=2, lost=1),
    )


# -- A whole pass ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_vault_offering_voice_runs_it_once_at_0_50_and_lands_its_counts(
    db_session: AsyncSession,
) -> None:
    """The document import climbs voice after classification, then every linker."""
    vault = TickVault(capabilities=voice_capabilities())

    await _drive(vault, db_session, VaultPipelineTrigger.DOCUMENT_IMPORT)

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        (stage, VaultPipelineOutcome.COMPLETED.value) for stage in _WITH_VOICE
    ]
    voice = rows[1]
    assert (voice.fragments_seen, voice.fragments_touched, voice.fragments_lost) == (
        _PROFILES,
        _SAMPLES_WRITTEN,
        _SAMPLES_REMOVED,
    )
    assert voice.praxis_marked is None
    assert vault.count(VOICE_PATH) == 1
    assert (VOICE_PATH, _VOICE_MINOR) in vault.declared
    assert vault.bodies[vault.paths.index(VOICE_PATH)] is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capabilities",
    [
        pytest.param(example("capabilities", "success"), id="the-pin-only"),
        pytest.param(_below_0_50(voice_capabilities()), id="voice-profiles-below-0.50"),
        pytest.param(_unnamed(voice_capabilities()), id="0.50-without-voice-profiles"),
    ],
)
async def test_a_vault_not_offering_the_model_judged_pass_records_no_voice_rung(
    db_session: AsyncSession, capabilities: dict[str, Any]
) -> None:
    """Nothing is sent and no row is written, so there is no Voice line to show."""
    vault = TickVault(capabilities=capabilities)

    await _drive(vault, db_session, VaultPipelineTrigger.BULK_IMPORT)

    rows = await _rows(db_session)
    assert [row.stage for row in rows] == _WITHOUT_VOICE
    assert vault.count(VOICE_PATH) == 0


@pytest.mark.asyncio
async def test_a_journal_write_sends_no_voice_pass(db_session: AsyncSession) -> None:
    """A journal write's occasion is classification alone, even on a voice vault."""
    vault = TickVault(capabilities=voice_capabilities())

    await _drive(vault, db_session, VaultPipelineTrigger.JOURNAL_WRITE)

    assert [row.stage for row in await _rows(db_session)] == ["classify"]
    assert vault.count(VOICE_PATH) == 0


@pytest.mark.asyncio
async def test_a_voice_pass_no_model_could_run_fails_with_its_reason_and_the_linkers_climb(
    db_session: AsyncSession,
) -> None:
    """``inference_unavailable`` is final: one admission, the reason kept, the ladder goes on."""
    vault = TickVault(
        capabilities=voice_capabilities(),
        script={VOICE_JOB: ["failed"]},
        failure_code=_INFERENCE_UNAVAILABLE,
    )

    await _drive(vault, db_session, VaultPipelineTrigger.DOCUMENT_IMPORT)

    rows = await _rows(db_session)
    assert [(row.stage, row.outcome) for row in rows] == [
        ("classify", "completed"),
        ("voice", "failed"),
        ("embeddings", "completed"),
        ("eddies", "completed"),
        ("threads", "completed"),
    ]
    assert rows[1].failure_code == _INFERENCE_UNAVAILABLE
    assert rows[1].attempt_count == 1
    assert vault.count(VOICE_PATH) == 1


# -- A bulk import's settling ----------------------------------------------------


@pytest.mark.asyncio
async def test_a_bulk_pass_settles_without_a_voice_rung_its_vault_never_ran(
    db_session: AsyncSession,
) -> None:
    """Every rung the vault ran completed, and voice was never offered: settled."""
    for stage in LADDER:
        if stage is not VaultPipelineStage.VOICE:
            db_session.add(_completed(stage))
    await db_session.commit()

    assert await pass_settled(db_session, _OWNER, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("voice_outcome", "settled"),
    [
        (VaultPipelineOutcome.COMPLETED, True),
        (VaultPipelineOutcome.FAILED, False),
    ],
)
async def test_a_bulk_pass_with_a_voice_rung_settles_only_when_it_completed(
    db_session: AsyncSession, voice_outcome: VaultPipelineOutcome, *, settled: bool
) -> None:
    """A recorded voice rung counts like every other rung."""
    for stage in LADDER:
        run = _completed(stage)
        if stage is VaultPipelineStage.VOICE:
            run.outcome = voice_outcome.value
        db_session.add(run)
    await db_session.commit()

    assert await pass_settled(db_session, _OWNER, 0) is settled


@pytest.mark.asyncio
async def test_a_bulk_pass_missing_a_core_rung_still_does_not_settle(
    db_session: AsyncSession,
) -> None:
    """Making voice optional makes nothing else optional."""
    db_session.add(_completed(VaultPipelineStage.CLASSIFY))
    db_session.add(_completed(VaultPipelineStage.VOICE))
    await db_session.commit()

    assert not await pass_settled(db_session, _OWNER, 0)


# -- One pressed row -------------------------------------------------------------


@pytest.mark.asyncio
async def test_pressing_voice_runs_it_alone(db_session: AsyncSession) -> None:
    """Voice alone, under the ``on_demand_stage`` scope, and nothing after it."""
    db_session.add(_completed(VaultPipelineStage.CLASSIFY, at=datetime.now(UTC) - _LONG_AGO))
    await db_session.commit()
    vault = TickVault(capabilities=voice_capabilities())

    async with tick_vault_client(vault) as client:
        state = await run_vault_stage_now(db_session, client, _OWNER, VaultPipelineStage.VOICE)
        await settle_on_ticks(db_session, client)

    assert state is StageNowState.STARTED
    rows = await _rows(db_session)
    assert [(row.stage, row.trigger, row.outcome) for row in rows[1:]] == [
        ("voice", VaultPipelineTrigger.ON_DEMAND_STAGE.value, "completed")
    ]
    assert vault.count(VOICE_PATH) == 1


@pytest.mark.asyncio
async def test_pressing_voice_on_a_vault_that_does_not_offer_it_is_refused(
    db_session: AsyncSession,
) -> None:
    """The existing ``pipeline_unsupported`` answer; no row, nothing sent."""
    db_session.add(_completed(VaultPipelineStage.CLASSIFY))
    await db_session.commit()
    vault = TickVault(capabilities=_below_0_50(voice_capabilities()))

    async with tick_vault_client(vault) as client:
        state = await run_vault_stage_now(db_session, client, _OWNER, VaultPipelineStage.VOICE)

    assert state is RunNowRefusal.PIPELINE_UNSUPPORTED
    assert [row.stage for row in await _rows(db_session)] == ["classify"]
    assert vault.count(VOICE_PATH) == 0


@pytest.mark.asyncio
async def test_pressing_voice_before_any_classification_landed_waits_on_it(
    db_session: AsyncSession,
) -> None:
    """Voice reads the register classification writes, so it waits as a linker does."""
    vault = TickVault(capabilities=voice_capabilities())

    async with tick_vault_client(vault) as client:
        state = await run_vault_stage_now(db_session, client, _OWNER, VaultPipelineStage.VOICE)

    assert state is RunNowRefusal.WAITING_ON_EARLIER
    assert await _rows(db_session) == []


# -- The writer's own key (ADR 0009, amendment 2026-12-22) -----------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("_encrypted")
async def test_a_background_voice_pass_relays_the_writers_stored_key(
    db_session: AsyncSession,
) -> None:
    """Voice reads the stored copy at its submit, as classification does; linkers carry none."""
    await _store_key(db_session)
    vault = TickVault(capabilities=voice_capabilities())

    await _drive(vault, db_session, VaultPipelineTrigger.DOCUMENT_IMPORT)

    assert vault.keys_sent_to(VOICE_PATH) == [_STORED_SECRET]
    assert vault.keys_sent_to(CLASSIFICATIONS_PATH) == [_STORED_SECRET]
    assert set(vault.keys_sent_to(LINKS_PATH)) == {None}
    assert {path for path, key in vault.keys if key is not None} == {
        CLASSIFICATIONS_PATH,
        VOICE_PATH,
    }


@pytest.mark.asyncio
async def test_with_no_key_on_file_the_voice_pass_departs_keyless(
    db_session: AsyncSession,
) -> None:
    """Nothing stands in for a key nobody gave: the vault judges it on its own or says it cannot."""
    vault = TickVault(capabilities=voice_capabilities())

    await _drive(vault, db_session, VaultPipelineTrigger.DOCUMENT_IMPORT)

    assert vault.keys_sent_to(VOICE_PATH) == [None]


@pytest.mark.asyncio
@pytest.mark.usefixtures("_encrypted")
async def test_a_voice_key_its_vendor_refused_is_final_and_forgotten(
    db_session: AsyncSession,
) -> None:
    """``request_key_rejected`` lands once, keeps its reason, and deletes the stored copy."""
    await _store_key(db_session)
    vault = TickVault(
        capabilities=voice_capabilities(),
        script={VOICE_JOB: ["failed"]},
        failure_code=_KEY_REJECTED,
    )

    await _drive(vault, db_session, VaultPipelineTrigger.DOCUMENT_IMPORT)

    voice = next(row for row in await _rows(db_session) if row.stage == "voice")
    assert (voice.outcome, voice.failure_code, voice.attempt_count) == (
        VaultPipelineOutcome.FAILED.value,
        _KEY_REJECTED,
        1,
    )
    assert vault.count(VOICE_PATH) == 1
    assert await _stored_keys(db_session) == []


@pytest.mark.asyncio
@pytest.mark.usefixtures("_encrypted")
async def test_pressing_voice_with_the_owners_key_spends_it_without_keeping_it(
    db_session: AsyncSession,
) -> None:
    """The press's key rides the in-request submit only, as a pressed classification's does."""
    db_session.add(_completed(VaultPipelineStage.CLASSIFY, at=datetime.now(UTC) - _LONG_AGO))
    await db_session.commit()
    vault = TickVault(capabilities=voice_capabilities())
    pressed = VaultProviderKey(provider=VaultKeyProvider.OPENAI, _secret=_PRESS_SECRET)

    async with tick_vault_client(vault) as client:
        state = await run_vault_stage_now(
            db_session, client, _OWNER, VaultPipelineStage.VOICE, pressed
        )
        await settle_on_ticks(db_session, client)

    assert state is StageNowState.STARTED
    assert vault.keys_sent_to(VOICE_PATH) == [_PRESS_SECRET]
    assert await _stored_keys(db_session) == []
