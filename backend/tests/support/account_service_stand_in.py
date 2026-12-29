"""A local stand-in for the Workshop account service, for test lanes only (ADR 0017).

It signs the one-minute notes Habit Goblin presents, and serves the keys that
check them on a loopback port, in the shape the contract gives. The real service
is creekmasons-auth; nothing here has spoken to it.

Like the Clerk stand-in beside it, it lives under ``tests/`` and refuses to start
outside an explicit test lane, and the backend refuses its plain ``http`` issuer
everywhere else.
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
from cryptography.hazmat.primitives.asymmetric import ec

from services.runtime_lane import in_explicit_test_lane

KEYS_PATH: Final = "/.well-known/workshop-assertion-keys.json"
NOTE_LIFETIME: Final = timedelta(seconds=60)
NOTE_TYPE: Final = "workshop-assertion+jwt"
_ES256: Final = "ES256"
_LOOPBACK: Final = "127.0.0.1"


class AccountServiceStandIn:
    """The account service on a loopback port, with one signing key a test can replace."""

    def __init__(self, clerk_issuer: str) -> None:
        """Make the key. The port is taken only by :meth:`start`."""
        self.clerk_issuer = clerk_issuer
        self.kid = "note-key-1"
        self._private = ec.generate_private_key(ec.SECP256R1())
        self.key_fetches = 0
        #: Sent in place of a good answer when set.
        self.broken = False
        self._server: ThreadingHTTPServer | None = None

    @property
    def issuer(self) -> str:
        """The exact ``iss`` of its notes."""
        if self._server is None:
            msg = "the account service stand-in has not been started"
            raise RuntimeError(msg)
        return f"http://{_LOOPBACK}:{self._server.server_port}"

    def key_document(self) -> dict[str, Any]:
        """The published half of the key."""
        jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(self._private.public_key()))
        return {"keys": [{**jwk, "kid": self.kid, "use": "sig", "alg": _ES256}]}

    def replace_key(self) -> None:
        """Forget the key and make another, as a lost volume would."""
        self.kid = "note-key-2"
        self._private = ec.generate_private_key(ec.SECP256R1())

    def note(
        self,
        clerk_user_id: str,
        *,
        scope: str = "habit:read habit:write",
        headers: Mapping[str, Any] | None = None,
        **claims: object,
    ) -> str:
        """Sign a good note for ``clerk_user_id``; ``claims`` replace its own, ``None`` drops."""
        issued = datetime.now(UTC)
        own: dict[str, object] = {
            "iss": self.issuer,
            "aud": "adepthood:habits",
            "azp": "habit-goblin",
            "idp": self.clerk_issuer,
            "sub": clerk_user_id,
            "scope": scope,
            "iat": issued,
            "exp": issued + NOTE_LIFETIME,
            "jti": "note-1",
        }
        kept = {name: value for name, value in (own | claims).items() if value is not None}
        named = {"kid": self.kid, "typ": NOTE_TYPE, **(headers or {})}
        return jwt.encode(kept, self._private, algorithm=_ES256, headers=named)

    def start(self) -> None:
        """Serve the keys, or refuse outside an explicit test lane."""
        if not in_explicit_test_lane():
            msg = "the account service stand-in runs only in an explicit test lane"
            raise RuntimeError(msg)
        self._server = ThreadingHTTPServer((_LOOPBACK, 0), _handler_for(self))
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def stop(self) -> None:
        """Release the port."""
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None


def _handler_for(service: AccountServiceStandIn) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            """Answer the key address, and nothing else."""
            service.key_fetches += 1
            found = self.path == KEYS_PATH and not service.broken
            body = json.dumps(service.key_document() if found else {}).encode()
            self.send_response(HTTPStatus.OK if found else HTTPStatus.BAD_GATEWAY)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            """Keep the test output quiet."""

    return _Handler


@contextmanager
def running_account_service(clerk_issuer: str) -> Iterator[AccountServiceStandIn]:
    """Run the stand-in for the length of a ``with`` block."""
    service = AccountServiceStandIn(clerk_issuer)
    service.start()
    try:
        yield service
    finally:
        service.stop()
