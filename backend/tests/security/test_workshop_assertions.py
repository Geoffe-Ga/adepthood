"""The note Habit Goblin presents proves one thing or nothing (ADR 0017, #4184).

Real ES256 signatures against keys served on a loopback port. Each refusal below
is a good note with one thing wrong with it.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec

from main import validate_workshop_assertions_config
from services import clerk_sessions
from services.clerk_sessions import CLERK_ISSUER_URL_ENV_VAR
from services.workshop_assertions import (
    ASSERTION_KEYS_PATH,
    WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR,
    NoteKeysUnavailableError,
    NoteRefusedError,
    habit_goblin_enabled,
    verify_habit_note,
)
from tests.support.account_service_stand_in import (
    KEYS_PATH,
    AccountServiceStandIn,
    running_account_service,
)

CLERK = "https://clerk.workshop.example"
ADA = "user_2workshopAda"


@pytest.fixture
def service(monkeypatch: pytest.MonkeyPatch) -> Iterator[AccountServiceStandIn]:
    """Both issuers configured, no key remembered."""
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, CLERK)
    clerk_sessions.forget_signing_keys()
    with running_account_service(CLERK) as running:
        monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, running.issuer)
        yield running
    clerk_sessions.forget_signing_keys()


@pytest.mark.asyncio
async def test_a_good_note_names_the_person_and_what_they_approved(
    service: AccountServiceStandIn,
) -> None:
    """The happy path, and the key set is fetched once for two notes."""
    both = await verify_habit_note(service.note(ADA))
    assert (both.clerk_user_id, both.scopes) == (ADA, frozenset({"habit:read", "habit:write"}))

    reading = await verify_habit_note(service.note(ADA, scope="habit:read mood:read"))
    assert reading.scopes == {"habit:read"}
    assert service.key_fetches == 1
    assert ASSERTION_KEYS_PATH == KEYS_PATH


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "wrong",
    [
        {"iss": "https://auth.elsewhere.example"},
        {"aud": "adepthood:journal"},
        {"aud": ["adepthood:habits", "somewhere-else"]},
        {"azp": "mood-goblin"},
        {"idp": "https://clerk.elsewhere.example"},
        {"sub": "not-a-clerk-user"},
        {"scope": "mood:read"},
        {"scope": ""},
        {"exp": timedelta(minutes=-5), "iat": timedelta(minutes=-6)},
        {"iat": timedelta(minutes=5), "exp": timedelta(minutes=6)},
        {"exp": timedelta(hours=1)},
        {"exp": None},
        {"iat": None},
        {"sub": None},
        {"scope": None},
        {"idp": None},
        {"azp": None},
        {"aud": None},
    ],
    ids=lambda wrong: "-".join(f"{name}-{type(value).__name__}" for name, value in wrong.items()),
)
async def test_one_wrong_claim_is_enough_to_refuse(
    service: AccountServiceStandIn, wrong: dict[str, Any]
) -> None:
    """Every claim is checked, and a missing one is a wrong one.

    Times are written as distances from now and worked out here: a clock read at
    import goes stale while the rest of the suite runs, and a note "issued in the
    future" stops being one.
    """
    now = datetime.now(UTC)
    claims: dict[str, Any] = {
        name: now + value if isinstance(value, timedelta) else value
        for name, value in wrong.items()
    }
    with pytest.raises(NoteRefusedError):
        await verify_habit_note(service.note(ADA, **claims))


@pytest.mark.asyncio
async def test_only_the_account_services_own_signature_counts(
    service: AccountServiceStandIn,
) -> None:
    """A forger who copies everything, the key id included, is refused."""
    claims = jwt.decode(service.note(ADA), options={"verify_signature": False})
    header = {"kid": service.kid, "typ": "workshop-assertion+jwt"}
    forged = jwt.encode(
        claims, ec.generate_private_key(ec.SECP256R1()), algorithm="ES256", headers=header
    )
    unsigned = jwt.encode(claims, "", algorithm="none", headers=header)
    shared = jwt.encode(claims, "k" * 32, algorithm="HS256", headers=header)
    for note in (forged, unsigned, shared, "not a token", "", "a" * 5000):
        with pytest.raises(NoteRefusedError):
            await verify_habit_note(note)


@pytest.mark.asyncio
@pytest.mark.parametrize("headers", [{"typ": "JWT"}, {"typ": "at+jwt"}, {"kid": "unknown"}])
async def test_another_kind_of_token_from_the_same_signer_is_refused(
    service: AccountServiceStandIn, headers: dict[str, str]
) -> None:
    """The header says what a token is for, so nothing else it signs can pass for a note."""
    with pytest.raises(NoteRefusedError):
        await verify_habit_note(service.note(ADA, headers=headers))


@pytest.mark.asyncio
async def test_keys_that_cannot_be_read_are_not_a_refusal(service: AccountServiceStandIn) -> None:
    """The person did nothing wrong, so the answer differs from a bad note's."""
    service.broken = True
    with pytest.raises(NoteKeysUnavailableError):
        await verify_habit_note(service.note(ADA))


@pytest.mark.asyncio
async def test_a_new_key_is_picked_up_after_the_cooldown(
    service: AccountServiceStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If the account service loses its key and makes another, notes work again by themselves."""
    now = 1000.0
    monkeypatch.setattr(clerk_sessions, "monotonic", lambda: now)
    await verify_habit_note(service.note(ADA))
    service.replace_key()
    with pytest.raises(NoteRefusedError):
        await verify_habit_note(service.note(ADA))
    now += clerk_sessions.KEY_REFETCH_COOLDOWN_SECONDS
    assert (await verify_habit_note(service.note(ADA))).clerk_user_id == ADA


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "missing", [WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, CLERK_ISSUER_URL_ENV_VAR]
)
async def test_off_unless_both_issuers_are_configured(
    service: AccountServiceStandIn, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    """With either unset nothing is trusted."""
    assert habit_goblin_enabled()
    note = service.note(ADA)
    monkeypatch.delenv(missing)
    assert not habit_goblin_enabled()
    with pytest.raises(NoteRefusedError):
        await verify_habit_note(note)


def test_the_stand_in_is_never_trusted_in_front_of_people(
    service: AccountServiceStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A plain-http issuer counts only in an explicit test lane."""
    del service
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "production")
    assert not habit_goblin_enabled()


def test_a_deployed_boot_refuses_the_stand_in(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pointing a deployment at a loopback account service never goes live."""
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "production")
    monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, "http://127.0.0.1:4100")
    with pytest.raises(RuntimeError, match=WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR):
        validate_workshop_assertions_config()


@pytest.mark.parametrize("value", ["https://auth.workshop.example/", "auth.workshop.example"])
def test_a_typo_leaves_it_off_with_one_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, value: str
) -> None:
    """Nobody's sign-in rests on it, so a typo does not take the app down."""
    monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, value)
    with caplog.at_level(logging.WARNING):
        validate_workshop_assertions_config()
    assert caplog.text.count("workshop_assertion_issuer_unusable") == 1
    assert value not in caplog.text


def test_unset_or_good_it_boots_without_a_word(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The control for the two above."""
    monkeypatch.setenv("RAILWAY_ENVIRONMENT_NAME", "production")
    with caplog.at_level(logging.WARNING):
        for value in ("", "https://auth.workshop.example"):
            monkeypatch.setenv(WORKSHOP_ASSERTION_ISSUER_URL_ENV_VAR, value)
            validate_workshop_assertions_config()
    assert caplog.records == []


@pytest.mark.asyncio
async def test_a_refusal_logs_why_and_never_the_note(
    service: AccountServiceStandIn, caplog: pytest.LogCaptureFixture
) -> None:
    """The operator learns the reason; the note and the person stay out of the log."""
    note = service.note(ADA, azp="mood-goblin")
    with caplog.at_level(logging.INFO), pytest.raises(NoteRefusedError):
        await verify_habit_note(note)
    (record,) = [r for r in caplog.records if r.message == "habit_note_refused"]
    assert record.__dict__["reason"] == "other_party"
    everything = " ".join(str(r.__dict__) for r in caplog.records)
    assert note not in everything
    assert ADA not in everything
