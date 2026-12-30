"""A writer's own provider key, relayed to their vault for one request (#3437).

ADR 0009's 2026-10-16 amendment: a vault-bound writer's BYOK key travels device
-> adepthood -> vault, per request, so a managed vault can write with it
(Creek-Vault ADR-0015, contract 0.18). This module is that relay's whole
mechanism, kept out of :mod:`services.creek_vault_client` so the adapter itself
only asks one question per send: :func:`relay_headers`.

Three conditions, all required, decide whether a send carries the key:

* the route spends a key -- reflections, letters, the classification pass, from
  Creek 0.50 the voice pass (ADR 0009, amendment 2026-12-22) and from 0.66 the
  completion check (#4159), and nothing else (the caller says so per send);
* a dial set one with :func:`forwarding_provider_key`;
* the vault's handshake advertised that vendor in ``request_key_providers``, so a
  self-connected or older vault is never sent a key it would not use.

The key rides in Creek's ``X-Creek-Provider`` / ``X-Creek-Provider-Key`` headers,
never a body field, so it cannot reach Creek's body logging or a validation
error, and cannot enter anything adepthood builds from a request body either.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import Context, ContextVar, copy_context
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final

from domain.creek_vault import VaultKeyProvider

if TYPE_CHECKING:
    from domain.creek_vault import HandshakeResult, VaultProviderKey

PROVIDER_HEADER: Final = "X-Creek-Provider"
PROVIDER_KEY_HEADER: Final = "X-Creek-Provider-Key"

# The key a request is relaying, if any. Set only by :func:`forwarding_provider_key`
# around a vault-bound writer's own dial, and read by :func:`relay_headers` (to
# send it) and :func:`forwarded_key_vendor` (to hold the answer to its receipt).
# A context variable rather than a parameter because the key must reach three
# sends through protocol methods every fake vault implements; it is reset when the
# block exits, and a task the dial leaves running starts without it
# (:func:`keyless_context`), so nothing outside the dial that set it can read it.
_FORWARDED_PROVIDER_KEY: ContextVar[VaultProviderKey | None] = ContextVar(
    "creek_vault_forwarded_provider_key", default=None
)

# Whether the key being relayed may also be kept for background classification
# (R1-1). ``False`` only around an upload run's press (#3815), whose owner agreed
# to their key for that one upload: it is spent inside the request and then
# gone, never written to the database.
_FORWARDED_KEY_RETAINABLE: ContextVar[bool] = ContextVar(
    "creek_vault_forwarded_key_retainable", default=True
)


@dataclass
class KeySends:
    """Whether any send made while this was being noted carried the writer's key."""

    sent: bool = False


# Where :func:`relay_headers` notes that a key left, if anyone asked. Mutable, so
# a send made in a task the dial started is seen by the code that started it.
_KEY_SENDS: ContextVar[KeySends | None] = ContextVar("creek_vault_key_sends", default=None)


@contextmanager
def noting_key_sends() -> Iterator[KeySends]:
    """Note whether the sends inside this block carry the writer's key (#4156).

    Having a key to relay is not having sent it: the last condition, that the
    vault advertises the key's vendor, is only settled as a send is built.

    Yields:
        The note, true once a send has carried a key.
    """
    sends = KeySends()
    token = _KEY_SENDS.set(sends)
    try:
        yield sends
    finally:
        _KEY_SENDS.reset(token)


@contextmanager
def forwarding_provider_key(key: VaultProviderKey | None, *, retain: bool = True) -> Iterator[None]:
    """Relay ``key`` on the keyed vault calls made inside this block.

    ``None`` relays nothing, so a caller can wrap its dial unconditionally.
    ``retain=False`` relays the key without letting the classification
    admission keep a copy of it (:func:`forwarded_provider_key` answers
    ``None`` inside the block), for a consent that covers one request only.

    Yields:
        Control to the dial.
    """
    token = _FORWARDED_PROVIDER_KEY.set(key)
    retainable = _FORWARDED_KEY_RETAINABLE.set(retain)
    try:
        yield
    finally:
        _FORWARDED_KEY_RETAINABLE.reset(retainable)
        _FORWARDED_PROVIDER_KEY.reset(token)


def keyless_context() -> Context:
    """A copy of the current context with no key forwarding, for work that outlives the request.

    ``asyncio.create_task`` runs a task in a copy of the context that spawned
    it, so a background task started inside :func:`forwarding_provider_key`
    would otherwise keep relaying the writer's key after the reply is back.
    Every task a keyed route can leave running is started in this context
    instead, so the request's key ends with the request that carried it. An
    un-enrolled writer's background classification relays their *stored* key
    instead, read per submit from its encrypted row by the pipeline (R1-1, ADR
    0009 amendment 2026-11-01); nothing reaches it through this context.

    One task is the deliberate exception: a journal Finish's own scoped pass
    (:func:`services.journal_finish_classify.classify_finished_entry`, #4038)
    runs in a copy of the request's context, because the key it relays was
    sent for exactly that pass, which only moved off the request. It is
    bounded end to end by ``FINISH_PASS_DEADLINE_SECONDS``.

    Returns:
        The caller's context, copied, with the forwarded key cleared.
    """
    context = copy_context()
    context.run(_FORWARDED_PROVIDER_KEY.set, None)
    return context


def has_forwarded_provider_key() -> bool:
    """Whether the current request has a candidate key, without exposing that key.

    The pipeline uses this only to admit unstarted classification before this
    context ends. Vendor eligibility remains the adapter's send-time decision.
    """
    return _FORWARDED_PROVIDER_KEY.get() is not None


def forwarded_provider_key() -> VaultProviderKey | None:
    """The key this request relays, for the one write that retains it (R1-1).

    Its only caller is
    :func:`services.vault_classification_key.retain_forwarded_key`, which keeps
    an un-enrolled writer's key encrypted for their vault's background
    classification (ADR 0009, amendment 2026-11-01). Every send still reads the
    key through :func:`relay_headers`. ``None`` inside a block that relays the
    key without retaining it (an upload run's press, #3815).
    """
    return _FORWARDED_PROVIDER_KEY.get() if _FORWARDED_KEY_RETAINABLE.get() else None


def forwarded_key_vendor() -> VaultKeyProvider | None:
    """The vendor of the key this dial relays in place of a credit, without exposing the key.

    A keyed dial is one whose writer's key was to pay (#3437), so an answer it
    gets back is held to the vault's receipt for that vendor (#3483).
    """
    key = _FORWARDED_PROVIDER_KEY.get()
    return None if key is None else key.provider


def relay_headers(*, spends_key: bool, handshake: HandshakeResult) -> Mapping[str, str]:
    """The writer's-key headers one send carries: both, or none.

    Args:
        spends_key: Whether the route calls a model and so may spend a key.
        handshake: The vault's cached handshake.

    Returns:
        The two headers when all three conditions hold, else an empty mapping.
    """
    key = _FORWARDED_PROVIDER_KEY.get() if spends_key else None
    if key is None or not handshake.accepts_key(key.provider):
        return {}
    sends = _KEY_SENDS.get()
    if sends is not None:
        sends.sent = True
    return {PROVIDER_HEADER: key.provider.value, PROVIDER_KEY_HEADER: key.reveal()}


def parse_request_key_providers(raw: object) -> frozenset[VaultKeyProvider]:
    """Read ``request_key_providers`` leniently: known vendors only, anything else dropped.

    Absent on a vault older than contract 0.18 and empty on a self-connected
    one; both mean no key is ever relayed. A malformed value is treated the
    same way rather than failing the handshake, because the field can only ever
    widen what is sent, never what is served.
    """
    items = raw if isinstance(raw, list) else []
    return frozenset(
        provider for provider in map(_known_key_provider, items) if provider is not None
    )


def _known_key_provider(item: object) -> VaultKeyProvider | None:
    """One listed vendor, or ``None`` for anything that is not a vendor this app knows."""
    known = {provider.value: provider for provider in VaultKeyProvider}
    return known.get(item) if isinstance(item, str) else None
