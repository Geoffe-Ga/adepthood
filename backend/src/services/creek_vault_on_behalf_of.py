"""Whose session started a vault call: Creek's ``X-Creek-On-Behalf-Of`` (contract 0.53, #3886).

Creek records the header verbatim on each access-log row the request writes and
never interprets it (Creek-Vault#2210). Adepthood sends one of two things:

* a writer's **session id**, for a call made while serving that writer's
  request -- an opaque value derived from the request token's ``jti``, so the
  vault learns nothing it could resolve to a person, and the app can still
  tell, later, whether a row's value is one of this writer's sessions
  (:func:`is_session_of`) without storing a list of them anywhere;
* :data:`~domain.vault_access_log.BACKGROUND_ON_BEHALF_OF`, for every call made
  outside one -- the recovery loop, a scheduled pass.

**Verifiable, not stored.** A session id is ``s_`` + a nonce + a MAC of the
nonce bound to the account's id under a key derived from the deployment's
signing secret. Only this deployment can mint one, and one minted for another
account does not verify for this one, so a row the vault (or anyone else)
stamped with an invented or borrowed value is marked "not started by you".

**Never logged beside an account.** The value goes to the vault and nowhere
else in this process: no logger here, and nothing here returns it with a user
id attached except :func:`session_on_behalf_of` to its one binder.

A request whose token carries no ``jti`` (minted before that claim existed)
sends no header at all rather than pretending to be the background.
"""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Mapping
from contextvars import ContextVar
from typing import Final

from domain.vault_access_log import BACKGROUND_ON_BEHALF_OF

#: Creek's header name (``creek_mcp.api.routes.ON_BEHALF_OF_HEADER``).
ON_BEHALF_OF_HEADER: Final = "X-Creek-On-Behalf-Of"

#: The prefix every session id carries, so it can never equal ``background``.
SESSION_PREFIX: Final = "s_"

#: Hex characters in each half of a session id: the nonce and the MAC.
_HALF_WIDTH: Final = 16

_NONCE_DOMAIN: Final = b"adepthood.vault.on-behalf-of.nonce"
_MAC_DOMAIN: Final = b"adepthood.vault.on-behalf-of.mac"

#: ``None`` while serving a request whose token has no ``jti``: no header.
_UNSET: Final = BACKGROUND_ON_BEHALF_OF
_ON_BEHALF_OF: ContextVar[str | None] = ContextVar("creek_vault_on_behalf_of", default=_UNSET)


def _keyed(domain: bytes, secret: str, message: str) -> str:
    """HMAC-SHA256 of ``message`` under a key derived from ``secret`` for ``domain``."""
    key = hmac.new(secret.encode(), domain, hashlib.sha256).digest()
    return hmac.new(key, message.encode(), hashlib.sha256).hexdigest()


def _mac(user_id: int, nonce: str, secret: str) -> str:
    """The half of a session id that binds its nonce to one account."""
    return _keyed(_MAC_DOMAIN, secret, f"{user_id}:{nonce}")[:_HALF_WIDTH]


def session_on_behalf_of(user_id: int, token_id: str, secret: str) -> str:
    """The opaque session id for the request token ``token_id`` of account ``user_id``."""
    nonce = _keyed(_NONCE_DOMAIN, secret, token_id)[:_HALF_WIDTH]
    return f"{SESSION_PREFIX}{nonce}{_mac(user_id, nonce, secret)}"


def is_session_of(user_id: int, value: str, secret: str) -> bool:
    """Whether ``value`` is a session id this deployment minted for ``user_id``."""
    body = value.removeprefix(SESSION_PREFIX)
    if body == value or len(body) != 2 * _HALF_WIDTH:
        return False
    nonce, mac = body[:_HALF_WIDTH], body[_HALF_WIDTH:]
    return hmac.compare_digest(mac, _mac(user_id, nonce, secret))


def bind_request_session(user_id: int, token_id: str | None, secret: str) -> None:
    """Mark the rest of this request's vault calls as made for this writer's session.

    Called once per authenticated request, by the token check. ``token_id``
    ``None`` (a token with no ``jti``) binds "no header" rather than the
    background. The binding lives in this request's context only.
    """
    value = None if token_id is None else session_on_behalf_of(user_id, token_id, secret)
    _ON_BEHALF_OF.set(value)


def on_behalf_of_headers() -> Mapping[str, str]:
    """The header one versioned vault send carries: the session, the background, or none."""
    value = _ON_BEHALF_OF.get()
    return {} if value is None else {ON_BEHALF_OF_HEADER: value}
