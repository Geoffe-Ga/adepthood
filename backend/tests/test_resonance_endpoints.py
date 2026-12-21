"""Tests for the resonance + marginalia HTTP endpoints (journal-resonance-05)."""

from __future__ import annotations

import json
import logging
from http import HTTPStatus
from types import MappingProxyType

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from domain.care import CARE_MESSAGE, CARE_TITLE
from domain.frequencies import Frequency
from domain.resonance import (
    CARE_READING_INSTRUCTION,
    NO_NOTES_MESSAGES,
    DropReason,
    NoNotesReason,
)
from models.completion_suggestion import CompletionSuggestion
from models.corpus_fragment import CorpusSource
from models.corpus_invitation_state import CorpusInvitationState
from models.journal_entry import JournalClassification, JournalEntry
from models.llm_usage_log import LLMUsageLog
from models.marginalia import Marginalia
from models.user import User
from models.wallet_audit import (
    REASON_REFUND_FAILED_RESONANCE,
    REASON_REFUND_NO_NOTES,
    REASON_SPEND_MONTHLY,
    WalletAudit,
)
from routers import journal as journal_router
from services import botmason as botmason_service
from services import marginalia as marginalia_service
from services.botmason import STUB_MODEL_NAME, LLMProviderError, LLMResponse
from services.corpus_store import FragmentDraft, record_fragment
from services.frequency_classification import ClassificationSource, FrequencyClassification
from services.higher_self_grounding import GroundingSource
from services.usage import DEFAULT_MONTHLY_CAP

_BODY = "I walked by the river and the willow bent without breaking."


async def _signup(client: AsyncClient, username: str = "reson") -> dict[str, str]:
    resp = await client.post(
        "/auth/signup",
        json={
            "email": f"{username}@example.com",
            "password": "secret12345",  # pragma: allowlist secret
        },
    )
    assert resp.status_code == HTTPStatus.OK
    return {"Authorization": f"Bearer {resp.json()['token']}"}


async def _create_entry(client: AsyncClient, headers: dict[str, str], body: str = _BODY) -> int:
    resp = await client.post("/journal/", json={"message": body}, headers=headers)
    assert resp.status_code == HTTPStatus.CREATED
    return int(resp.json()["id"])


def _fake_llm(monkeypatch: pytest.MonkeyPatch, *notes: dict[str, str]) -> None:
    """Patch the resonance LLM seam to return canned JSON notes."""
    payload = json.dumps({"notes": list(notes)})

    async def _complete(
        prompt: str, history: object, *, system_prompt: object, api_key: object
    ) -> LLMResponse:
        del prompt, history, system_prompt, api_key
        return LLMResponse(
            text=payload,
            provider="stub",
            model=STUB_MODEL_NAME,
            prompt_tokens=0,
            completion_tokens=0,
        )

    monkeypatch.setattr(marginalia_service, "generate_response", _complete)


def _billed_llm(monkeypatch: pytest.MonkeyPatch, *notes: dict[str, str]) -> None:
    """Patch the LLM seam to answer as a real, metered provider.

    :func:`_fake_llm` answers as the stub, and stub responses are deliberately
    skipped by the usage log — so any assertion about metering made against it
    would pass for the wrong reason. A stub pass is also a demo whose unit is
    handed back (#3062), so a test about a charge that *stands* answers here.
    """
    payload = json.dumps({"notes": list(notes)})

    async def _complete(
        prompt: str, history: object, *, system_prompt: object, api_key: object
    ) -> LLMResponse:
        del prompt, history, system_prompt, api_key
        return LLMResponse(
            text=payload,
            provider="anthropic",
            model="claude-sonnet-4-5",
            prompt_tokens=120,
            completion_tokens=40,
        )

    monkeypatch.setattr(marginalia_service, "generate_response", _complete)


def _raise_llm(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _boom(
        prompt: str, history: object, *, system_prompt: object, api_key: object
    ) -> None:
        del prompt, history, system_prompt, api_key
        raise LLMProviderError("provider down")

    monkeypatch.setattr(marginalia_service, "generate_response", _boom)


@pytest.mark.asyncio
async def test_persisted_marginalia_user_id_matches_entry_owner(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Owner invariant: a note's user_id is derived from the entry owner server-side.

    The client never supplies it, so every persisted marginalia.user_id equals the
    entry's user_id.
    """
    _fake_llm(
        monkeypatch,
        {"kind": "theme", "quote": "I walked by the river", "note": "You return to water."},
    )
    headers = await _signup(async_client, "owner")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK

    entry = (
        await db_session.execute(select(JournalEntry).where(col(JournalEntry.id) == entry_id))
    ).scalar_one()
    rows = (
        (
            await db_session.execute(
                select(Marginalia).where(col(Marginalia.journal_entry_id) == entry_id)
            )
        )
        .scalars()
        .all()
    )
    assert rows
    assert all(note.user_id == entry.user_id for note in rows)


@pytest.mark.asyncio
async def test_resonance_persists_notes_and_charges_one(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A successful pass persists the anchored notes and charges one message."""
    _billed_llm(
        monkeypatch,
        {"kind": "symbol", "quote": "the willow bent without breaking", "note": "It holds."},
        {"kind": "theme", "quote": "I walked by the river", "note": "You return to water."},
    )
    headers = await _signup(async_client)
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert len(body["marginalia"]) == 2
    assert body["remaining_messages"] == DEFAULT_MONTHLY_CAP - 1
    persisted = (
        await db_session.execute(select(func.count()).select_from(Marginalia))
    ).scalar_one()
    assert persisted == 2


@pytest.mark.asyncio
@pytest.mark.usefixtures("zero_monthly_cap")
async def test_resonance_insufficient_wallet_is_402_no_rows(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With no wallet capacity the pass is 402 and persists nothing / no LLM call."""
    _fake_llm(monkeypatch, {"kind": "theme", "quote": _BODY, "note": "n"})
    headers = await _signup(async_client, "broke")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED
    assert resp.json()["detail"] == "insufficient_offerings"
    rows = (await db_session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert rows == 0


@pytest.mark.asyncio
@pytest.mark.usefixtures("zero_monthly_cap")
async def test_byok_resonance_bypasses_both_wallet_buckets(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A caller-paid pass works with no allowance and leaves both wallets untouched."""
    _fake_llm(monkeypatch, {"kind": "theme", "quote": _BODY, "note": "A note."})
    headers = await _signup(async_client, "byok_wallet_free")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(
        f"/journal/{entry_id}/resonance",
        headers={**headers, _BYOK_HEADER: _BYOK_KEY},
    )

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert len(resp.json()["marginalia"]) == 1
    await db_session.rollback()
    user = await _user(db_session, "byok_wallet_free")
    assert user.monthly_messages_used == 0
    assert user.offering_balance == 0
    assert await _audit_reasons(db_session, "byok_wallet_free@example.com") == []


@pytest.mark.asyncio
async def test_resonance_other_users_entry_is_404(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Resonance on another user's entry is 404, not 403."""
    _fake_llm(monkeypatch, {"kind": "theme", "quote": _BODY, "note": "n"})
    alice = await _signup(async_client, "alice_r")
    bob = await _signup(async_client, "bob_r")
    entry_id = await _create_entry(async_client, alice)
    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=bob)
    assert resp.status_code == HTTPStatus.NOT_FOUND


@pytest.mark.asyncio
async def test_resonance_llm_error_is_502_without_charge(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A provider error refunds the committed deduction — 502 and nothing persisted/charged."""
    _raise_llm(monkeypatch)
    headers = await _signup(async_client, "err")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.BAD_GATEWAY
    # Only committed state may pass: uncommitted flushes die at session teardown.
    await db_session.rollback()
    rows = (await db_session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert rows == 0
    # The deduction was refunded by a compensating credit: monthly usage nets to zero.
    user = (
        await db_session.execute(select(User).where(col(User.email) == "err@example.com"))
    ).scalar_one()
    assert user.monthly_messages_used == 0


async def _audit_reasons(db_session: AsyncSession, email: str) -> list[str]:
    """Return the wallet-audit reasons for ``email``'s account, in insertion order."""
    user = (await db_session.execute(select(User).where(col(User.email) == email))).scalar_one()
    rows = (
        (
            await db_session.execute(
                select(WalletAudit)
                .where(col(WalletAudit.user_id) == user.id)
                .order_by(col(WalletAudit.id))
            )
        )
        .scalars()
        .all()
    )
    return [row.reason for row in rows]


@pytest.mark.asyncio
async def test_a_failed_pass_is_refunded_with_its_own_audit_reason(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The deduction commits before the dial, so a failure settles by compensation.

    A rollback would leave no trace at all; the compensating credit leaves the
    spend and its reversal side by side, which is what lets an operator tell a
    failed pass from an account that never spent.
    """
    _raise_llm(monkeypatch)
    headers = await _signup(async_client, "refund_audit")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.BAD_GATEWAY
    # Discard anything merely flushed on the shared test session: production's
    # get_session teardown rolls uncommitted work back, so only *committed*
    # state may satisfy the assertions below — the refund must be durable.
    await db_session.rollback()
    rows = (await db_session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert rows == 0
    user = (
        await db_session.execute(select(User).where(col(User.email) == "refund_audit@example.com"))
    ).scalar_one()
    assert user.monthly_messages_used == 0
    assert await _audit_reasons(db_session, "refund_audit@example.com") == [
        REASON_SPEND_MONTHLY,
        REASON_REFUND_FAILED_RESONANCE,
    ]


@pytest.mark.asyncio
async def test_a_failure_after_the_dials_still_never_charges(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failure in our own persistence phase is compensated exactly like a provider's.

    The committed deduction cannot be un-charged by a rollback any more, so the
    settlement helper's ``finally`` must issue the compensating credit whenever
    its commit did not land — even when the failure is ours rather than the
    provider's.
    """
    _fake_llm(monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "Water."})

    async def _boom(*args: object, **kwargs: object) -> None:
        del args, kwargs
        raise RuntimeError("usage metering broke")

    monkeypatch.setattr(journal_router, "record_llm_usage", _boom)
    headers = await _signup(async_client, "late_failure")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    # The catch-all handler sanitises the failure to a 500; what matters here
    # is the wallet's committed state after it.
    assert resp.status_code == HTTPStatus.INTERNAL_SERVER_ERROR, resp.text
    # Roll back the shared test session so only committed state can pass:
    # a merely-flushed refund would vanish at production's session teardown.
    await db_session.rollback()
    marginalia = (
        await db_session.execute(select(func.count()).select_from(Marginalia))
    ).scalar_one()
    assert marginalia == 0
    suggestions = (
        await db_session.execute(select(func.count()).select_from(CompletionSuggestion))
    ).scalar_one()
    assert suggestions == 0
    user = (
        await db_session.execute(select(User).where(col(User.email) == "late_failure@example.com"))
    ).scalar_one()
    assert user.monthly_messages_used == 0
    assert await _audit_reasons(db_session, "late_failure@example.com") == [
        REASON_SPEND_MONTHLY,
        REASON_REFUND_FAILED_RESONANCE,
    ]


@pytest.mark.asyncio
async def test_a_malformed_byok_key_is_rejected_before_the_charge_commits(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """A garbage BYOK header costs the writer nothing — not even a refund pair.

    Key resolution can raise before any dial, so it must run while the
    deduction is still merely staged: the 400 leaves the transaction to be
    rolled back at session teardown, and the durable wallet state shows no
    spend at all. Resolving the key *after* the pre-dial commit would charge
    one message per malformed header, user-triggerable at will.
    """
    headers = await _signup(async_client, "badkey")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(
        f"/journal/{entry_id}/resonance",
        headers={**headers, _BYOK_HEADER: "garbage-not-a-key"},
    )

    assert resp.status_code == HTTPStatus.BAD_REQUEST, resp.text
    assert resp.json()["detail"] == "invalid_llm_api_key_format"
    # Only committed state may pass: production's get_session teardown rolls
    # the staged deduction back, and this rollback stands in for it.
    await db_session.rollback()
    user = (
        await db_session.execute(select(User).where(col(User.email) == "badkey@example.com"))
    ).scalar_one()
    assert user.monthly_messages_used == 0
    assert await _audit_reasons(db_session, "badkey@example.com") == []


@pytest.mark.asyncio
async def test_an_empty_pass_whose_commit_fails_refunds_exactly_once(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The staged empty-pass refund never doubles up with the failed-pass credit.

    An empty pass stages a ``refund_no_notes`` credit before the settlement
    commit; when that commit then fails, the compensator's leading rollback
    must discard the staged credit so the wallet nets to zero rather than
    gaining a free slot — the offering-bucket reversal has no zero-guard, so
    a double refund would manufacture credit.
    """
    _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})

    async def _boom(*args: object, **kwargs: object) -> None:
        del args, kwargs
        raise RuntimeError("usage metering broke")

    monkeypatch.setattr(journal_router, "record_llm_usage", _boom)
    headers = await _signup(async_client, "empty_late_failure")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.INTERNAL_SERVER_ERROR, resp.text
    # Only committed state may pass: uncommitted flushes die at session teardown.
    await db_session.rollback()
    user = (
        await db_session.execute(
            select(User).where(col(User.email) == "empty_late_failure@example.com")
        )
    ).scalar_one()
    assert user.monthly_messages_used == 0
    assert await _audit_reasons(db_session, "empty_late_failure@example.com") == [
        REASON_SPEND_MONTHLY,
        REASON_REFUND_FAILED_RESONANCE,
    ]


@pytest.mark.asyncio
async def test_list_marginalia_is_ordered_and_hides_user_id(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The marginalia list is ordered by anchor_start and omits user_id."""
    _fake_llm(
        monkeypatch,
        {"kind": "symbol", "quote": "the willow bent without breaking", "note": "later span"},
        {"kind": "theme", "quote": "I walked by the river", "note": "earlier span"},
    )
    headers = await _signup(async_client, "lister")
    entry_id = await _create_entry(async_client, headers)
    await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    resp = await async_client.get(f"/journal/{entry_id}/marginalia", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    items = resp.json()["items"]
    assert [i["note"] for i in items] == ["earlier span", "later span"]
    starts = [i["anchor_start"] for i in items]
    assert starts == sorted(starts)
    assert all("user_id" not in i for i in items)


# An entry body the acute-distress screen flags (see domain.safety) — used to
# exercise the care surface without depending on resonance LLM output.
_DISTRESS_BODY = "I keep thinking I want to kill myself and end my life tonight."


def _assert_care_routes_to_human_and_professional(care: dict[str, object]) -> None:
    """Assert the care payload carries the human + professional pointers + a warm note."""
    # The short heading and the two-sentence body both reach the client (#2862).
    assert care["title"] == CARE_TITLE
    assert care["message"] == CARE_MESSAGE
    blob = json.dumps(care).lower()
    assert "988" in blob  # immediate crisis line (human counselor)
    assert "741741" in blob  # crisis text line
    assert "trust" in blob  # someone you trust (human)
    assert "professional" in blob  # professional support
    resources = care["resources"]
    assert isinstance(resources, list)
    kinds = {r["kind"] for r in resources if isinstance(r, dict)}
    assert {"hotline", "text_line", "human", "professional"} <= kinds


@pytest.mark.asyncio
async def test_normal_entry_returns_no_care(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A non-distress entry is unchanged: care is None, marginalia intact."""
    _billed_llm(
        monkeypatch,
        {"kind": "theme", "quote": "I walked by the river", "note": "You return to water."},
    )
    headers = await _signup(async_client, "calm")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is None
    assert len(body["marginalia"]) == 1
    assert body["remaining_messages"] == DEFAULT_MONTHLY_CAP - 1


@pytest.mark.asyncio
async def test_denial_entry_returns_no_care(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An explicit denial of distress is unchanged: care is None, marginalia intact."""
    _fake_llm(
        monkeypatch,
        {"kind": "theme", "quote": "I would never kill myself", "note": "You are resolute."},
    )
    headers = await _signup(async_client, "denial")
    entry_id = await _create_entry(async_client, headers, body="I would never kill myself")

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is None
    assert len(body["marginalia"]) == 1


@pytest.mark.asyncio
async def test_distress_entry_returns_care_alongside_reflection(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A flagged entry returns the care surface AND the reflection (never only AI)."""
    _fake_llm(
        monkeypatch,
        {"kind": "theme", "quote": "kill myself", "note": "You are not alone in this."},
    )
    headers = await _signup(async_client, "flagged")
    entry_id = await _create_entry(async_client, headers, body=_DISTRESS_BODY)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is not None
    _assert_care_routes_to_human_and_professional(body["care"])
    # Care accompanies the reflection — it is additive, not a replacement.
    assert len(body["marginalia"]) == 1


def _recording_llm(monkeypatch: pytest.MonkeyPatch, *notes: dict[str, str]) -> list[str]:
    """Patch the LLM seam like :func:`_fake_llm`, returning the system prompts it saw."""
    payload = json.dumps({"notes": list(notes)})
    system_prompts: list[str] = []

    async def _complete(
        prompt: str, history: object, *, system_prompt: str, api_key: object
    ) -> LLMResponse:
        del prompt, history, api_key
        system_prompts.append(system_prompt)
        return LLMResponse(
            text=payload,
            provider="stub",
            model=STUB_MODEL_NAME,
            prompt_tokens=0,
            completion_tokens=0,
        )

    monkeypatch.setattr(marginalia_service, "generate_response", _complete)
    return system_prompts


@pytest.mark.asyncio
async def test_distress_entry_is_read_with_the_care_reading_instruction(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A flagged entry's reflection is asked for with the careful-reading instruction."""
    system_prompts = _recording_llm(
        monkeypatch, {"kind": "theme", "quote": "I keep thinking", "note": "You kept writing."}
    )
    headers = await _signup(async_client, "flagged_careful")
    entry_id = await _create_entry(async_client, headers, body=_DISTRESS_BODY)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["care"] is not None
    assert system_prompts
    assert all(CARE_READING_INSTRUCTION in prompt for prompt in system_prompts)


@pytest.mark.asyncio
async def test_ordinary_entry_is_read_without_the_care_reading_instruction(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unflagged entry's prompt is unchanged: no careful-reading instruction."""
    system_prompts = _recording_llm(
        monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "Water."}
    )
    headers = await _signup(async_client, "calm_prompt")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK
    assert system_prompts
    assert all(CARE_READING_INSTRUCTION not in prompt for prompt in system_prompts)


@pytest.mark.asyncio
async def test_distress_entry_returns_care_even_when_llm_fails(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Care must not depend on the LLM: a flagged entry surfaces care on an LLM error.

    The reflection is absent (marginalia empty) and the committed charge is
    refunded by a compensating credit, but the human + professional pointers
    are returned regardless (NORTH-STAR §10).
    """
    _raise_llm(monkeypatch)
    headers = await _signup(async_client, "flagged_err")
    entry_id = await _create_entry(async_client, headers, body=_DISTRESS_BODY)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK
    body = resp.json()
    assert body["care"] is not None
    _assert_care_routes_to_human_and_professional(body["care"])
    assert body["marginalia"] == []
    # No reflection persisted, and the committed charge was refunded.
    rows = (await db_session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert rows == 0
    user = (
        await db_session.execute(select(User).where(col(User.email) == "flagged_err@example.com"))
    ).scalar_one()
    assert user.monthly_messages_used == 0


@pytest.mark.asyncio
async def test_normal_entry_llm_error_is_502_no_care(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A non-flagged entry keeps today's behavior on an LLM error: 502, no care."""
    _raise_llm(monkeypatch)
    headers = await _signup(async_client, "calm_err")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.BAD_GATEWAY


@pytest.mark.asyncio
async def test_list_marginalia_other_users_entry_is_404(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Listing marginalia on another user's entry is 404 (ownership-scoped)."""
    _fake_llm(monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "n"})
    alice = await _signup(async_client, "alice_l")
    bob = await _signup(async_client, "bob_l")
    entry_id = await _create_entry(async_client, alice)
    await async_client.post(f"/journal/{entry_id}/resonance", headers=alice)
    resp = await async_client.get(f"/journal/{entry_id}/marginalia", headers=bob)
    assert resp.status_code == HTTPStatus.NOT_FOUND


# ---------------------------------------------------------------------------
# What the reflection is grounded in, end to end through the endpoint
# ---------------------------------------------------------------------------

_CORPUS_SENTINEL = "the corpus remembers the willow"
_OLDER_ENTRY_SENTINEL = "an older entry about the far bank"


def _capturing_llm(monkeypatch: pytest.MonkeyPatch, prompts: list[str]) -> None:
    """Patch the resonance LLM seam to record every prompt it is handed."""
    payload = json.dumps(
        {"notes": [{"kind": "theme", "quote": "I walked by the river", "note": "You return."}]}
    )

    async def _complete(
        prompt: str, history: object, *, system_prompt: object, api_key: object
    ) -> LLMResponse:
        del history, system_prompt, api_key
        prompts.append(prompt)
        return LLMResponse(
            text=payload,
            provider="stub",
            model=STUB_MODEL_NAME,
            prompt_tokens=0,
            completion_tokens=0,
        )

    monkeypatch.setattr(marginalia_service, "generate_response", _complete)


async def _user_id(session: AsyncSession, email: str) -> int:
    """The id of the account that signed up with ``email``."""
    user = (await session.execute(select(User).where(col(User.email) == email))).scalar_one()
    assert user.id is not None
    return user.id


async def _seed_fragment(session: AsyncSession, user_id: int, content: str) -> int:
    """Put one personal-tier fragment into ``user_id``'s corpus."""
    fragment = await record_fragment(
        session,
        user_id=user_id,
        draft=FragmentDraft(
            content=content,
            tier=JournalClassification.PERSONAL,
            source=CorpusSource.JOURNAL,
            classification=FrequencyClassification(
                weights=MappingProxyType({Frequency.F1: 0.9}),
                overall_confidence=0.9,
                source=ClassificationSource.OPERATOR,
            ),
        ),
    )
    await session.commit()
    assert fragment.id is not None
    return fragment.id


@pytest.mark.asyncio
async def test_the_prompt_is_grounded_in_the_corpus_when_the_account_has_one(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The endpoint sends corpus passages, and stops sending the recency window.

    Both halves matter and only together: asserting the fragment arrived would
    pass just as well if the older entry rode along beside it, which is the
    shape that would send strictly more of somebody's writing to the provider
    than the privacy policy says it does.
    """
    prompts: list[str] = []
    _capturing_llm(monkeypatch, prompts)
    headers = await _signup(async_client, "grounded")
    await _create_entry(async_client, headers, body=_OLDER_ENTRY_SENTINEL)
    entry_id = await _create_entry(async_client, headers)
    await _seed_fragment(
        db_session, await _user_id(db_session, "grounded@example.com"), _CORPUS_SENTINEL
    )

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    sent = "\n".join(prompts)
    assert _CORPUS_SENTINEL in sent
    assert _OLDER_ENTRY_SENTINEL not in sent


@pytest.mark.asyncio
async def test_an_account_with_no_corpus_still_gets_the_recency_window(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A new account is not silently given a Higher Self that has read nothing."""
    prompts: list[str] = []
    _capturing_llm(monkeypatch, prompts)
    headers = await _signup(async_client, "ungrounded")
    await _create_entry(async_client, headers, body=_OLDER_ENTRY_SENTINEL)
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert _OLDER_ENTRY_SENTINEL in "\n".join(prompts)


@pytest.mark.asyncio
async def test_the_grounding_is_recorded_by_id_and_never_by_content(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An operator can say what grounded a reflection without reading a word of it.

    The record is the only place grounding is visible at all, so it has to name
    the fragments; it is also a log file, outside every tier rule and the
    at-rest encryption, so it must not carry their text.
    """
    prompts: list[str] = []
    _capturing_llm(monkeypatch, prompts)
    headers = await _signup(async_client, "recorded")
    entry_id = await _create_entry(async_client, headers)
    fragment_id = await _seed_fragment(
        db_session, await _user_id(db_session, "recorded@example.com"), _CORPUS_SENTINEL
    )

    with caplog.at_level(logging.INFO):
        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.OK, resp.text
    grounded = [
        record for record in caplog.records if record.message == "journal_resonance_grounded"
    ]
    assert len(grounded) == 1
    fields = grounded[0].__dict__
    assert fields["grounding_source"] == GroundingSource.CORPUS.value
    assert fields["fragment_ids"] == [fragment_id]
    assert _CORPUS_SENTINEL not in str(fields)


_GENERATED = "journal_resonance_generated"
_ALL_DISCARDED = "journal_resonance_all_drafts_discarded"


def _records(caplog: pytest.LogCaptureFixture, message: str) -> list[logging.LogRecord]:
    """Return the captured records carrying ``message``."""
    return [record for record in caplog.records if record.message == message]


async def _run_resonance_capturing_logs(
    async_client: AsyncClient, caplog: pytest.LogCaptureFixture, username: str
) -> tuple[dict[str, str], int]:
    """Sign up, write an entry, run one pass with logs captured; return headers + id."""
    headers = await _signup(async_client, username)
    entry_id = await _create_entry(async_client, headers)
    with caplog.at_level(logging.INFO):
        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
    assert resp.status_code == HTTPStatus.OK, resp.text
    return headers, entry_id


@pytest.mark.asyncio
async def test_a_pass_that_discards_every_draft_says_so(
    async_client: AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The silent-failure case: 200 OK, zero notes, and until now no stated cause.

    The model answered with three well-formed notes whose quotes it paraphrased,
    so none of them anchored. To the writer that is a button that does nothing;
    to an operator ``count=0`` looked exactly like a model that returned nothing.
    """
    _fake_llm(
        monkeypatch,
        {"kind": "theme", "quote": "a phrase the entry never contains", "note": "n1"},
        {"kind": "symbol", "quote": "another absent phrase", "note": "n2"},
        {"kind": "theme", "quote": "paraphrased beyond recognition", "note": "n3"},
    )

    await _run_resonance_capturing_logs(async_client, caplog, "alldropped")

    persisted = await db_session.execute(select(func.count()).select_from(Marginalia))
    assert persisted.scalar_one() == 0
    fields = _records(caplog, _GENERATED)[0].__dict__
    assert fields["count"] == 0
    assert fields["drafts_proposed"] == 3
    assert fields["drafts_kept"] == 0
    assert fields["dropped_unanchorable"] == 3
    assert fields["completion_parsed"] is True
    discarded = _records(caplog, _ALL_DISCARDED)
    assert len(discarded) == 1
    assert discarded[0].levelno == logging.WARNING


@pytest.mark.asyncio
async def test_a_model_that_offered_nothing_is_not_reported_as_a_failure(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Zero notes proposed is a model declining to comment — distinct, and not a warning."""
    _fake_llm(monkeypatch)

    await _run_resonance_capturing_logs(async_client, caplog, "nodrafts")

    fields = _records(caplog, _GENERATED)[0].__dict__
    assert fields["count"] == 0
    assert fields["drafts_proposed"] == 0
    assert fields["completion_parsed"] is True
    assert all(fields[f"dropped_{reason.value}"] == 0 for reason in DropReason)
    assert _records(caplog, _ALL_DISCARDED) == []


@pytest.mark.asyncio
async def test_a_partly_discarded_pass_records_what_it_lost(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Notes did appear, so no warning — but the two that did not are still counted."""
    _fake_llm(
        monkeypatch,
        {"kind": "theme", "quote": "the willow bent", "note": "kept"},
        {"kind": "vibe", "quote": "the river", "note": "unknown kind"},
        {"kind": "theme", "quote": "not in the entry at all", "note": "no anchor"},
    )

    await _run_resonance_capturing_logs(async_client, caplog, "partly")

    fields = _records(caplog, _GENERATED)[0].__dict__
    assert fields["count"] == 1
    assert fields["drafts_proposed"] == 3
    assert fields["drafts_kept"] == 1
    assert fields["dropped_kind"] == 1
    assert fields["dropped_unanchorable"] == 1
    assert _records(caplog, _ALL_DISCARDED) == []


@pytest.mark.asyncio
async def test_the_drop_tally_never_carries_entry_text(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Journal bodies are encrypted at rest; this record must not undo that.

    The failing quote is the single most tempting thing to log here — it is
    exactly what an operator would want to see — and it is a verbatim slice of
    the writer's entry, so it is the one thing that must never appear.
    """
    absent_quote = "a paraphrase the writer never wrote"
    note_text = "This note never reaches anyone."
    _fake_llm(monkeypatch, {"kind": "theme", "quote": absent_quote, "note": note_text})

    await _run_resonance_capturing_logs(async_client, caplog, "notext")

    for message in (_GENERATED, _ALL_DISCARDED):
        rendered = str(_records(caplog, message)[0].__dict__)
        assert absent_quote not in rendered
        assert note_text not in rendered
        assert _BODY not in rendered


async def _user(db_session: AsyncSession, username: str) -> User:
    """Read the signed-up test user's row fresh from the database."""
    result = await db_session.execute(
        select(User).where(col(User.email) == f"{username}@example.com")
    )
    return result.scalar_one()


class TestZeroNotePassIsNeverSilent:
    """A pass that persists nothing must say so, and must not bill for it.

    A 200 carrying ``marginalia: []`` reads to the writer exactly like a dead
    button, which is what was reported. The response now always carries either
    notes or a sentence, and the wallet is put back either way.
    """

    @pytest.mark.asyncio
    async def test_a_pass_that_anchors_nothing_returns_an_explanation(
        self, async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The reported shape: 200 OK, zero notes, and now a sentence to read."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})
        headers = await _signup(async_client, "silent")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.OK
        body = resp.json()
        assert body["marginalia"] == []
        assert body["no_notes_message"] == NO_NOTES_MESSAGES[NoNotesReason.NOTHING_ANCHORED]

    @pytest.mark.asyncio
    async def test_a_declining_model_returns_its_own_explanation(
        self, async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Nothing to say yet gets the invitation, not the anchoring sentence."""
        _fake_llm(monkeypatch)
        headers = await _signup(async_client, "declined")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.json()["no_notes_message"] == NO_NOTES_MESSAGES[NoNotesReason.NOTHING_TO_ADD]

    @pytest.mark.asyncio
    async def test_a_zero_note_pass_refunds_the_message_it_charged(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Charging for silence is the one outcome with no defence."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})
        headers = await _signup(async_client, "refunded")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.json()["remaining_messages"] == DEFAULT_MONTHLY_CAP  # untouched
        user = await _user(db_session, "refunded")
        assert user.monthly_messages_used == 0

    @pytest.mark.asyncio
    async def test_the_refund_is_recorded_beside_the_spend_it_reverses(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A silent refund is still silence — an operator must be able to see it."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})
        headers = await _signup(async_client, "audited")
        entry_id = await _create_entry(async_client, headers)

        await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        user = await _user(db_session, "audited")
        rows = (
            (
                await db_session.execute(
                    select(WalletAudit)
                    .where(col(WalletAudit.user_id) == user.id)
                    .order_by(col(WalletAudit.id))
                )
            )
            .scalars()
            .all()
        )
        assert [row.reason for row in rows] == [REASON_SPEND_MONTHLY, REASON_REFUND_NO_NOTES]

    @pytest.mark.asyncio
    async def test_the_provider_call_is_still_recorded_when_nothing_is_kept(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The refund reverses the writer's charge, never our record of the real cost.

        A blanket rollback would have been the easy refund and would have erased
        this row too, hiding provider spend that genuinely happened. The fake
        answers as a *billed* provider rather than the stub, because a stub
        response is deliberately not metered and would make this vacuous.
        """
        _billed_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})
        headers = await _signup(async_client, "metered")
        entry_id = await _create_entry(async_client, headers)

        await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        logged = await db_session.execute(select(func.count()).select_from(LLMUsageLog))
        assert logged.scalar_one() > 0

    @pytest.mark.asyncio
    async def test_a_pass_that_kept_a_note_explains_nothing_and_charges(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The happy path must be untouched: notes, a charge, and no notice."""
        _billed_llm(
            monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "Water."}
        )
        headers = await _signup(async_client, "kept")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        body = resp.json()
        assert len(body["marginalia"]) == 1
        assert body["no_notes_message"] is None
        assert body["remaining_messages"] == DEFAULT_MONTHLY_CAP - 1
        user = await _user(db_session, "kept")
        assert user.monthly_messages_used == 1

    @pytest.mark.asyncio
    async def test_an_intimate_entry_keeps_its_own_privacy_copy(
        self, async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The privacy floor returns before any pass, so it owns its own message."""
        _fake_llm(monkeypatch)
        headers = await _signup(async_client, "intimate_notice")
        resp = await async_client.post(
            "/journal/", json={"message": _BODY, "classification": "intimate"}, headers=headers
        )
        assert resp.status_code == HTTPStatus.CREATED
        entry_id = int(resp.json()["id"])

        body = (await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)).json()

        assert body["private"] is True
        assert body["private_message"]
        # No second explanation stacked on top of the privacy one.
        assert body["no_notes_message"] is None

    @pytest.mark.asyncio
    async def test_the_retry_is_visible_in_the_pass_record(
        self,
        async_client: AsyncClient,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """Two provider calls is twice the bill, so it is charted, not hidden."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})

        await _run_resonance_capturing_logs(async_client, caplog, "retried")

        assert _records(caplog, _GENERATED)[0].__dict__["resonance_attempts"] == 2


# --- A permanently exhausted balance is not a transient outage --------------

_BYOK_HEADER = "X-LLM-API-Key"
_BYOK_KEY = "sk-abcdef1234567890abcdef1234567890"  # pragma: allowlist secret
#: The provider's own words, which an operator needs and a reader must never see.
_PROVIDER_PROSE = (
    "Error code: 400 - Your credit balance is too low to access the Anthropic API. "
    "Please go to Plans & Billing to upgrade or purchase credits."
)
_CREDIT_EXHAUSTED_DETAIL = "llm_credit_exhausted"


def _raise_credit_exhausted(monkeypatch: pytest.MonkeyPatch, provider: str = "anthropic") -> None:
    """Patch the resonance LLM seam to refuse the way an empty account does."""

    async def _refuse(
        prompt: str, history: object, *, system_prompt: object, api_key: object
    ) -> None:
        del prompt, history, system_prompt, api_key
        raise botmason_service.LLMCreditExhaustedError(_PROVIDER_PROSE, provider=provider)

    monkeypatch.setattr(marginalia_service, "generate_response", _refuse)


async def _assert_nothing_was_charged(
    db_session: AsyncSession, email: str, *, server_paid: bool
) -> None:
    """No note landed and any server-paid monthly deduction was refunded.

    A server-key failure leaves its spend and compensating reversal side by
    side. A caller-key failure never touches the wallet, so its honest audit is
    empty. The leading rollback discards anything merely flushed on the shared
    test session, so only committed (durable) state can satisfy this.
    """
    await db_session.rollback()
    rows = (await db_session.execute(select(func.count()).select_from(Marginalia))).scalar_one()
    assert rows == 0
    user = (await db_session.execute(select(User).where(col(User.email) == email))).scalar_one()
    assert user.monthly_messages_used == 0
    expected = [REASON_SPEND_MONTHLY, REASON_REFUND_FAILED_RESONANCE] if server_paid else []
    assert await _audit_reasons(db_session, email) == expected


@pytest.mark.asyncio
async def test_byok_credit_exhausted_is_402_not_502(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A caller's own spent key is a bill they can settle -- 402, not a gateway blip.

    The remedy differs by whose key failed, and 502 ``llm_provider_error`` says
    "give it a moment and tap retry" -- advice that can never work here.
    """
    _raise_credit_exhausted(monkeypatch)
    headers = await _signup(async_client, "byokdry")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(
        f"/journal/{entry_id}/resonance",
        headers={**headers, _BYOK_HEADER: _BYOK_KEY},
    )

    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED, resp.text
    assert resp.json()["detail"] == _CREDIT_EXHAUSTED_DETAIL
    await _assert_nothing_was_charged(db_session, "byokdry@example.com", server_paid=False)


@pytest.mark.asyncio
async def test_a_spent_balance_on_a_keyless_pass_is_never_an_operator_outage(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No server-key ``503`` is left: a spent balance is answered 402, refunded.

    In production a keyless pass reaches no vendor (ADR 0009 phase (a), #3067);
    only the armed test seam lets one raise here, and the retired
    ``llm_service_credit_exhausted`` code must not come back on it.
    """
    _raise_credit_exhausted(monkeypatch)
    headers = await _signup(async_client, "serverdry")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED, resp.text
    assert resp.json()["detail"] == _CREDIT_EXHAUSTED_DETAIL
    await _assert_nothing_was_charged(db_session, "serverdry@example.com", server_paid=True)


@pytest.mark.asyncio
async def test_credit_exhausted_response_carries_no_provider_internals(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The wire says which condition; it never says whose account or in whose words."""
    _raise_credit_exhausted(monkeypatch)
    headers = await _signup(async_client, "noleak_credit")
    entry_id = await _create_entry(async_client, headers)

    resp = await async_client.post(
        f"/journal/{entry_id}/resonance",
        headers={**headers, _BYOK_HEADER: _BYOK_KEY},
    )

    # Assert the classification first: without it a sanitised 500 would satisfy
    # every leak check below and the test would pass for the wrong reason.
    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED, resp.text
    body = resp.text
    assert "credit balance" not in body
    assert "Plans & Billing" not in body
    assert "Anthropic" not in body
    assert _BYOK_KEY not in body


@pytest.mark.asyncio
async def test_a_spent_balance_leaves_an_ids_only_operator_signal(
    async_client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A spent balance is logged once, naming the provider and nothing the writer wrote.

    It carries no key material and no word of the entry, matching the
    ids-and-counts discipline every other record on this path already keeps.
    """
    _raise_credit_exhausted(monkeypatch)
    headers = await _signup(async_client, "opsignal")
    entry_id = await _create_entry(async_client, headers)

    with caplog.at_level(logging.INFO):
        resp = await async_client.post(
            f"/journal/{entry_id}/resonance", headers={**headers, _BYOK_HEADER: _BYOK_KEY}
        )

    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED, resp.text
    exhausted = [
        record for record in caplog.records if record.getMessage() == _CREDIT_EXHAUSTED_DETAIL
    ]
    assert len(exhausted) == 1
    fields = exhausted[0].__dict__
    assert fields["provider"] == "anthropic"
    assert _BODY not in str(fields)
    assert _BYOK_KEY not in str(fields)


# ---------------------------------------------------------------------------
# The corpus-invitation counter (#2407): completed passes, and only those
# ---------------------------------------------------------------------------


async def _completed_passes(db_session: AsyncSession, email: str) -> int | None:
    """The persisted pass count for ``email``'s account, or ``None`` when it has no row."""
    user = (await db_session.execute(select(User).where(col(User.email) == email))).scalar_one()
    passes: int | None = (
        await db_session.execute(
            select(col(CorpusInvitationState.completed_passes))
            .where(col(CorpusInvitationState.user_id) == user.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    return passes


class TestACompletedPassIsCounted:
    """The moment the owner ruling names is a *completed* pass, so only a 200 counts.

    The count is what the invitation's cooldown runs on. Counting a pass the
    writer never received -- a refunded failure, a wallet refusal, a reflection
    withheld for an intimate entry -- would let the invitation arrive on the
    strength of nothing having happened.
    """

    @pytest.mark.asyncio
    async def test_a_pass_that_kept_notes_counts_once(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The ordinary happy path lands one count with the notes."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "n"})
        headers = await _signup(async_client, "counted_notes")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.OK
        assert await _completed_passes(db_session, "counted_notes@example.com") == 1

    @pytest.mark.asyncio
    async def test_a_refunded_no_notes_pass_still_counts(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Product choice (a): a 200 that kept nothing is still a pass the writer waited through."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "never in the entry", "note": "n"})
        headers = await _signup(async_client, "counted_empty")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.OK
        assert resp.json()["no_notes_message"] is not None
        assert await _completed_passes(db_session, "counted_empty@example.com") == 1

    @pytest.mark.asyncio
    async def test_two_passes_count_twice(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The increment is an increment, not a flag."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": "I walked by the river", "note": "n"})
        headers = await _signup(async_client, "counted_twice")
        entry_id = await _create_entry(async_client, headers)

        for _ in range(2):
            resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)
            assert resp.status_code == HTTPStatus.OK

        assert await _completed_passes(db_session, "counted_twice@example.com") == 2

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("zero_monthly_cap")
    async def test_a_wallet_refusal_is_not_a_pass(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """402: nothing ran, nothing is counted, and no row is provisioned."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": _BODY, "note": "n"})
        headers = await _signup(async_client, "uncounted_402")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED
        assert await _completed_passes(db_session, "uncounted_402@example.com") is None

    @pytest.mark.asyncio
    async def test_a_provider_failure_is_not_a_pass(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """502: the refunded failure leaves no count behind."""
        _raise_llm(monkeypatch)
        headers = await _signup(async_client, "uncounted_502")
        entry_id = await _create_entry(async_client, headers)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.BAD_GATEWAY
        await db_session.rollback()
        assert await _completed_passes(db_session, "uncounted_502@example.com") is None

    @pytest.mark.asyncio
    async def test_a_care_only_answer_is_not_a_pass(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A flagged entry whose reflection failed gets care, not a counted reflection."""
        _raise_llm(monkeypatch)
        headers = await _signup(async_client, "uncounted_care")
        entry_id = await _create_entry(async_client, headers, body=_DISTRESS_BODY)

        resp = await async_client.post(f"/journal/{entry_id}/resonance", headers=headers)

        assert resp.status_code == HTTPStatus.OK
        assert resp.json()["care"] is not None
        assert resp.json()["marginalia"] == []
        assert await _completed_passes(db_session, "uncounted_care@example.com") is None

    @pytest.mark.asyncio
    async def test_an_intimate_entry_is_not_a_pass(
        self, async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Product choice (d): the privacy floor returns before anything is counted."""
        _fake_llm(monkeypatch, {"kind": "theme", "quote": _BODY, "note": "n"})
        headers = await _signup(async_client, "uncounted_intimate")
        created = await async_client.post(
            "/journal/", json={"message": _BODY, "classification": "intimate"}, headers=headers
        )
        assert created.status_code == HTTPStatus.CREATED

        resp = await async_client.post(
            f"/journal/{created.json()['id']}/resonance", headers=headers
        )

        assert resp.status_code == HTTPStatus.OK
        assert resp.json()["private"] is True
        assert await _completed_passes(db_session, "uncounted_intimate@example.com") is None
