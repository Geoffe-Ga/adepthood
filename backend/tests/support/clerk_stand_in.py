"""A local stand-in for the Workshop's Clerk instance, for test lanes only (ADR 0016).

No test here may reach Clerk, yet the verifier has to be tested against a real
signature, real published keys and a real issuer. This module is that issuer:
a key pair made in the process, a JWKS document served on a loopback port, and
tokens shaped the way phase 0 found Clerk's to be.

It is also the sign-in page and the code exchange that linking from Settings
goes through (#4058). Both follow Clerk's published OAuth documentation: a
public client, PKCE with S256, and a code that works once. Nobody has checked
them against a real Clerk instance.

It cannot stand in for Clerk in front of people, for two separate reasons:

* it lives under ``tests/``, which the production image never copies;
* :meth:`ClerkStandIn.start` refuses unless the process is explicitly a test
  lane, and the backend independently refuses the plain ``http`` issuer it
  serves everywhere else (``services.clerk_sessions``).
"""

from __future__ import annotations

import html
import json
import secrets
import threading
from base64 import urlsafe_b64encode
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Final
from urllib.parse import parse_qsl, urlencode, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from services.runtime_lane import in_explicit_test_lane

JWKS_PATH: Final = "/.well-known/jwks.json"
AUTHORIZE_PATH: Final = "/oauth/authorize"
TOKEN_PATH: Final = "/oauth/token"  # nosec B105 -- a path, not a credential
CLIENT_ID: Final = "standin-client"
RS256: Final = "RS256"
SESSION_LIFETIME: Final = timedelta(seconds=60)

_LOOPBACK: Final = "127.0.0.1"
_PERSON_COOKIE: Final = "standin_person"
_RSA_PUBLIC_EXPONENT: Final = 65537
_RSA_KEY_SIZE: Final = 2048
_REFUSAL: Final = "the Clerk stand-in issuer runs only in an explicit development or e2e lane"


class ClerkStandInRefusedError(RuntimeError):
    """The stand-in was asked to start somewhere that may be in front of people."""


class SigningKey:
    """One RSA key pair with the id its public half is published under."""

    def __init__(self, kid: str) -> None:
        """Generate a fresh pair; nothing is read from or written to disk."""
        self.kid = kid
        self._private = rsa.generate_private_key(
            public_exponent=_RSA_PUBLIC_EXPONENT, key_size=_RSA_KEY_SIZE
        )

    def sign(
        self,
        claims: Mapping[str, Any],
        *,
        kid: str | None = None,
        headers: Mapping[str, Any] | None = None,
    ) -> str:
        """Sign ``claims``, naming this key unless ``kid`` names another."""
        return jwt.encode(
            dict(claims),
            self._private,
            algorithm=RS256,
            headers={"kid": kid or self.kid, **(headers or {})},
        )

    def public_jwk(self) -> dict[str, Any]:
        """The published half, as an entry of a JWKS document."""
        jwk: dict[str, Any] = json.loads(
            jwt.algorithms.RSAAlgorithm.to_jwk(self._private.public_key())
        )
        return {**jwk, "kid": self.kid, "use": "sig", "alg": RS256}


def native_claims(issuer: str, user_id: str, now: datetime | None = None) -> dict[str, Any]:
    """The claims phase 0 read from a native session token: note there is no ``azp``."""
    issued = now or datetime.now(UTC)
    return {
        "iss": issuer,
        "sub": user_id,
        "sid": "sess_standin",
        "iat": issued,
        "nbf": issued - timedelta(seconds=5),
        "exp": issued + SESSION_LIFETIME,
    }


def s256(verifier: str) -> str:
    """The PKCE challenge for ``verifier`` (RFC 7636)."""
    return urlsafe_b64encode(sha256(verifier.encode()).digest()).rstrip(b"=").decode()


@dataclass(frozen=True)
class _IssuedCode:
    """What a one-time code was issued for. All of it must match to trade it."""

    user_id: str
    client_id: str
    redirect_uri: str
    challenge: str


class ClerkStandIn:
    """An issuer on a loopback port, with keys that tests can rotate."""

    def __init__(self) -> None:
        """Make the first key. The port is taken only by :meth:`start`."""
        self.key = SigningKey("standin-key-1")
        self.published = [self.key]
        self.key_fetches = 0
        #: Sent in place of the key document when set, as a broken edge might.
        self.key_answer: bytes | None = None
        #: Every form posted to the token endpoint, oldest first.
        self.trades: list[dict[str, str]] = []
        #: Added to, or put in place of, the identity token's own claims.
        self.identity_claims: dict[str, Any] = {}
        #: Sent in place of a good token answer when set, as (status, body).
        self.token_answer: tuple[HTTPStatus, bytes] | None = None
        self._codes: dict[str, _IssuedCode] = {}
        self._server: ThreadingHTTPServer | None = None

    @property
    def issuer(self) -> str:
        """The exact ``iss`` its tokens carry and ``CLERK_ISSUER_URL`` must hold."""
        if self._server is None:
            msg = "the Clerk stand-in issuer has not been started"
            raise RuntimeError(msg)
        return f"http://{_LOOPBACK}:{self._server.server_port}"

    def start(self) -> None:
        """Serve the published keys, or refuse outside an explicit test lane."""
        if not in_explicit_test_lane():
            raise ClerkStandInRefusedError(_REFUSAL)
        self._server = ThreadingHTTPServer((_LOOPBACK, 0), _handler_for(self))
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def stop(self) -> None:
        """Release the port."""
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    def rotate(self) -> None:
        """Publish a new signing key beside the old one and sign with it from now on."""
        self.key = SigningKey(f"standin-key-{len(self.published) + 1}")
        self.published.append(self.key)

    def key_document(self) -> bytes:
        """Answer one fetch of the published keys."""
        self.key_fetches += 1
        keys = {"keys": [key.public_jwk() for key in self.published]}
        return self.key_answer or json.dumps(keys).encode()

    def session_token(self, user_id: str, **claims: object) -> str:
        """A native session token for ``user_id``; ``claims`` add to or replace its own."""
        return self.key.sign({**native_claims(self.issuer, user_id), **claims})

    def code_for(self, user_id: str, *, challenge: str, redirect_uri: str) -> str:
        """The code Clerk would send back once ``user_id`` had signed in."""
        code = secrets.token_urlsafe(16)
        self._codes[code] = _IssuedCode(user_id, CLIENT_ID, redirect_uri, challenge)
        return code

    def trade(self, form: Mapping[str, str]) -> dict[str, Any] | None:
        """Answer a token request, or ``None`` to refuse it. A code works once."""
        self.trades.append(dict(form))
        issued = self._codes.pop(form.get("code", ""), None)
        presented = (
            form.get("grant_type"),
            form.get("client_id"),
            form.get("redirect_uri"),
            s256(form.get("code_verifier", "")),
        )
        if issued is None or presented != (
            "authorization_code",
            issued.client_id,
            issued.redirect_uri,
            issued.challenge,
        ):
            return None
        return {
            "access_token": "standin-access",
            "token_type": "Bearer",
            "id_token": self.identity_token(issued.user_id),
        }

    def token_reply(self, form: Mapping[str, str]) -> tuple[HTTPStatus, bytes]:
        """What the token endpoint sends for ``form``: ``token_answer`` where one is set."""
        answer = self.trade(form)
        if self.token_answer is not None:
            return self.token_answer
        if answer is None:
            return HTTPStatus.BAD_REQUEST, b'{"error": "invalid_grant"}'
        return HTTPStatus.OK, json.dumps(answer).encode()

    def identity_token(self, user_id: str) -> str:
        """An OAuth identity token for Adepthood's client."""
        now = datetime.now(UTC)
        claims = {
            "iss": self.issuer,
            "sub": user_id,
            "aud": CLIENT_ID,
            "iat": now,
            "exp": now + timedelta(days=1),
            "jti": secrets.token_hex(8),
            **self.identity_claims,
        }
        return self.key.sign({name: value for name, value in claims.items() if value is not None})

    def sign_in_page(self, query: Mapping[str, str], user_id: str) -> str:
        """The page a person meets: sign in as ``user_id``, or turn back."""
        state = query.get("state", "")
        redirect_uri = query["redirect_uri"]
        code = self.code_for(user_id, challenge=query["code_challenge"], redirect_uri=redirect_uri)
        done = f"{redirect_uri}?{urlencode({'code': code, 'state': state})}"
        turned_back = f"{redirect_uri}?{urlencode({'error': 'access_denied', 'state': state})}"
        return (
            "<!doctype html><title>Workshop stand-in</title><h1>Workshop stand-in</h1>"
            f'<p><a href="{html.escape(done)}">Sign in</a></p>'
            f'<p><a href="{html.escape(turned_back)}">Cancel</a></p>'
        )


def _person_in(cookies: str | None) -> str:
    """Who this browser was here before, as Clerk's own cookie says, or somebody new."""
    remembered = SimpleCookie(cookies or "").get(_PERSON_COOKIE)
    return remembered.value if remembered else f"user_standin{secrets.token_hex(8)}"


def _handler_for(stand_in: ClerkStandIn) -> type[BaseHTTPRequestHandler]:
    """A request handler that answers from ``stand_in``, on its three paths only."""

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            """Serve the key document or the sign-in page."""
            address = urlsplit(self.path)
            if address.path == JWKS_PATH:
                self._send(HTTPStatus.OK, stand_in.key_document())
            elif address.path == AUTHORIZE_PATH:
                person = _person_in(self.headers.get("Cookie"))
                page = stand_in.sign_in_page(dict(parse_qsl(address.query)), person)
                self._send(HTTPStatus.OK, page.encode(), "text/html; charset=utf-8", person)
            else:
                self.send_error(HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            """Trade a one-time code."""
            body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
            if self.path != TOKEN_PATH:
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            self._send(*stand_in.token_reply(dict(parse_qsl(body))))

        def _send(
            self,
            status: HTTPStatus,
            body: bytes,
            kind: str = "application/json",
            person: str | None = None,
        ) -> None:
            self.send_response(status)
            if person is not None:
                self.send_header("Set-Cookie", f"{_PERSON_COOKIE}={person}; HttpOnly")
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            """Stay out of the test output."""

    return _Handler


@contextmanager
def running_stand_in() -> Iterator[ClerkStandIn]:
    """A started stand-in, stopped again on the way out."""
    stand_in = ClerkStandIn()
    stand_in.start()
    try:
        yield stand_in
    finally:
        stand_in.stop()
