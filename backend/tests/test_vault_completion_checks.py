"""A vault-bound writer's entry is checked for completed habits by their own vault (#4159).

Before #4159 a writer with a vault was never offered a check-off at all: the app
provider may not read their writing (#3061) and no vault could be asked. These
tests drive both routes that detect with a scripted vault, and pin that:

* a hit becomes the same offer, with the same amount, an app provider's would;
* a vault that cannot check -- older, away, refusing, slow, or kept from a model
  by its care guard -- is ``checked: false``, never "you did none of these", and
  never costs the pass its notes;
* nothing is asked of the app provider in any of it;
* the writer's key rides the check as it rides a reflection, and an answer it did
  not pay for is not kept.

The wire itself is ``test_creek_contract_0_66_completion_checks.py``, and the
destinations are ``security/test_ai_boundary_network_matrix.py``.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import date
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, Final, cast

import pytest
from sqlalchemy import func, select
from sqlmodel import col

from dependencies.creek_vault import get_creek_vault_client, get_reflection_boundary
from domain.creek_vault import (
    CreekVaultClient,
    CreekVaultUnavailableError,
    VaultKeyProvider,
    VaultProviderKey,
    VaultReflection,
    VaultReflectionNote,
    VaultReflectionStatus,
    VaultTierCeiling,
)
from domain.detection import DetectionCandidate
from domain.vault_completions import VaultCompletionCheck, VaultCompletionCheckRequest
from main import app
from models.completion_suggestion import CompletionSuggestion
from models.goal import Goal
from models.habit import Habit
from models.user import User
from routers import journal as journal_router
from routers.journal import _PASS_CHECK_BY_SECONDS
from services import marginalia as marginalia_service
from services.creek_vault_completions import VaultDetectionLLM, vault_detection_llm
from services.creek_vault_relay import forwarded_key_vendor, forwarding_provider_key
from services.marginalia import vault_receipt
from services.reflection_boundary import (
    ReflectionBoundary,
    VaultSourceUnavailableError,
    VaultSourceUnavailableReason,
)
from tests.provider_transport import OPENAI_KEY
from tests.support.reflecting_vault import ReflectingVaultClient

if TYPE_CHECKING:
    from httpx import AsyncClient, Response
    from sqlalchemy.ext.asyncio import AsyncSession

_PASSWORD: Final = "correct-horse-battery-staple-1"  # pragma: allowlist secret
_BODY: Final = "Washed my face and did the whole routine. I drank 64 oz of water today."
_NOTE_QUOTE: Final = "did the whole routine"
_VAULT_NOTE: Final = "The vault reads: small care, kept."
_WATER_QUOTE: Final = "I drank 64 oz of water today"
_OUNCES: Final = 64
_WATER_HIT: Final[dict[str, object]] = {
    "index": 0,
    "quote": _WATER_QUOTE,
    "amount": _OUNCES,
    "unit": "ounces",
    "when": "today",
}
_BYOK_HEADER: Final = "X-LLM-API-Key"
_OPENAI: Final = VaultProviderKey(provider=VaultKeyProvider.OPENAI, _secret=OPENAI_KEY)
_WATER: Final = DetectionCandidate(
    index=0, target_type="habit", target_id=7, name="Water", target_unit="oz"
)
_PERSONAL: Final = "personal"
_INTIMATE: Final = "intimate"


def _checked(*hits: dict[str, object], source: str | None = None) -> VaultCompletionCheck:
    """An answer a model gave."""
    return VaultCompletionCheck(checked=True, hits=hits, inference_source=source)


class CheckingVaultClient(ReflectingVaultClient):
    """A reflecting vault that also answers completion checks, as 0.66 does."""

    def __init__(
        self,
        answer: VaultCompletionCheck | Exception,
        *,
        offered: bool = True,
        reflect_error: Exception | None = None,
    ) -> None:
        """Script one answer, or failure, for every check."""
        super().__init__(
            reflect_result=VaultReflection(
                status=VaultReflectionStatus.OK,
                notes=(VaultReflectionNote(kind="theme", quote=_NOTE_QUOTE, note=_VAULT_NOTE),),
                essay=None,
                essay_grounded=False,
                routed_tier=VaultTierCeiling.PERSONAL,
            ),
            reflect_error=reflect_error,
        )
        self._answer = answer
        self._offered = offered
        self.checks: list[VaultCompletionCheckRequest] = []
        self.vendors: list[VaultKeyProvider | None] = []

    def offers_completion_checks(self) -> bool:
        """Whether this vault was scripted to offer the check."""
        return self._offered

    async def check_completions(
        self, request: VaultCompletionCheckRequest, /
    ) -> VaultCompletionCheck:
        """Record the check and whose key was on it, then answer as scripted."""
        self.checks.append(request)
        self.vendors.append(forwarded_key_vendor())
        if isinstance(self._answer, Exception):
            raise self._answer
        return self._answer


@pytest.fixture(autouse=True)
def _no_app_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    """Any app-provider dial for these vault-bound writers is a failure."""

    async def _refuse(*_args: object, **_kwargs: object) -> object:
        msg = "a vault-bound entry was sent to the app provider"
        raise AssertionError(msg)

    monkeypatch.setattr(marginalia_service, "generate_response", _refuse)


@dataclass(frozen=True)
class _Writer:
    """A vault-bound writer who tracks water in ounces, and one saved entry."""

    client: AsyncClient
    headers: dict[str, str]
    entry_id: int
    user_id: int

    async def read(self, **headers: str) -> dict[str, Any]:
        """Ask for the entry's reflection."""
        resp = await self.client.post(
            f"/journal/{self.entry_id}/resonance", headers=self.headers | headers
        )
        assert resp.status_code == HTTPStatus.OK, resp.text
        return cast("dict[str, Any]", resp.json())

    async def ask(self, **headers: str) -> Response:
        """Ask for the entry's completion check on its own."""
        return await self.client.post(
            f"/journal/{self.entry_id}/suggestions/detect", headers=self.headers | headers
        )


async def _track_water(session: AsyncSession, user_id: int) -> None:
    """A water habit counted in ounces."""
    habit = Habit(
        name="Water",
        icon="💧",
        start_date=date(2025, 1, 1),
        energy_cost=1,
        energy_return=2,
        user_id=user_id,
    )
    session.add(habit)
    await session.flush()
    session.add(
        Goal(
            habit_id=habit.id,
            title="clear",
            tier="clear",
            target=64.0,
            target_unit="oz",
            frequency=1.0,
            frequency_unit="per_day",
            is_additive=True,
        )
    )
    await session.commit()


async def _writer(
    client: AsyncClient,
    session: AsyncSession,
    vault: CheckingVaultClient,
    *,
    classification: str = _PERSONAL,
    tracks: bool = True,
) -> _Writer:
    """Sign up a writer bound to ``vault``, with one entry."""
    app.dependency_overrides[get_creek_vault_client] = lambda: vault
    app.dependency_overrides[get_reflection_boundary] = lambda: ReflectionBoundary.VAULT_BOUND
    email = "vault_checks@example.com"
    signup = await client.post("/auth/signup", json={"email": email, "password": _PASSWORD})
    headers = {"Authorization": f"Bearer {signup.json()['token']}"}
    user = (await session.execute(select(User).where(col(User.email) == email))).scalar_one()
    assert user.id is not None
    if tracks:
        await _track_water(session, user.id)
    entry = await client.post(
        "/journal/", json={"message": _BODY, "classification": classification}, headers=headers
    )
    assert entry.status_code == HTTPStatus.CREATED, entry.text
    return _Writer(client, headers, int(entry.json()["id"]), user.id)


async def _offers(session: AsyncSession) -> int:
    """How many check-off offers are stored."""
    counted = await session.execute(select(func.count()).select_from(CompletionSuggestion))
    return int(counted.scalar_one())


async def _empty_wallet(session: AsyncSession, writer: _Writer) -> None:
    """Spend every unit in both wallet buckets, so only a key can pay."""
    user = await session.get(User, writer.user_id)
    assert user is not None
    user.offering_balance = 0
    user.monthly_messages_used = 10_000
    session.add(user)
    await session.commit()


# --- a hit is offered -------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_reflection_offers_the_habit_the_vault_found(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The reported case: "64 oz of water" is offered against Water, for 64 oz, once."""
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault)

    body = await writer.read()

    assert [note["note"] for note in body["marginalia"]] == [_VAULT_NOTE]
    (offer,) = body["suggestions"]
    assert offer["label"] == _WATER_QUOTE
    assert offer["target_type"] == "habit"
    assert offer["completed_units"] == _OUNCES
    assert body["provenance"]["detection"]["source"] == "creek_vault"
    assert body["provenance"]["detection_checked"] is True
    (check,) = vault.checks
    assert check.body == _BODY
    assert check.tier_ceiling is VaultTierCeiling.PERSONAL
    assert [(c.name, c.target_unit) for c in check.candidates] == [("Water", "oz")]


@pytest.mark.asyncio
async def test_a_check_on_its_own_offers_it_too_and_charges_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """The standalone route: the same offer, no reflection, no wallet unit, a whole call."""
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault)

    resp = await writer.ask()

    assert resp.status_code == HTTPStatus.OK
    assert resp.json()["checked"] is True
    assert [item["completed_units"] for item in resp.json()["items"]] == [_OUNCES]
    assert vault.reflect_calls == []
    assert vault.checks[0].deadline_seconds is None
    user = await db_session.get(User, writer.user_id)
    assert user is not None
    await db_session.refresh(user)
    assert user.monthly_messages_used == 0


@pytest.mark.asyncio
async def test_an_offer_the_vault_found_can_be_accepted(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """One tap logs it: the offer is an ordinary suggestion."""
    writer = await _writer(async_client, db_session, CheckingVaultClient(_checked(_WATER_HIT)))
    offer = (await writer.ask()).json()["items"][0]

    accepted = await async_client.post(
        f"/journal/suggestions/{offer['id']}/accept", headers=writer.headers
    )

    assert accepted.status_code == HTTPStatus.OK, accepted.text
    listed = await async_client.get(
        f"/journal/{writer.entry_id}/suggestions", headers=writer.headers
    )
    assert [item["status"] for item in listed.json()["items"]] == ["accepted"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "hit",
    [
        _WATER_HIT | {"quote": "I drank two litres"},
        _WATER_HIT | {"index": 5},
        {"index": 0},
    ],
    ids=["words-the-writer-never-wrote", "a-habit-never-sent", "no-quote"],
)
async def test_a_vault_cannot_offer_what_the_entry_does_not_say(
    async_client: AsyncClient, db_session: AsyncSession, hit: dict[str, object]
) -> None:
    """A vault's hit meets the same anchoring an app provider's does."""
    writer = await _writer(async_client, db_session, CheckingVaultClient(_checked(hit)))

    resp = await writer.ask()

    assert resp.json() == {"items": [], "checked": True}
    assert await _offers(db_session) == 0


# --- a vault that did not check is said to have not checked -------------------------

_FAILURES: Final = [
    pytest.param(VaultCompletionCheck(checked=False), True, id="kept-from-a-model"),
    pytest.param(CreekVaultUnavailableError("down"), True, id="failed"),
    pytest.param(_checked(_WATER_HIT), False, id="does-not-offer-it"),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("answer", "offered"), _FAILURES)
async def test_a_check_that_did_not_happen_never_costs_the_notes(
    async_client: AsyncClient,
    db_session: AsyncSession,
    answer: VaultCompletionCheck | Exception,
    offered: bool,
) -> None:
    """The writer keeps their reflection, and is told the check did not run."""
    writer = await _writer(async_client, db_session, CheckingVaultClient(answer, offered=offered))

    body = await writer.read()

    assert [note["note"] for note in body["marginalia"]] == [_VAULT_NOTE]
    assert body["suggestions"] == []
    assert body["provenance"]["detection_checked"] is False
    assert body["provenance"]["detection"]["source"] == ("creek_vault" if offered else "none")


@pytest.mark.asyncio
@pytest.mark.parametrize(("answer", "offered"), _FAILURES)
async def test_a_check_on_its_own_that_did_not_happen_says_so(
    async_client: AsyncClient,
    db_session: AsyncSession,
    answer: VaultCompletionCheck | Exception,
    offered: bool,
) -> None:
    """``checked: false``, so the app never says the writer did nothing."""
    writer = await _writer(async_client, db_session, CheckingVaultClient(answer, offered=offered))

    resp = await writer.ask()

    assert resp.status_code == HTTPStatus.OK
    assert resp.json() == {"items": [], "checked": False}
    assert await _offers(db_session) == 0


@pytest.mark.asyncio
async def test_a_pass_with_no_time_left_keeps_its_notes_and_asks_nothing_more(
    async_client: AsyncClient, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A slow reflection is never followed by a check the phone would not wait for."""
    monkeypatch.setattr(journal_router, "_PASS_CHECK_BY_SECONDS", 0.0)
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault)

    body = await writer.read()

    assert [note["note"] for note in body["marginalia"]] == [_VAULT_NOTE]
    assert body["provenance"]["detection_checked"] is False
    assert vault.checks == []


@pytest.mark.asyncio
async def test_a_check_inside_a_pass_gets_only_what_the_pass_has_left(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Bounded by the pass, not by a whole call of its own."""
    vault = CheckingVaultClient(_checked())
    writer = await _writer(async_client, db_session, vault)

    await writer.read()

    remaining = vault.checks[0].deadline_seconds
    assert remaining is not None
    assert 0 < remaining <= _PASS_CHECK_BY_SECONDS


# --- what never leaves --------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_intimate_entry_is_never_checked(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Neither the entry nor the names of the writer's habits reach the vault."""
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault, classification=_INTIMATE)

    resp = await writer.ask()
    await writer.read()

    assert resp.json() == {"items": [], "checked": False}
    assert vault.checks == []


@pytest.mark.asyncio
async def test_a_writer_who_tracks_nothing_sends_nothing(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """There is nothing to look for, so the entry stays here."""
    vault = CheckingVaultClient(_checked())
    writer = await _writer(async_client, db_session, vault, tracks=False)

    assert (await writer.ask()).json() == {"items": [], "checked": True}
    await writer.read()

    assert vault.checks == []


# --- whose key pays -----------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "offers"),
    [("request_key:openai", 1), ("local", 0), (None, 0)],
    ids=["the-key-paid", "another-route-paid", "no-receipt"],
)
async def test_an_offer_the_relayed_key_did_not_pay_for_is_not_kept(
    async_client: AsyncClient, db_session: AsyncSession, source: str | None, offers: int
) -> None:
    """With no credits, the key is what admits the check, so its receipt must say it paid."""
    vault = CheckingVaultClient(_checked(_WATER_HIT, source=source))
    vault.request_key_providers = frozenset({VaultKeyProvider.OPENAI})
    writer = await _writer(async_client, db_session, vault)
    await _empty_wallet(db_session, writer)

    resp = await writer.ask(**{_BYOK_HEADER: OPENAI_KEY})

    assert resp.status_code == HTTPStatus.OK, resp.text
    assert vault.vendors == [VaultKeyProvider.OPENAI]
    assert len(resp.json()["items"]) == offers
    assert resp.json()["checked"] is bool(offers)
    assert forwarded_key_vendor() is None


@pytest.mark.asyncio
async def test_a_check_nothing_could_pay_for_is_refused_before_the_vault_is_asked(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """No key and no credits is the same payer refusal an app-provider check gives."""
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault)
    await _empty_wallet(db_session, writer)

    resp = await writer.ask()

    assert resp.status_code == HTTPStatus.PAYMENT_REQUIRED, resp.text
    assert vault.checks == []


@pytest.mark.asyncio
async def test_a_vault_that_writes_only_with_a_key_is_not_asked_without_one(
    async_client: AsyncClient, db_session: AsyncSession
) -> None:
    """Nothing could answer, so nothing is sent."""
    vault = CheckingVaultClient(_checked(_WATER_HIT))
    writer = await _writer(async_client, db_session, vault)
    vault.keyless_inference = False

    resp = await writer.ask()

    assert resp.json() == {"items": [], "checked": False}
    assert vault.checks == []


# --- the source itself --------------------------------------------------------------


def _source(answer: VaultCompletionCheck | Exception) -> VaultDetectionLLM:
    """The vault source bound to one personal entry."""
    llm = vault_detection_llm(
        cast("CreekVaultClient", CheckingVaultClient(answer)),
        body=_BODY,
        classification=_PERSONAL,
        candidates=[_WATER, DetectionCandidate(1, "habit", 8, "  ")],
    )
    assert llm is not None
    return llm


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("answer", "reason"),
    [
        (CreekVaultUnavailableError("down"), VaultSourceUnavailableReason.VAULT_ERROR),
        (VaultCompletionCheck(checked=False), VaultSourceUnavailableReason.NO_ANSWER),
        (_checked(_WATER_HIT, source="local"), VaultSourceUnavailableReason.KEY_NOT_SPENT),
    ],
    ids=["failed", "not-checked", "key-not-spent"],
)
async def test_a_source_that_did_not_answer_names_why_and_nothing_else(
    answer: VaultCompletionCheck | Exception, reason: VaultSourceUnavailableReason
) -> None:
    """A closed word, with no cause attached that could quote the writer."""
    with forwarding_provider_key(_OPENAI), pytest.raises(VaultSourceUnavailableError) as refused:
        await _source(answer).complete("unused")

    assert refused.value.reason is reason
    assert refused.value.__cause__ is None


@pytest.mark.asyncio
async def test_a_paid_answer_names_the_key_and_an_empty_one_needs_none() -> None:
    """Hits carry the vendor that paid; a check that found nothing gave nothing away."""
    paid = _source(_checked(_WATER_HIT, source="request_key:openai"))
    empty = _source(_checked(source="local"))

    with forwarding_provider_key(_OPENAI):
        assert json.loads(await paid.complete("unused")) == {"hits": [_WATER_HIT]}
        assert json.loads(await empty.complete("unused")) == {"hits": []}

    assert paid.receipt == vault_receipt(VaultKeyProvider.OPENAI)
    assert empty.receipt == vault_receipt(None)


@pytest.mark.asyncio
async def test_a_habit_with_no_name_is_not_sent() -> None:
    """One blank name would have the vault refuse the whole check."""
    vault = CheckingVaultClient(_checked())
    llm = vault_detection_llm(
        cast("CreekVaultClient", vault),
        body=_BODY,
        classification=_PERSONAL,
        candidates=[DetectionCandidate(0, "habit", 8, "  "), _WATER],
    )
    assert llm is not None

    await llm.complete("unused")

    assert [candidate.name for candidate in vault.checks[0].candidates] == ["Water"]


@pytest.mark.parametrize("classification", [_INTIMATE, "unheard-of"])
def test_an_entry_with_no_vault_tier_has_no_source(classification: str) -> None:
    """Fails closed: a tier the vault may not be asked at is never asked."""
    llm = vault_detection_llm(
        cast("CreekVaultClient", CheckingVaultClient(_checked())),
        body=_BODY,
        classification=classification,
        candidates=[_WATER],
    )

    assert llm is None


def test_a_client_that_cannot_be_asked_has_no_source() -> None:
    """An adapter without the check, such as the stand-in for no vault, is never asked."""
    llm = vault_detection_llm(
        cast("CreekVaultClient", ReflectingVaultClient()),
        body=_BODY,
        classification=_PERSONAL,
        candidates=[_WATER],
    )

    assert llm is None
