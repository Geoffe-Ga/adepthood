"""The request DTO for one user document, and what each outcome tells them.

Named for the surface these shapes were written for, ``POST /journal/upload``,
which has since been retired: ``POST /corpus/import`` reuses the request
verbatim and takes the document to the account's vault, answering
``vault_required`` when it has none (#3016), so the vault-only route it grew out
of had nothing left that it alone could do. The vocabulary stayed because
it is the vault's, not the route's.

The transport is deliberately **base64-in-JSON**, exactly as the page-capture
flow moves image bytes, and deliberately *not* the form-encoded file transport
Starlette spools to disk. That is a standing constraint rather than a
preference: ``tests/test_transcription_privacy.py`` asserts the source tree
carries no such surface anywhere, so an endpoint that reached for one would
break a privacy guarantee the repository enforces by grep. Document bytes stay
in request-scoped memory and never touch disk.

Nothing on this DTO is persisted locally when the document goes to a vault.
It travels through adepthood and adepthood keeps no copy: there is no upload
table, no spool, and no row that outlives the request. What comes back is the
vault's own outcome, which is the only record either side keeps. An account
with no vault keeps nothing either -- see :mod:`services.corpus_import`.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Mapping
from types import MappingProxyType

from pydantic import BaseModel, Field, field_validator, model_validator

from domain.creek_vault import VaultUploadStatus
from domain.upload_source import (
    MAX_SOURCE_NAMESPACE_LENGTH,
    MAX_SOURCE_RELATIVE_PATH_LENGTH,
    is_safe_source_namespace,
    is_safe_source_relative_path,
    normalize_source_text,
    source_basename,
)
from domain.vault_upload_conflict import MAX_UPLOAD_FILENAME_LENGTH, UploadOnConflict
from models.journal_entry import JournalClassification

# The decoded-bytes ceiling for one document. Ten megabytes comfortably admits a
# scanned PDF or a long export while bounding what a single request can make the
# process allocate. Exported (not underscore-private) because the frontend picker
# and the user-facing copy both need to name the same number.
MAX_UPLOAD_BYTES = 10 * 1024 * 1024

# Cheap oversize pre-guard on the *encoded* string, so a huge payload is rejected
# without ever allocating the decoded bytes. Base64 expands raw bytes by 4/3; the
# ``+ 4`` absorbs the padding block so a legitimately max-sized document is not
# rejected by rounding. The same shape ``routers/transcription.py`` uses.
MAX_UPLOAD_BASE64_CHARS = (MAX_UPLOAD_BYTES * 4) // 3 + 4

# A Seed run's id (#3770): an opaque token the client mints once per run so its
# documents can share one capability handshake. Letters, digits, ``_`` and
# ``-`` only, long enough to be unguessable in practice and short enough to be
# a cheap memo key. It is never stored, logged, or forwarded to a vault.
UPLOAD_RUN_PATTERN = r"^[A-Za-z0-9_-]+$"
MIN_UPLOAD_RUN_LENGTH = 16
MAX_UPLOAD_RUN_LENGTH = 64


class DocumentTooLargeError(ValueError):
    """Raised when a submitted document exceeds :data:`MAX_UPLOAD_BYTES`."""


class DocumentEncodingError(ValueError):
    """Raised when a submitted document is not decodable base64."""


def decode_document(content_base64: str) -> bytes:
    """Decode one submitted document, refusing an oversized or unreadable one.

    Two gates, cheapest first, mirroring ``routers/transcription.py``: the
    *encoded* length is checked against :data:`MAX_UPLOAD_BASE64_CHARS` so a
    huge payload is rejected without allocating the decoded bytes at all, and
    the decoded length is then checked against the real ceiling so a payload
    that slipped past the first by rounding still cannot exceed it.

    Lives here, beside the ceiling it enforces, and raises plain exceptions
    rather than :class:`fastapi.HTTPException`, so the ceiling is stated once
    however many surfaces come to accept a document -- a ceiling enforced twice
    is a ceiling that can come to disagree with itself.
    :func:`dependencies.document_payload.guard_document_payload` is the single
    place these become HTTP answers.

    A malformed encoding is deliberately a different exception from an
    oversized one: they are different defects with different fixes, and bytes
    we could not decode must not travel anywhere as if they were a document.
    """
    if len(content_base64) > MAX_UPLOAD_BASE64_CHARS:
        raise DocumentTooLargeError
    try:
        raw = base64.b64decode(content_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise DocumentEncodingError from exc
    if len(raw) > MAX_UPLOAD_BYTES:
        raise DocumentTooLargeError
    return raw


# Longest filename accepted. Generous for real documents, and short enough that a
# name cannot itself become a payload. The same bound a kept-both sibling name
# is held to (#3869).
MAX_FILENAME_LENGTH = MAX_UPLOAD_FILENAME_LENGTH

# The two characters that turn a name into a path. Rejected rather than escaped,
# because the name is what the vault reads an ingestor choice off -- a name whose
# meaning we cannot state is one we should not forward.
_PATH_SEPARATORS = frozenset({"/", "\\"})

# A run of dots is how a name climbs out of the collection it was meant to sit in.
_CONSECUTIVE_DOTS = ".."


def _is_safe_filename(value: str) -> bool:
    """Return whether ``value`` is one plain, inert filename.

    Deliberately a *denylist of dangerous shapes* rather than an
    allowlist of permitted characters. An ASCII allowlist is the obvious
    implementation and the wrong one: it would refuse ``résumé.pdf``, every CJK
    filename, and most of the world's documents, which is a far larger harm than
    the one it prevents. What actually has to be excluded is small and nameable.

    ``str.isprintable`` carries most of the weight, and carries it for the same
    reasons :func:`security.sanitize_user_text` scrubs journal text: it rejects
    NUL (which a path cannot carry anyway), CR/LF (log injection, should the name
    ever be rendered), every other control character, and the zero-width and
    bidi-override codepoints that make a name display as something other than
    what it is -- a ``.txt`` that reads as a ``.exe``. It also rejects the
    non-ASCII separators, since Unicode ``Zs`` is non-printable by this test while
    the plain ASCII space, which real filenames use constantly, is allowed.

    The rest is explicit: no path separator, no dot run, and no leading dot or
    surrounding whitespace -- a leading dot both hides the file and, for a name
    that is only dots, is the traversal shape itself.
    """
    if not value.isprintable():
        return False
    if _CONSECUTIVE_DOTS in value or value.startswith("."):
        return False
    if _PATH_SEPARATORS.intersection(value):
        return False
    return value == value.strip()


def _require_path_to_name_the_file(relative_path: str, filename: str) -> None:
    """Refuse a folder path whose last component is not this document's filename.

    Compared in the one normal form the identity is computed over, so an NFD
    filename beside an NFC path still names the same file. The message is
    static: neither value is quoted back.
    """
    if source_basename(relative_path) != normalize_source_text(filename):
        message = "source_relative_path must end in the filename"
        raise ValueError(message)


class UploadDocumentRequest(BaseModel):
    """One user-supplied document submitted for the vault to ingest.

    ``filename`` is what the vault reads an extension off to pick its ingestor,
    so it is validated here rather than passed through: adepthood does not parse
    the document, which makes the name the single field that steers what happens
    to it on the far side.

    ``classification`` is the privacy tier the uploader chose, and it is honored
    end to end: the document is stored at exactly that tier, never quietly
    downgraded so a call can succeed. An ``intimate`` document is therefore
    forwarded nowhere -- Creek's published upload request has no spelling for
    that tier, and narrowing it would file the document at a depth its owner did
    not choose. See :mod:`services.creek_vault_upload`. No tier on this path
    reaches a cloud LLM either way.
    """

    filename: str = Field(
        min_length=1,
        max_length=MAX_FILENAME_LENGTH,
        description="The document's own name; its extension selects the vault's ingestor.",
    )
    content_base64: str = Field(
        min_length=1,
        description="Base64-encoded document bytes.",
        # Kept out of ``repr()``/``str()`` so the document can never leak into a
        # log line or a traceback that stringifies the model.
        repr=False,
    )
    classification: JournalClassification = Field(
        description="The privacy tier the uploader chose for this document."
    )
    # The optional folder identity (#3554): sent together or not at all, and only
    # by a folder import. Hashed into the upload's opaque id and never forwarded,
    # stored, or opened as a path. Out of ``repr()`` like the bytes, because a
    # folder's name and a note's place in it are the writer's own words.
    source_namespace: str | None = Field(
        default=None,
        min_length=1,
        max_length=MAX_SOURCE_NAMESPACE_LENGTH,
        description=(
            "Folder imports only: the stable name of this import, by default the "
            "chosen folder's name. Sent together with source_relative_path."
        ),
        repr=False,
    )
    source_relative_path: str | None = Field(
        default=None,
        min_length=1,
        max_length=MAX_SOURCE_RELATIVE_PATH_LENGTH,
        description=(
            "Folder imports only: the '/'-separated path from the chosen folder's root "
            "to this file, ending in its filename. Sent together with source_namespace."
        ),
        repr=False,
    )

    upload_run: str | None = Field(
        default=None,
        min_length=MIN_UPLOAD_RUN_LENGTH,
        max_length=MAX_UPLOAD_RUN_LENGTH,
        pattern=UPLOAD_RUN_PATTERN,
        description=(
            "Optional: an opaque id the client mints once per bulk upload run, so the "
            "run's documents share one vault capability handshake. Decides nothing "
            "about the document."
        ),
    )

    # What to do when a loose file's name already holds a different document
    # (#3869). Absent behaves as ``replace``, so a client that predates the field
    # is answered exactly as before.
    on_conflict: UploadOnConflict | None = Field(
        default=None,
        description=(
            "Loose files only: what to do when this filename already holds a different "
            "document. ask stores nothing and answers name_conflict; replace replaces it; "
            "keep_both stores this one beside it under the first free name "
            "'{stem} ({n}){ext}', answered in stored_as. Absent means replace."
        ),
    )

    @field_validator("filename")
    @classmethod
    def _reject_unsafe_filename(cls, value: str) -> str:
        """Reject any name that is not one plain, inert filename.

        Fails closed on anything ambiguous. The name ends up in a request the
        vault routes on and, before that, in adepthood's own identity digest, so
        "reject what we cannot state the meaning of" is cheaper than reasoning
        about what a path separator or a control character would do to either.
        """
        if not _is_safe_filename(value):
            message = "filename must be a single plain name without path separators"
            raise ValueError(message)
        return value

    @field_validator("source_namespace")
    @classmethod
    def _normalize_namespace(cls, value: str | None) -> str | None:
        """Admit a printable, unpadded import name, in NFC.

        The message is static: the refused value never reaches an error, which
        a client may log or forward verbatim.
        """
        if value is None:
            return None
        if not is_safe_source_namespace(value):
            message = "source_namespace must be a printable name without surrounding spaces"
            raise ValueError(message)
        return normalize_source_text(value)

    @field_validator("source_relative_path")
    @classmethod
    def _normalize_relative_path(cls, value: str | None) -> str | None:
        """Admit a plain '/'-separated path inside the chosen folder, in NFC.

        See :func:`domain.upload_source.is_safe_source_relative_path` for every
        shape refused. Static message, for the same reason as the namespace.
        """
        if value is None:
            return None
        if not is_safe_source_relative_path(value):
            message = "source_relative_path must be a relative path of plain names joined by '/'"
            raise ValueError(message)
        return normalize_source_text(value)

    @model_validator(mode="after")
    def _require_a_whole_source(self) -> UploadDocumentRequest:
        """Require both folder fields or neither, naming this very file.

        Half a source is refused rather than ignored: silently falling back to
        the filename-only identity is exactly the collision a folder import
        sends a source to avoid. The path's last component must be the
        validated filename, or the identity would address some other document.
        """
        namespace, path = self.source_namespace, self.source_relative_path
        if namespace is None and path is None:
            return self
        if namespace is None or path is None:
            message = "source_namespace and source_relative_path must be sent together"
            raise ValueError(message)
        _require_path_to_name_the_file(path, self.filename)
        return self

    @model_validator(mode="after")
    def _keep_the_choice_to_a_loose_file(self) -> UploadDocumentRequest:
        """Refuse ``on_conflict`` beside any folder field (#3869).

        A folder file's identity is its path, and re-importing a folder updates
        in place by design: there is no name conflict to choose on.
        """
        has_source = self.source_namespace is not None or self.source_relative_path is not None
        if self.on_conflict is not None and has_source:
            message = "on_conflict applies to a single file, not a folder import"
            raise ValueError(message)
        return self


# What each upload outcome tells the person who sent the document. Every line
# names what happened, why, and the one thing they can do next -- none of them
# ends at "contact support", because every one of these has a self-serve remedy.
UPLOAD_MESSAGES: Mapping[VaultUploadStatus, str] = MappingProxyType(
    {
        VaultUploadStatus.ACCEPTED: (
            "Your document is in your Corpus. It will show up in reflections from here on."
        ),
        VaultUploadStatus.VAULT_UNAVAILABLE: (
            "Where your Corpus is kept didn't answer, so the document wasn't sent. Check "
            "that it is running and reachable, then upload it again."
        ),
        # Reached three ways, and the message has to serve all three without
        # misdirecting any: the vault never offered uploads, it offers a route
        # this pair of versions cannot negotiate, or the document is marked
        # ``intimate`` and that tier has no spelling on the wire at all. Telling
        # someone to update software that is already current is an instruction
        # that cannot work, and so is telling the intimate case to update
        # anything -- so the tier is named first, because it is the only one of
        # the three with a remedy the person holding the document controls.
        # Nothing here promises a retry of the same request, because none of the
        # three is cleared by one.
        VaultUploadStatus.CAPABILITY_UNSUPPORTED: (
            "This document wasn't sent, and nothing in your Corpus changed — journal "
            "entries still save as usual. If you marked it Intimate, that tier stays on "
            "this device and never goes into your Corpus; choose a different tier if you "
            "want it there. Otherwise file uploads aren't working between Adepthood and "
            "where your Corpus is kept yet — update the software behind your Corpus if a "
            "newer version is out, and keep the file until one of them has caught up."
        ),
        # Answered after the document went over the wire, so it cannot say the
        # vault is unchanged: a vault can keep the file and then have its reply
        # time out, drop, or arrive unreadable (#3052). "Unconfirmed" is the one
        # thing true of every path here. Sending again is safe because the
        # upload's external id is stable, so a re-send updates in place.
        VaultUploadStatus.DEGRADED: (
            "We couldn't confirm whether the upload finished — your Corpus may or may "
            "not have the document. Please try again; sending the same file again "
            "updates it in place rather than adding a second copy."
        ),
        # A refusal for now, before anything was written (#3770): Creek sheds
        # with ``temporarily_unavailable`` while a pass holds its lock, so the
        # document is not in the vault yet and saying so is true. The wait is in
        # ``retry_after_seconds``; this sentence is for a client that shows it.
        VaultUploadStatus.VAULT_BUSY: (
            "Your Corpus is busy settling what it already holds, so it hasn't taken "
            "this document yet. Give it a moment, then send the same file again — "
            "it updates in place rather than adding a second copy."
        ),
        # The vault refused the file's type with ``415 unsupported_source``
        # (#3771) before writing anything, so "nothing was stored" is a fact.
        # It offers no resend: the same file is refused the same way.
        VaultUploadStatus.UNSUPPORTED_SOURCE: (
            "Your Corpus doesn't take this kind of file as a document, so nothing was "
            "stored. The file is still with you."
        ),
        # The call went out and no answer came back (#3852): a timeout or a
        # dropped connection, so it cannot say whether the document arrived.
        # It is a wait like ``vault_busy``, not a settled answer. The client
        # sends the same file again after ``retry_after_seconds``, and that is
        # safe because the upload's external id is stable.
        VaultUploadStatus.VAULT_UNRESPONSIVE: (
            "Your Corpus is slow to answer right now, so we couldn't tell yet whether "
            "this document arrived. Give it a little while, then send the same file "
            "again — it updates in place rather than adding a second copy."
        ),
        # The upload asked not to replace, and its name holds a different
        # document (#3869): nothing was stored and the first is untouched. A
        # question rather than a failure, so it names both answers. Static, like
        # every message here, so it quotes no filename.
        VaultUploadStatus.NAME_CONFLICT: (
            "A different document with this name is already in your Corpus. Nothing "
            "was changed. Choose whether to replace it or keep both."
        ),
        # A busy vault kept the document to file once its pass lets go (#4006).
        # Pending, never success: it says the document is held, not landed, and
        # asks for no resend, because Creek orders a resend behind the kept copy.
        VaultUploadStatus.STAGED: (
            "Your Corpus is busy, so it kept this document to file as soon as it "
            "is free. There is nothing more to do; it shows in your list once it "
            "lands."
        ),
    }
)


# Matched to ``transcription.TRANSCRIBE_RATE_LIMIT`` rather than to the stricter
# resonance limit, because this endpoint is the same *class* of thing: a base64
# payload a person submits deliberately, in bursts, with no LLM spend attached.
# Someone adding a folder of documents legitimately makes a dozen calls in a row,
# and one document per request is the shipped contract (batching is a follow-up),
# so a tighter cap would throttle ordinary use rather than abuse.
#
# It is bounded at all because an upload is heavier than an ordinary write: 10 MB
# per call, twice what transcription accepts, and every accepted call is forwarded
# to an external network dependency. A plain ``POST /journal/`` carries neither
# cost, which is why it is unrated and this is not.
UPLOAD_RATE_LIMIT = "20/minute"
