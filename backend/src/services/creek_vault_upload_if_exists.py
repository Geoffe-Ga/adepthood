"""The wire half of Creek contract 0.57's upload ``if_exists`` (#3869).

Used only by the upload in :mod:`services.creek_vault_client`: whether
``if_exists`` rides on the call, and how a ``409 document_exists`` is read. The
field is sent only when the request carries one, and only to a vault whose
handshake lists 0.57; the call then declares 0.57, the minor that published it
(Creek refuses ``if_exists`` from an older declaration ``invalid_request``).
Every other upload is today's request at the standing minor, byte for byte.

The ``document_exists`` code is read apart from
:class:`~domain.creek_vault.VaultErrorCode`, which mirrors the vendored 0.22
error envelope, and matched as an exact string, so nothing the vault sent is
kept.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Final

import httpx

from domain.creek_vault import (
    CreekCapabilityUnsupportedError,
    CreekVaultError,
    HandshakeResult,
    UploadIfExists,
)
from domain.vault_upload_conflict import CreekVaultDocumentExistsError, refuses_existing_documents

#: The wire code Creek 0.57 refuses a refusing upload with.
DOCUMENT_EXISTS_CODE: Final = "document_exists"

#: The body key that carries the choice.
IF_EXISTS_FIELD: Final = "if_exists"

#: Static and content-free, like every message this seam raises.
_EXISTS_MESSAGE: Final = "creek vault upload refused: a different document holds this name"
_UNSERVED_MESSAGE: Final = "creek vault upload: if_exists is not served by this vault"


def require_if_exists_served(handshake: HandshakeResult, if_exists: UploadIfExists | None) -> None:
    """Refuse, before any request exists, an ``if_exists`` this vault cannot honour.

    A vault below 0.57 answers the field ``invalid_request`` -- or, worse, an
    unconformant one ignores it and replaces. The upload service never asks
    for it there; this is the adapter holding that line on its own.

    Raises:
        CreekCapabilityUnsupportedError: ``if_exists`` is set and the vault does
            not list 0.57.
    """
    if if_exists is not None and not refuses_existing_documents(handshake):
        raise CreekCapabilityUnsupportedError(_UNSERVED_MESSAGE)


def with_if_exists(
    body: Mapping[str, object], if_exists: UploadIfExists | None
) -> Mapping[str, object]:
    """``body`` with ``if_exists`` added when one is sent; unchanged otherwise."""
    if if_exists is None:
        return body
    return {**body, IF_EXISTS_FIELD: if_exists.value}


def _answers_document_exists(response: httpx.Response) -> bool:
    """Whether ``response`` is Creek 0.57's ``document_exists`` refusal."""
    try:
        payload = response.json()
    except ValueError:
        return False
    return isinstance(payload, Mapping) and payload.get("code") == DOCUMENT_EXISTS_CODE


def upload_failure_for(
    response: httpx.Response,
    if_exists: UploadIfExists | None,
    otherwise: Callable[[httpx.Response], CreekVaultError],
) -> CreekVaultError:
    """A name conflict when a refusing upload was answered so, else ``otherwise``.

    Only an upload that asked to refuse can be refused this way; Creek never
    answers any other so, and a ``document_exists`` to one is left to
    ``otherwise``, which reads it as a fault of the contract.
    """
    if if_exists is UploadIfExists.REFUSE and _answers_document_exists(response):
        return CreekVaultDocumentExistsError(_EXISTS_MESSAGE)
    return otherwise(response)
