"""Two different files with one name: Creek contract 0.57's refusal to replace (#3869).

A loose upload is addressed by ``(account, filename)``, byte for byte (see
:func:`services.creek_vault_upload.upload_external_id`), and that identity does
not change: nothing a writer already uploaded is re-keyed or orphaned. But name
and bytes alone cannot tell an edited re-send from a different file that shares
the name, so a second ``notes.md`` used to replace the first silently -- and a
managed vault holds the only copy of an imported document.

Only the writer knows which case it is, so replacing becomes a choice. Creek
0.57 (Creek-Vault#2308, merged as #2315) lets an upload say ``if_exists:
"refuse"``, which answers ``409 document_exists`` and writes nothing when the id
already holds *different* bytes. Identical bytes still answer ``unchanged``, so
a re-send of the same file never becomes a question.

Its own module rather than more of :mod:`domain.creek_vault`, which imports
nothing from here, so the error can extend that hierarchy without a cycle.
"""

from __future__ import annotations

import enum
from collections.abc import Iterator
from typing import Final

from domain.creek_vault import CreekVaultError, HandshakeResult

#: The first Creek minor whose upload takes ``if_exists``. Declared on the upload
#: call only, and only when the field is sent; the base pin stays.
UPLOAD_IF_EXISTS_SINCE_MINOR: Final = "0.57"

#: The longest filename an upload may carry: the import request's bound, Creek's
#: published ``UploadRequest.filename`` bound, and the receipt column's width.
MAX_UPLOAD_FILENAME_LENGTH: Final = 255

#: The first number a kept-both sibling takes: the held document is the first.
FIRST_SIBLING_NUMBER: Final = 2

#: How many sibling names ``keep_both`` tries before it answers a conflict. Each
#: try resends the document, so the search is bounded rather than open-ended.
MAX_KEEP_BOTH_SIBLINGS: Final = 10

_EXTENSION_DOT: Final = "."


class UploadOnConflict(enum.StrEnum):
    """What a loose upload does when its name holds a different document.

    ``ASK`` refuses to replace and answers ``name_conflict``, so the client can
    ask the writer. ``REPLACE`` replaces, as every upload did before #3869, and
    is what an absent choice means. ``KEEP_BOTH`` stores the document beside the
    held one under the first free sibling name. Values are the wire strings
    ``POST /corpus/import`` accepts.
    """

    ASK = "ask"
    REPLACE = "replace"
    KEEP_BOTH = "keep_both"


class CreekVaultDocumentExistsError(CreekVaultError):
    """Creek refused a refusing upload as ``409 document_exists`` (contract 0.57).

    The upload's id already holds a different document, and nothing was
    written. Terminal: the same upload is refused the same way, so no caller
    resends it. Raised only for an upload that carried ``if_exists: "refuse"``;
    to any other upload the code cannot occur, so it is read there as a contract
    fault instead. The message is static and content-free.
    """


def refuses_existing_documents(handshake: HandshakeResult) -> bool:
    """Whether this usable vault lists 0.57, and so can refuse to replace a document.

    Creek publishes no flag beside the minor: listing 0.57 is the whole offer.
    """
    return handshake.serves_minor(UPLOAD_IF_EXISTS_SINCE_MINOR)


def sibling_filename(filename: str, number: int) -> str | None:
    """The sibling name ``"{stem} ({number}){ext}"`` for ``filename``, or ``None``.

    The extension -- everything from the last dot -- is kept whole, because it
    is what chooses the vault's ingestor. A name that would pass
    :data:`MAX_UPLOAD_FILENAME_LENGTH` trims its stem to fit; a name whose
    extension leaves no room for even one character of stem has no sibling.
    """
    stem, dot, extension = filename.rpartition(_EXTENSION_DOT)
    if not dot:
        stem, extension = filename, ""
    else:
        extension = f"{dot}{extension}"
    marker = f" ({number})"
    room = MAX_UPLOAD_FILENAME_LENGTH - len(marker) - len(extension)
    if room < 1:
        return None
    return f"{stem[:room]}{marker}{extension}"


def keep_both_names(filename: str) -> Iterator[str]:
    """The names ``keep_both`` tries, in order: the name itself, then its siblings.

    The name itself comes first, so a document that is not in conflict -- or is
    the same bytes already held there -- settles on it, and is never copied.
    """
    yield filename
    for number in range(FIRST_SIBLING_NUMBER, FIRST_SIBLING_NUMBER + MAX_KEEP_BOTH_SIBLINGS):
        sibling = sibling_filename(filename, number)
        if sibling is None:
            return
        yield sibling
