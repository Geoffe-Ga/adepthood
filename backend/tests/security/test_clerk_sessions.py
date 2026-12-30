"""What Adepthood accepts as a Workshop (Clerk) session, and everything it refuses (#4056).

Each refusal is driven by a token that is right in every way but one, so a
check that stopped running turns exactly its own case green-to-red. The keys
come from ``tests.support.clerk_stand_in``: real RSA signatures and a real key
document on a loopback port, and no request to Clerk.
"""

from __future__ import annotations

import base64
import json
import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt
import pytest

from main import validate_clerk_sessions_config
from services import clerk_sessions, journal_encryption
from services.clerk_sessions import (
    CLERK_ISSUER_URL_ENV_VAR,
    CLERK_PERMITTED_ORIGINS_ENV_VAR,
    ClerkRefusal,
    ClerkSessionError,
    verify_clerk_session,
)
from services.runtime_lane import in_explicit_test_lane
from tests.support.clerk_stand_in import (
    ClerkStandIn,
    ClerkStandInRefusedError,
    SigningKey,
    native_claims,
    running_stand_in,
)

USER_ID = "user_2workshopPerson"
OUR_ORIGIN = "https://app.adepthood.example"
OTHER_WORKSHOP_ORIGIN = "https://warmly.geoffe-gallinger.example"
HTTPS_ISSUER = "https://clerk.workshop.example"

DEPLOYED_ENVIRONMENTS = [
    {"ENV": "production"},
    {"ENV": "Production "},
    {"ENV": "staging"},
    {},
    {"RAILWAY_ENVIRONMENT_NAME": "production"},
    {"ENV": "development", "RAILWAY_ENVIRONMENT_NAME": "production"},
    {"ENV": "e2e", "RAILWAY_PROJECT_ID": "some-project"},
    {"ENV": "development", "RAILWAY_PUBLIC_DOMAIN": "api.example"},
]
TEST_LANES = [{"ENV": "development"}, {"ENV": "e2e"}, {"ENV": " E2E "}]


def _set_environment(monkeypatch: pytest.MonkeyPatch, env: dict[str, str]) -> None:
    """Exactly ``env`` for ``ENV`` and the platform variables, everything else unset."""
    for name in journal_encryption.PRODUCTION_SIGNAL_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)


@pytest.fixture(autouse=True)
def _fresh_verifier(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """No issuer configured, a test lane, and no keys remembered from another test."""
    _set_environment(monkeypatch, {"ENV": "development"})
    monkeypatch.delenv(CLERK_ISSUER_URL_ENV_VAR, raising=False)
    monkeypatch.delenv(CLERK_PERMITTED_ORIGINS_ENV_VAR, raising=False)
    clerk_sessions.forget_signing_keys()
    yield
    clerk_sessions.forget_signing_keys()


@pytest.fixture
def workshop(monkeypatch: pytest.MonkeyPatch) -> Iterator[ClerkStandIn]:
    """A running stand-in that this process is configured to trust."""
    with running_stand_in() as stand_in:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, stand_in.issuer)
        monkeypatch.setenv(CLERK_PERMITTED_ORIGINS_ENV_VAR, OUR_ORIGIN)
        yield stand_in


async def _refusal(token: str) -> ClerkRefusal:
    """Verify ``token``, require a refusal, and return its kind."""
    with pytest.raises(ClerkSessionError) as raised:
        await verify_clerk_session(token)
    assert token not in str(raised.value)
    assert raised.value.__cause__ is None
    return raised.value.kind


# --- accepted -----------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_native_session_without_an_origin_is_accepted(workshop: ClerkStandIn) -> None:
    """Phase 0: a phone's session token has no ``azp``, so its absence refuses nobody."""
    session = await verify_clerk_session(workshop.session_token(USER_ID))

    assert session.user_id == USER_ID
    assert session.session_id == "sess_standin"
    assert abs(datetime.now(UTC) - session.issued_at) < timedelta(minutes=1)


@pytest.mark.asyncio
async def test_a_browser_session_from_our_own_origin_is_accepted(workshop: ClerkStandIn) -> None:
    """The web build's token carries ``azp`` and names an origin on the list."""
    token = workshop.session_token(USER_ID, azp=OUR_ORIGIN, sts="active", email_verified=True)

    assert (await verify_clerk_session(token)).user_id == USER_ID


@pytest.mark.asyncio
async def test_a_few_seconds_of_clock_skew_are_forgiven(workshop: ClerkStandIn) -> None:
    """A token two seconds past expiry, or two seconds early, is still current."""
    now = datetime.now(UTC)
    just_expired = workshop.session_token(USER_ID, exp=now - timedelta(seconds=2))
    slightly_early = workshop.session_token(USER_ID, nbf=now + timedelta(seconds=2))

    assert (await verify_clerk_session(just_expired)).user_id == USER_ID
    assert (await verify_clerk_session(slightly_early)).user_id == USER_ID


# --- refused: one wrong thing each --------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("claims", "kind"),
    [
        ({"iss": "https://clerk.elsewhere.example"}, ClerkRefusal.WRONG_ISSUER),
        ({"exp": datetime(2026, 1, 1, tzinfo=UTC)}, ClerkRefusal.EXPIRED),
        ({"nbf": datetime(2099, 1, 1, tzinfo=UTC)}, ClerkRefusal.NOT_YET_VALID),
        ({"azp": OTHER_WORKSHOP_ORIGIN}, ClerkRefusal.WRONG_ORIGIN),
        ({"azp": f"{OUR_ORIGIN}.evil.example"}, ClerkRefusal.WRONG_ORIGIN),
        ({"azp": None}, ClerkRefusal.WRONG_ORIGIN),
        ({"azp": [OUR_ORIGIN]}, ClerkRefusal.WRONG_ORIGIN),
        ({"sts": "pending"}, ClerkRefusal.NOT_SIGNED_IN),
        ({"email_verified": False}, ClerkRefusal.NOT_SIGNED_IN),
        ({"email_verified": "true"}, ClerkRefusal.NOT_SIGNED_IN),
        ({"act": {"sub": "user_operator"}}, ClerkRefusal.IMPERSONATED),
        ({"sub": "42"}, ClerkRefusal.NOT_A_SESSION),
        ({"sub": "user_"}, ClerkRefusal.NOT_A_SESSION),
        ({"sub": f"user_{'a' * 300}"}, ClerkRefusal.NOT_A_SESSION),
        ({"sid": "not-a-session-id"}, ClerkRefusal.NOT_A_SESSION),
        ({"aud": "an-oauth-client"}, ClerkRefusal.NOT_A_SESSION),
        ({"client_id": "an-oauth-client"}, ClerkRefusal.NOT_A_SESSION),
        ({"scope": "openid profile"}, ClerkRefusal.NOT_A_SESSION),
    ],
)
async def test_each_wrong_claim_is_refused(
    workshop: ClerkStandIn, claims: dict[str, Any], kind: ClerkRefusal
) -> None:
    """A correctly signed token with one wrong claim is refused for that claim."""
    assert await _refusal(workshop.session_token(USER_ID, **claims)) is kind


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["iss", "sub", "sid", "exp", "nbf", "iat"])
async def test_a_token_missing_a_claim_every_session_has_is_refused(
    workshop: ClerkStandIn, missing: str
) -> None:
    """``sid`` matters most: Clerk signs OAuth tokens with the same keys and no ``sid``."""
    claims = native_claims(workshop.issuer, USER_ID)
    del claims[missing]
    expected = ClerkRefusal.WRONG_ISSUER if missing == "iss" else ClerkRefusal.NOT_A_SESSION

    assert await _refusal(workshop.key.sign(claims)) is expected


@pytest.mark.asyncio
async def test_an_oauth_access_token_header_is_refused(workshop: ClerkStandIn) -> None:
    """``at+jwt`` marks a token some other app was given to act for the person."""
    token = workshop.key.sign(native_claims(workshop.issuer, USER_ID), headers={"typ": "at+jwt"})

    assert await _refusal(token) is ClerkRefusal.NOT_A_SESSION


@pytest.mark.asyncio
async def test_a_wrong_key_under_a_published_id_is_refused(workshop: ClerkStandIn) -> None:
    """Naming a published key id does not help a token that key never signed."""
    forged = SigningKey("forger").sign(
        native_claims(workshop.issuer, USER_ID), kid=workshop.key.kid
    )

    assert await _refusal(forged) is ClerkRefusal.BAD_SIGNATURE


@pytest.mark.asyncio
async def test_a_key_the_issuer_never_published_is_refused(workshop: ClerkStandIn) -> None:
    """A key id outside the published set has nothing to verify against."""
    forged = SigningKey("unpublished").sign(native_claims(workshop.issuer, USER_ID))

    assert await _refusal(forged) is ClerkRefusal.UNKNOWN_KEY


def _segment(part: dict[str, Any]) -> str:
    return base64.urlsafe_b64encode(json.dumps(part).encode()).rstrip(b"=").decode()


@pytest.mark.asyncio
async def test_only_rs256_is_ever_verified(workshop: ClerkStandIn) -> None:
    """The algorithm is ours to choose: ``none`` and HS256 stop before any key is read."""
    claims = native_claims(workshop.issuer, USER_ID)
    stamped = {k: int(v.timestamp()) if isinstance(v, datetime) else v for k, v in claims.items()}
    unsigned = f"{_segment({'alg': 'none', 'kid': workshop.key.kid})}.{_segment(stamped)}."
    symmetric = jwt.encode(claims, "x" * 32, algorithm="HS256", headers={"kid": workshop.key.kid})

    assert await _refusal(unsigned) is ClerkRefusal.WRONG_ALGORITHM
    assert await _refusal(symmetric) is ClerkRefusal.WRONG_ALGORITHM
    assert workshop.key_fetches == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["", "not-a-token", "a.b.c", "é.é.é", "x" * 5000])
async def test_text_that_is_not_a_token_is_refused_without_a_key_fetch(
    workshop: ClerkStandIn, token: str
) -> None:
    """Junk costs no request to the issuer."""
    with pytest.raises(ClerkSessionError) as raised:
        await verify_clerk_session(token)

    assert raised.value.kind is ClerkRefusal.MALFORMED
    assert workshop.key_fetches == 0


@pytest.mark.asyncio
async def test_no_browser_token_passes_until_an_origin_is_permitted(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An empty origin list means none, never any."""
    monkeypatch.delenv(CLERK_PERMITTED_ORIGINS_ENV_VAR)

    token = workshop.session_token(USER_ID, azp=OUR_ORIGIN)

    assert await _refusal(token) is ClerkRefusal.WRONG_ORIGIN


# --- off unless configured ----------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("value", [None, "", "   "])
async def test_with_no_issuer_nothing_is_accepted(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch, value: str | None
) -> None:
    """Unset or blank, the verifier is off and asks nobody for keys."""
    token = workshop.session_token(USER_ID)
    if value is None:
        monkeypatch.delenv(CLERK_ISSUER_URL_ENV_VAR)
    else:
        monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, value)

    assert await _refusal(token) is ClerkRefusal.NOT_CONFIGURED
    assert clerk_sessions.clerk_sessions_enabled() is False
    assert workshop.key_fetches == 0


@pytest.mark.parametrize(
    "value",
    [
        "clerk.workshop.example",
        "ftp://clerk.workshop.example",
        f"{HTTPS_ISSUER}/",
        f"{HTTPS_ISSUER}/path",
        f"{HTTPS_ISSUER}?a=1",
        f"{HTTPS_ISSUER}#a",
        "https://person:secret@clerk.workshop.example",  # pragma: allowlist secret
        "https://",
        "https://[broken",
    ],
)
def test_an_unusable_issuer_leaves_the_feature_off_and_says_so_without_the_value(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, value: str
) -> None:
    """A typo never stops today's sign-in: the boot goes on, warns, and stays off."""
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, value)

    with caplog.at_level(logging.WARNING):
        validate_clerk_sessions_config()

    assert clerk_sessions.clerk_sessions_enabled() is False
    assert "clerk_issuer_unusable" in caplog.text
    assert value not in caplog.text


@pytest.mark.parametrize("env", DEPLOYED_ENVIRONMENTS)
def test_a_real_issuer_works_everywhere_it_is_configured(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, env: dict[str, str]
) -> None:
    """An ``https`` issuer needs no test lane, and a good one is not warned about."""
    _set_environment(monkeypatch, env)
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, HTTPS_ISSUER)

    with caplog.at_level(logging.WARNING):
        validate_clerk_sessions_config()

    assert clerk_sessions.clerk_sessions_enabled() is True
    assert caplog.records == []


# --- the stand-in never fronts real people ------------------------------------


@pytest.mark.parametrize("env", DEPLOYED_ENVIRONMENTS)
def test_the_stand_in_refuses_to_start_when_deployed(
    monkeypatch: pytest.MonkeyPatch, env: dict[str, str]
) -> None:
    """Production, staging, a preview, or a host that cannot say which: all refuse."""
    _set_environment(monkeypatch, env)

    assert in_explicit_test_lane() is False
    with pytest.raises(ClerkStandInRefusedError):
        ClerkStandIn().start()


@pytest.mark.parametrize("env", DEPLOYED_ENVIRONMENTS)
def test_a_deployed_boot_refuses_a_stand_in_issuer(
    monkeypatch: pytest.MonkeyPatch, env: dict[str, str]
) -> None:
    """Pointing a deployment at a loopback issuer never goes live."""
    _set_environment(monkeypatch, env)
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, "http://127.0.0.1:4100")

    with pytest.raises(RuntimeError, match=CLERK_ISSUER_URL_ENV_VAR):
        validate_clerk_sessions_config()


@pytest.mark.asyncio
@pytest.mark.parametrize("env", DEPLOYED_ENVIRONMENTS)
async def test_a_deployed_process_refuses_the_stand_ins_tokens(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch, env: dict[str, str]
) -> None:
    """The second lock: even past the boot check, the verifier will not trust it."""
    _set_environment(monkeypatch, env)

    assert await _refusal(workshop.session_token(USER_ID)) is ClerkRefusal.NOT_CONFIGURED


@pytest.mark.parametrize("env", TEST_LANES)
def test_a_test_lane_may_use_the_stand_in(
    monkeypatch: pytest.MonkeyPatch, env: dict[str, str]
) -> None:
    """Control: named explicitly, a laptop and the end-to-end lane both may."""
    _set_environment(monkeypatch, env)
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, "http://127.0.0.1:4100")

    validate_clerk_sessions_config()

    assert clerk_sessions.clerk_sessions_enabled() is True


def test_a_test_lane_still_refuses_plain_http_to_another_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Plain ``http`` is for the loopback stand-in alone; keys fetched over it prove nothing."""
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, "http://clerk.workshop.example")

    assert clerk_sessions.clerk_sessions_enabled() is False


# --- keys: cached, refetched for a new one, and never on demand ---------------


class _Clock:
    """A monotonic clock a test moves by hand."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.now = 1000.0
        monkeypatch.setattr(clerk_sessions, "monotonic", lambda: self.now)


@pytest.mark.asyncio
async def test_keys_are_fetched_once_and_reused(workshop: ClerkStandIn) -> None:
    """The second session costs no request."""
    for _ in range(3):
        await verify_clerk_session(workshop.session_token(USER_ID))

    assert workshop.key_fetches == 1


@pytest.mark.asyncio
async def test_a_rotated_key_is_picked_up_after_the_cooldown(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unknown key id refetches, but at most once every thirty seconds."""
    clock = _Clock(monkeypatch)
    await verify_clerk_session(workshop.session_token(USER_ID))
    workshop.rotate()
    token = workshop.session_token(USER_ID)

    clock.now += clerk_sessions.KEY_REFETCH_COOLDOWN_SECONDS - 1
    assert await _refusal(token) is ClerkRefusal.UNKNOWN_KEY
    assert workshop.key_fetches == 1

    clock.now += 1
    assert (await verify_clerk_session(token)).user_id == USER_ID
    assert workshop.key_fetches == 2


@pytest.mark.asyncio
async def test_a_key_the_issuer_withdrew_stops_working_within_the_cache_lifetime(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cached key is not trusted for the life of the process."""
    clock = _Clock(monkeypatch)
    withdrawn = workshop.key
    token = workshop.session_token(USER_ID)
    await verify_clerk_session(token)
    workshop.rotate()
    workshop.published.remove(withdrawn)

    clock.now += clerk_sessions.KEY_CACHE_SECONDS

    assert await _refusal(token) is ClerkRefusal.UNKNOWN_KEY


@pytest.mark.asyncio
@pytest.mark.parametrize("answer", [b"<html>busy</html>", b"\xff\xfe", b"[]", b'{"keys": []}'])
async def test_an_unreadable_key_document_is_a_refusal_not_a_crash(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch, answer: bytes
) -> None:
    """Whatever the key address says, the caller sees one kind of error, and it recovers."""
    clock = _Clock(monkeypatch)
    workshop.key_answer = answer
    token = workshop.session_token(USER_ID)

    assert await _refusal(token) is ClerkRefusal.KEYS_UNAVAILABLE
    assert await _refusal(token) is ClerkRefusal.KEYS_UNAVAILABLE
    assert workshop.key_fetches == 1

    workshop.key_answer = None
    clock.now += clerk_sessions.KEY_REFETCH_COOLDOWN_SECONDS
    assert (await verify_clerk_session(token)).user_id == USER_ID


@pytest.mark.asyncio
async def test_an_unreachable_issuer_is_asked_once_per_cooldown(
    workshop: ClerkStandIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """While the issuer is down, a stream of tokens cannot become a stream of dials."""
    clock = _Clock(monkeypatch)
    token = workshop.session_token(USER_ID)
    attempts: list[str] = []

    def _down(issuer: str) -> dict[str, Any]:
        attempts.append(issuer)
        raise jwt.PyJWKClientError

    monkeypatch.setattr(clerk_sessions, "_fetch_key_document", _down)
    assert await _refusal(token) is ClerkRefusal.KEYS_UNAVAILABLE
    assert await _refusal(token) is ClerkRefusal.KEYS_UNAVAILABLE
    assert attempts == [f"{workshop.issuer}/.well-known/jwks.json"]

    monkeypatch.undo()
    monkeypatch.setenv("ENV", "development")
    monkeypatch.setenv(CLERK_ISSUER_URL_ENV_VAR, workshop.issuer)
    clock = _Clock(monkeypatch)
    clock.now += clerk_sessions.KEY_REFETCH_COOLDOWN_SECONDS
    assert (await verify_clerk_session(token)).user_id == USER_ID


# --- logs ---------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_refusal_logs_its_kind_and_never_the_token(
    workshop: ClerkStandIn, caplog: pytest.LogCaptureFixture
) -> None:
    """The kind is for the operator; the token is a credential and stays out."""
    token = workshop.session_token(USER_ID, azp=OTHER_WORKSHOP_ORIGIN)

    with caplog.at_level(logging.DEBUG):
        await _refusal(token)

    records = [r for r in caplog.records if r.getMessage() == "clerk_session_refused"]
    assert [getattr(r, "reason", None) for r in records] == [ClerkRefusal.WRONG_ORIGIN.value]
    everything = " ".join(str(record.__dict__) for record in caplog.records)
    for part in (*token.split("."), USER_ID, OTHER_WORKSHOP_ORIGIN):
        assert part not in everything
