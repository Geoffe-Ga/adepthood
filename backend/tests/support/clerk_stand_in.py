"""A local stand-in for the Workshop's Clerk instance, for test lanes only (ADR 0016).

No test here may reach Clerk, yet the verifier has to be tested against a real
signature, real published keys and a real issuer. This module is that issuer:
a key pair made in the process, a JWKS document served on a loopback port, and
tokens shaped the way phase 0 found Clerk's to be.

It cannot stand in for Clerk in front of people, for two separate reasons:

* it lives under ``tests/``, which the production image never copies;
* :meth:`ClerkStandIn.start` refuses unless the process is explicitly a test
  lane, and the backend independently refuses the plain ``http`` issuer it
  serves everywhere else (``services.clerk_sessions``).
"""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Final

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from services.runtime_lane import in_explicit_test_lane

JWKS_PATH: Final = "/.well-known/jwks.json"
RS256: Final = "RS256"
SESSION_LIFETIME: Final = timedelta(seconds=60)

_LOOPBACK: Final = "127.0.0.1"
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


class ClerkStandIn:
    """An issuer on a loopback port, with keys that tests can rotate."""

    def __init__(self) -> None:
        """Make the first key. The port is taken only by :meth:`start`."""
        self.key = SigningKey("standin-key-1")
        self.published = [self.key]
        self.key_fetches = 0
        #: Sent in place of the key document when set, as a broken edge might.
        self.key_answer: bytes | None = None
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

    def session_token(self, user_id: str, **claims: object) -> str:
        """A native session token for ``user_id``; ``claims`` add to or replace its own."""
        return self.key.sign({**native_claims(self.issuer, user_id), **claims})


def _handler_for(stand_in: ClerkStandIn) -> type[BaseHTTPRequestHandler]:
    """A request handler that answers the JWKS path from ``stand_in`` and nothing else."""

    class _JwksHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            """Serve the key document."""
            if self.path != JWKS_PATH:
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            stand_in.key_fetches += 1
            published = {"keys": [key.public_jwk() for key in stand_in.published]}
            body = stand_in.key_answer or json.dumps(published).encode()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            """Stay out of the test output."""

    return _JwksHandler


@contextmanager
def running_stand_in() -> Iterator[ClerkStandIn]:
    """A started stand-in, stopped again on the way out."""
    stand_in = ClerkStandIn()
    stand_in.start()
    try:
        yield stand_in
    finally:
        stand_in.stop()
