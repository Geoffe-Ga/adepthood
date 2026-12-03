"""The wire half of Creek contract 0.52's journal revisions (#3917).

Used only by the journal ``PUT`` and ``DELETE`` in
:mod:`services.creek_vault_client`: whether a revision rides on the call, and
how a ``409 stale_revision`` is read. A revision is sent only to a vault whose
handshake lists 0.52 and says ``journal_revisions: true``, and the call then
declares 0.52, the minor that published the field (Creek refuses a revision
from an older declaration ``invalid_request``). Every other vault hears exactly
the request it always did, at the base pin.

Once a vault honours revisions, every write to it must carry one: a write
without one is held to no tombstone, so it could still land after a withdrawal.
A caller that offers none is therefore refused before the wire.

The ``stale_revision`` code is read apart from
:class:`~domain.creek_vault.VaultErrorCode`, which mirrors the vendored 0.22
error envelope, and matched as an exact string, so nothing the vault sent is
kept.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Final

import httpx

from domain.creek_vault import CreekVaultContractError, CreekVaultError, HandshakeResult
from domain.vault_journal_revision import CreekVaultStaleRevisionError, orders_journal_revisions

#: The wire code Creek 0.52 refuses a superseded revisioned write with.
STALE_REVISION_CODE: Final = "stale_revision"

#: The body key and the ``DELETE`` query parameter that carry the revision.
REVISION_FIELD: Final = "revision"

#: Static and content-free, like every message this seam raises.
_SUPERSEDED_MESSAGE: Final = "creek vault journal write superseded by a later revision"
_UNREVISIONED_MESSAGE: Final = "creek vault journal write carries no revision"


def sent_revision(handshake: HandshakeResult, revision: int | None) -> int | None:
    """The revision this call sends: ``revision`` to a vault that orders them, else ``None``.

    Raises:
        CreekVaultContractError: The vault orders revisions and ``revision`` is
            ``None``, so the write would fall outside the ordering. Raised before
            any request exists.
    """
    if not orders_journal_revisions(handshake):
        return None
    if revision is None:
        raise CreekVaultContractError(_UNREVISIONED_MESSAGE)
    return revision


def with_revision(body: Mapping[str, object], revision: int | None) -> Mapping[str, object]:
    """``body`` with the revision added when one is sent; unchanged otherwise."""
    if revision is None:
        return body
    return {**body, REVISION_FIELD: revision}


def withdraw_url(entry_url: str, revision: int | None) -> str:
    """The ``DELETE`` URL, with ``?revision=N`` in its one canonical spelling when sent."""
    if revision is None:
        return entry_url
    return f"{entry_url}?{REVISION_FIELD}={revision:d}"


def answers_stale_revision(response: httpx.Response) -> bool:
    """Whether ``response`` is Creek 0.52's ``stale_revision`` refusal."""
    try:
        payload = response.json()
    except ValueError:
        return False
    return isinstance(payload, Mapping) and payload.get("code") == STALE_REVISION_CODE


def ingest_failure_for(
    response: httpx.Response,
    revision: int | None,
    otherwise: Callable[[httpx.Response], CreekVaultError],
) -> CreekVaultError:
    """A superseded write when a revisioned ``PUT`` was refused stale, else ``otherwise``.

    Only a write that carried a revision can be superseded; Creek never answers
    any other that way, so a stale answer to one is left to ``otherwise``.
    """
    if revision is not None and answers_stale_revision(response):
        return CreekVaultStaleRevisionError(_SUPERSEDED_MESSAGE)
    return otherwise(response)


def withdraw_failure_for(
    response: httpx.Response,
    rejected_message: str,
    otherwise: Callable[[httpx.Response], CreekVaultError],
) -> CreekVaultError:
    """A contract fault when a ``DELETE`` is answered stale, else ``otherwise``.

    A withdrawal always erases whatever its revision, so Creek refusing one
    stale breaks the contract rather than superseding anything.
    """
    if answers_stale_revision(response):
        return CreekVaultContractError(rejected_message)
    return otherwise(response)
