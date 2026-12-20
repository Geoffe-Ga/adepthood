"""Creek Vault upload path: hand one user document to the vault, degrading safely.

The document sibling of :mod:`services.creek_vault_write`. Where that module
replicates writing adepthood already holds in Postgres, this one forwards a file
the user chose -- a PDF, a spreadsheet, an export, a photographed page -- so the
Higher Self corpus can be grounded in more of their life than the in-app journal
alone. Adepthood carries the bytes and the filename and nothing else: the vault's
own ingestor registry reads the extension and decides how to parse it, so no
document parsing, format sniffing, or source-type guessing happens here.

Like the write path, every function takes the client as a parameter and
constructs none, which keeps this module out of the tenancy decision entirely --
that belongs to :func:`dependencies.creek_vault.get_creek_vault_client`.

The governing rule is again **graceful degradation**, with one difference that
matters to the caller. A journal entry is already saved in Postgres before
replication is attempted, so its degrade is invisible. An upload has no local
system of record: if the vault will not take the document, there is nowhere else
it goes. So the outcomes here are deliberately finer-grained than
:class:`~services.creek_vault_write.VaultWriteStatus` -- an unreachable vault, a
vault that cannot accept files, and a call that failed mid-flight are three
different things to tell a user, and flattening them would leave them with
"something went wrong" and no next step.

**An upload is never queued or retried here.** There is no spool of pending
documents, for the same reason the write path keeps no backlog: durably storing
user document bytes outside the vault is a privacy decision nobody has made. A
failed upload is reported honestly to the person who made it, and they can try
again. Every wait below is the *client's* to take, with the bytes still on the
device.

**A busy vault is a wait, not a failure (#3770).** Creek refuses an upload with
``503 temporarily_unavailable`` while a classify or link pass holds its
content-mutation lock, and something in front of it may shed with a ``429``.
Neither kept the document and neither says anything about it, so both answer
:attr:`VaultUploadStatus.VAULT_BUSY` with the wait Creek named in
``Retry-After`` (or :data:`DEFAULT_VAULT_BUSY_RETRY_AFTER_SECONDS`). The bytes
still stay with the caller: it is the client that holds the document and sends
it again once the wait is over. Every other failure degrades exactly as before.

**A vault that never answered is a wait too (#3852).** An upload that timed out
or whose connection dropped, or a capability probe that timed out, says nothing
about the document. It may even have been kept with only its reply lost. The
upload is idempotent by its ``external_id`` (Creek's ``UploadRequest`` names it
"the idempotency key. The same id updates in place"), so resending is safe
either way. Both answer :attr:`VaultUploadStatus.VAULT_UNRESPONSIVE` with
:data:`DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS`, and the client backs
off and sends the same document again. A vault that *answered*, even with a
5xx, is not silence and keeps degrading.

**Intimate documents do not leave this process.** They are withheld here, before
the vault is contacted at all, and the reason is the wire rather than a policy
this module invented: Creek's published ``UploadRequest.tier`` is typed to the
two ceilings a remote caller may declare, so ``intimate`` has no spelling on
``/v1`` and omission is not defaultable either. Adepthood's
:func:`~domain.creek_vault.wire_ceiling_for` is the single door onto that
vocabulary and refuses rather than narrowing, and this module asks it that
question first -- exactly as :mod:`services.creek_vault_write` withholds an
intimate journal entry before its client is touched.

An earlier amendment to Decision 6 of
``docs/adr/0004-creek-vault-http-application-boundary.md`` reasoned that an
intimate document *could* be forwarded, because the vault is the user's own
corpus behind one operator-held ``CREEK_VAULT_URL`` rather than a third-party
service, and this path calls no LLM at any tier. That reasoning about the
*destination* still stands and is not what changed. What changed is that the
upload became a real HTTP call: while ``upload()`` refused unconditionally,
"intimate is forwarded" was a statement nothing could test, and the first
request built at that tier would have been refused at adepthood's own wire door
regardless. The privacy answer is unchanged -- intimate bytes never egress --
and it is now the answer the code actually gives.

The asymmetry that amendment left behind is therefore closed rather than
tracked: both write paths withhold intimate material, for one reason, at one
door. Nothing here re-derives it.

The vault's own router still enforces the ceiling it is handed, so a vault that
declines to store at the declared ceiling refuses the write and this path
degrades honestly rather than silently downgrading the tier to make the call
succeed.
"""

from __future__ import annotations

import enum
import hashlib
import logging
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Final, Protocol, runtime_checkable
from uuid import UUID

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekCeilingUnrepresentableError,
    CreekVaultAuthError,
    CreekVaultClient,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultRateLimitedError,
    CreekVaultUnavailableError,
    HandshakeResult,
    UploadIfExists,
    VaultErrorCode,
    VaultSendSuspendedError,
    VaultStagedUpload,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
    VaultUploadStatus,
    tier_ceiling_for,
    wire_ceiling_for,
)
from domain.upload_source import normalize_source_text
from domain.vault_upload_conflict import (
    CreekVaultDocumentExistsError,
    UploadOnConflict,
    keep_both_names,
    refuses_existing_documents,
)
from services.creek_vault_client import HandshakeDegradeReason
from services.creek_vault_telemetry import VaultCallDroppedError, VaultCallTimedOutError
from services.upload_handshake_memo import UPLOAD_HANDSHAKE_MEMO

_LOGGER = logging.getLogger(__name__)

# Prefix on every generated external id, so a fragment adepthood uploaded is
# recognizable as one in a vault that also holds journal entries.
_EXTERNAL_ID_PREFIX = "adepthood-upload-"

# How much of the identity digest the external id carries. 32 hex characters is
# 128 bits: far beyond any collision an installation's document count could
# reach, while keeping the id short enough to read in a log or a URL.
_EXTERNAL_ID_DIGEST_CHARS = 32

# Separator between the two identity components inside the pre-image. A NUL can
# appear in neither an integer nor a filename, so no pair of distinct
# (owner, filename) inputs can collide by rearrangement across the boundary.
_IDENTITY_SEPARATOR = "\x00"

# Domain marker opening every *folder* identity pre-image (#3554). A legacy
# pre-image opens with the owner's decimal id, so it begins with a digit or a
# minus sign; this begins with a letter, so no folder identity can ever share a
# pre-image -- and so an id -- with a single-file upload. The version suffix
# leaves room to change the framing without colliding with this one.
_FOLDER_IDENTITY_DOMAIN = b"adepthood-upload-folder-v1\x00"

# Width of the big-endian length prefix framing each folder-identity field.
# Length-prefixing rather than separating means no character a namespace or
# path could contain can move a boundary between them.
_FRAME_LENGTH_BYTES = 8

#: The wait a busy answer names when the vault named none (#3770). From
#: Creek-Vault#2121 Creek names ``Retry-After: 30`` on a busy refusal, but only to
#: a caller declaring contract minor 0.31 or later; adepthood declares less, so
#: today the header is absent and this default is the wait. Thirty seconds matches
#: Creek's own figure.
DEFAULT_VAULT_BUSY_RETRY_AFTER_SECONDS: Final[int] = 30

#: The wait an unanswered upload names (#3852). Shorter than a busy vault's
#: thirty seconds because nothing told us how long the vault needs. It is the
#: first step of the client's own capped exponential backoff, which lengthens
#: every further wait for the same document.
DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS: Final[int] = 15

#: The shortest wait a busy answer names. ``Retry-After: 0`` reads as "send it
#: again now", which against a vault that is still busy is a tight loop.
MIN_VAULT_BUSY_RETRY_AFTER_SECONDS: Final[int] = 1


class UploadDegradeReason(enum.StrEnum):
    """Why one upload failed mid-flight, in terms an operator can act on.

    These exist so the failures stay countable apart, each with its own remedy:
    ``CONTRACT`` is a defect in adepthood's own request, ``AUTH`` is a credential
    to rotate, ``UNAVAILABLE`` is infrastructure, ``UNSUPPORTED_CAPABILITY`` is
    an upload refused as unsupported *after* the handshake advertised it,
    ``CEILING_UNREPRESENTABLE`` is a document whose tier Creek's wire cannot
    express, and ``NOT_STORED`` is a vault that answered successfully yet did not
    durably keep the document. ``VAULT_BUSY`` is a vault that refused for now
    -- a pass holding its lock, or a shed -- and is answered as a wait (#3770).

    Three of them reach the user as a single
    :attr:`VaultUploadStatus.DEGRADED` -- that is the point of degrading. The
    other two answer :attr:`VaultUploadStatus.CAPABILITY_UNSUPPORTED`, because
    neither is a fault a retry clears. See :func:`_failed_outcome_for`, and note
    that the two stay separate *here* even though they converge there: an
    operator watching documents pile up needs to know whether the vault is
    refusing them or the tier vocabulary is.
    """

    CONTRACT = "contract"
    AUTH = "auth"
    UNAVAILABLE = "unavailable"
    UNSUPPORTED_CAPABILITY = "unsupported_capability"
    CEILING_UNREPRESENTABLE = "ceiling_unrepresentable"
    NOT_STORED = "not_stored"
    VAULT_BUSY = "vault_busy"
    VAULT_UNRESPONSIVE = "vault_unresponsive"


# Vault error codes that describe a *negotiation* rather than a mishap: the
# capability is not served to this caller, at this version, and will not be
# however many times they ask. They earn the same answer as an unadvertised
# capability for the same reason -- no retry reaches them -- and are named here
# rather than folded into the generic contract branch because that branch's whole
# meaning is "it broke, try again".
#
# Deliberately not including ``invalid_request`` or ``privacy_refused``: both are
# genuine defects in the request adepthood built or the material it asked for,
# fixable on this side, and neither says the route is closed to this caller.
_UNNEGOTIABLE_CODES: frozenset[VaultErrorCode] = frozenset(
    {VaultErrorCode.UNSUPPORTED_CAPABILITY, VaultErrorCode.INCOMPATIBLE_VERSION}
)


# The two static log events this module emits. Static because a vault error's
# own message can quote the document or a string the vault chose: everything
# variable travels in the structured ``extra`` fields, each of which is either
# a generated id or one of our own enum values. The filename is absent from both
# -- a user names their files after their life, and "divorce-settlement.pdf" is
# content, not metadata.
_DEGRADED_EVENT = "creek vault upload degraded"
_UPLOADED_EVENT = "creek vault upload stored"
# A question for the writer rather than a failure (#3869), so its own INFO event.
_NAME_CONFLICT_EVENT = "creek vault upload name conflict"
# Pending rather than stored (#4006): the busy vault kept it to file later.
_STAGED_EVENT = "creek vault upload staged"


@dataclass(frozen=True)
class FolderSource:
    """Where in an imported folder one document sat: its folder identity (#3554).

    ``namespace`` is the import's stable name and ``relative_path`` the
    ``/``-separated path from that folder's root to the file, both already
    validated by :mod:`domain.upload_source` at the request door. Bundled as one
    value so "both or neither" is a property of the type rather than a rule
    every caller has to remember: an :class:`UploadedDocument` either has a
    source or it does not.

    Identity metadata only -- hashed into the external id, never opened as a
    path, never forwarded. Both fields stay out of ``repr()`` because a folder
    name and a note's path are the writer's own words about their life, as
    private as the bytes.
    """

    namespace: str = field(repr=False)
    relative_path: str = field(repr=False)


@dataclass(frozen=True)
class UploadedDocument:
    """One document as the caller received it, before any vault vocabulary applies.

    The router's own DTO stops at the router: this is the same document expressed
    in terms this layer owns, so :func:`store_upload` depends on the schema
    package no more than the write path does. Bundling the facts also keeps
    the call site readable -- five loose keyword arguments in a row is where a
    filename and a classification get transposed silently.

    ``run_id`` names the Seed run the document was sent in, when it was. It
    decides nothing about the document: it only lets the run's documents share
    one capability handshake (:mod:`services.upload_handshake_memo`, #3770).

    ``source`` is set only for a document imported from a folder, and is what
    keeps two same-named notes in different subfolders apart -- see
    :func:`upload_external_id`. ``None`` is a single-file upload, addressed
    exactly as it always was.

    ``content_base64`` is excluded from ``repr()`` for the same reason it is on
    :class:`~domain.creek_vault.VaultUploadRequest`: this object is the document,
    and a generated ``repr`` is what a traceback would otherwise render in full.

    ``on_conflict`` is what the writer chose for a loose file whose name holds a
    different document (#3869); ``REPLACE``, today's behaviour, unless they chose
    otherwise. A folder document cannot carry another choice: its identity is
    its path, and re-importing a folder updates in place by design.
    """

    owner_user_id: int
    filename: str
    content_base64: str = field(repr=False)
    classification: str
    created_at: datetime
    source: FolderSource | None = field(default=None, repr=False)
    run_id: str | None = None
    on_conflict: UploadOnConflict = UploadOnConflict.REPLACE

    def __post_init__(self) -> None:
        """Refuse a folder document that carries a conflict choice.

        Raises:
            ValueError: ``source`` is set and ``on_conflict`` is not ``REPLACE``.
        """
        if self.source is not None and self.on_conflict is not UploadOnConflict.REPLACE:
            message = "on_conflict applies to a loose file only"
            raise ValueError(message)


@dataclass(frozen=True)
class VaultUploadOutcome:
    """Immutable result of an upload attempt: a status plus any earned metadata.

    ``vault_ref`` is populated only on :attr:`VaultUploadStatus.ACCEPTED`.
    ``tags`` are whatever the vault's own ingest pipeline classified the
    document as, which is an empty tuple until the vault returns them -- and
    empty is the correct, expected answer rather than a failure. Frozen so a
    recorded outcome cannot mutate between the service and the router.

    ``retry_after_seconds`` is set only on the two waits,
    :attr:`VaultUploadStatus.VAULT_BUSY` and
    :attr:`VaultUploadStatus.VAULT_UNRESPONSIVE`: how long to wait before
    sending the same document again.

    ``stored_as`` is set only on an accepted (or staged) ``keep_both`` upload
    that went under a sibling name (#3869): the filename it was sent under.

    ``job_id`` is set only on :attr:`VaultUploadStatus.STAGED` (#4006): the job
    whose end decides how the document settles.
    """

    status: VaultUploadStatus
    vault_ref: str | None
    tags: tuple[str, ...]
    retry_after_seconds: int | None = None
    stored_as: str | None = None
    job_id: UUID | None = None


# The four interned non-accepted outcomes are value-identical every time, so they are
# interned as module constants rather than rebuilt on each path.
_UNAVAILABLE_OUTCOME = VaultUploadOutcome(
    status=VaultUploadStatus.VAULT_UNAVAILABLE, vault_ref=None, tags=()
)
_UNSUPPORTED_OUTCOME = VaultUploadOutcome(
    status=VaultUploadStatus.CAPABILITY_UNSUPPORTED, vault_ref=None, tags=()
)
_DEGRADED_OUTCOME = VaultUploadOutcome(status=VaultUploadStatus.DEGRADED, vault_ref=None, tags=())
_UNSUPPORTED_SOURCE_OUTCOME = VaultUploadOutcome(
    status=VaultUploadStatus.UNSUPPORTED_SOURCE, vault_ref=None, tags=()
)
_NAME_CONFLICT_OUTCOME = VaultUploadOutcome(
    status=VaultUploadStatus.NAME_CONFLICT, vault_ref=None, tags=()
)
_UNRESPONSIVE_OUTCOME = VaultUploadOutcome(
    status=VaultUploadStatus.VAULT_UNRESPONSIVE,
    vault_ref=None,
    tags=(),
    retry_after_seconds=DEFAULT_VAULT_UNRESPONSIVE_RETRY_AFTER_SECONDS,
)

#: The statuses that keep a Seed run's probe: the vault was reachable, only
#: occupied or slow, so the resend need not ask it again -- or it answered a
#: name conflict, which is the vault working as asked (#3869).
_PROBE_KEEPING_STATUSES: Final = frozenset(
    {
        VaultUploadStatus.VAULT_BUSY,
        VaultUploadStatus.VAULT_UNRESPONSIVE,
        VaultUploadStatus.NAME_CONFLICT,
        VaultUploadStatus.STAGED,
    }
)

#: The statuses a ``keep_both`` sibling name is reported for: the document went
#: under it, landed or staged to land (#4006).
_SENT_UNDER_SIBLING_STATUSES: Final = frozenset(
    {VaultUploadStatus.ACCEPTED, VaultUploadStatus.STAGED}
)


def _framed(text: str) -> bytes:
    """Encode ``text`` behind a fixed-width length prefix, for unambiguous framing."""
    encoded = text.encode()
    return len(encoded).to_bytes(_FRAME_LENGTH_BYTES, "big") + encoded


def _folder_identity(owner_user_id: int, source: FolderSource) -> bytes:
    """Build the domain-separated pre-image of one folder document's identity.

    Account, namespace and relative path, each length-framed after the domain
    marker. Both source strings are normalized here as well as at the request
    door, so any caller -- not only the router -- gets one id per place.
    The filename is not a separate field: the path's last component *is* the
    filename, which the request schema enforces.
    """
    return b"".join(
        (
            _FOLDER_IDENTITY_DOMAIN,
            _framed(str(owner_user_id)),
            _framed(normalize_source_text(source.namespace)),
            _framed(normalize_source_text(source.relative_path)),
        )
    )


def upload_external_id(
    owner_user_id: int, filename: str, source: FolderSource | None = None
) -> str:
    """Derive the stable fragment id one user's document is always addressed by.

    A pure function of the upload's identity -- who uploaded it and what they
    called it -- which is what makes a re-send idempotent: the same document
    sent twice addresses one fragment, so the vault edits it in place instead of
    accumulating a copy per attempt. That is the same guarantee a journal entry
    gets from its entry id, obtained without a local row to hold one, so no
    table and no migration stand between a user and their first upload.

    The filename is *hashed rather than carried*, for two reasons that point the
    same way. It travels in a URL, and a filename is the user's own words about
    their life -- "my-divorce-settlement.pdf" is content, and content does not
    belong in a request line, an access log, or a proxy's history. Hashing also
    makes the id inert by construction: a digest has no separators, no dots, and
    nothing to escape, so it cannot redirect the request that carries a
    document.

    Including the owner is what keeps two users' identically-named files apart;
    without it, everyone's ``notes.pdf`` would be one shared fragment that each
    upload overwrote.

    A document imported from a folder carries a :class:`FolderSource`, and its
    identity is the account plus *where in the folder* it sat rather than its
    bare name (#3554) -- otherwise every ``Index.md`` in a vault would be one
    fragment. The same account, namespace and path always yield the same id, so
    re-importing a folder updates its notes in place. Without a source the
    pre-image is byte-for-byte what it has always been, so no fragment a user
    already uploaded is orphaned.
    """
    if source is not None:
        identity = _folder_identity(owner_user_id, source)
    else:
        identity = f"{owner_user_id}{_IDENTITY_SEPARATOR}{filename}".encode()
    digest = hashlib.sha256(identity).hexdigest()[:_EXTERNAL_ID_DIGEST_CHARS]
    return f"{_EXTERNAL_ID_PREFIX}{digest}"


#: The error types whose class alone names the reason, most specific first.
#: A table rather than a branch per type, so a new type costs a line.
_REASON_BY_ERROR_TYPE: Final[tuple[tuple[type[CreekVaultError], UploadDegradeReason], ...]] = (
    (CreekVaultContractError, UploadDegradeReason.CONTRACT),
    (CreekVaultAuthError, UploadDegradeReason.AUTH),
    (CreekCapabilityUnsupportedError, UploadDegradeReason.UNSUPPORTED_CAPABILITY),
)


def _degrade_reason_for(error: CreekVaultError) -> UploadDegradeReason:
    """Attribute one vault error to the reason an operator would act on.

    Ordered most-specific first, with ``UNAVAILABLE`` as the catch-all rather
    than a match: an error type this module has not heard of is far more likely
    to be an availability fault than a contract one, and guessing "contract"
    would send someone hunting a bug in adepthood that is not there.
    """
    for error_type, reason in _REASON_BY_ERROR_TYPE:
        if isinstance(error, error_type):
            return reason
    if _busy_wait(error) is not None:
        return UploadDegradeReason.VAULT_BUSY
    if _is_unanswered(error):
        return UploadDegradeReason.VAULT_UNRESPONSIVE
    return UploadDegradeReason.UNAVAILABLE


#: The two errors that are silence rather than an answer (#3852): the call ran
#: out of time, or its connection failed before anything came back.
_UNANSWERED_ERRORS: Final = (VaultCallTimedOutError, VaultCallDroppedError)


def _is_unanswered(error: CreekVaultError) -> bool:
    """Whether the vault never answered ``error``'s call, so a resend is the remedy."""
    return isinstance(error, _UNANSWERED_ERRORS)


def _busy_wait(error: CreekVaultError) -> int | None:
    """Return the wait a retryable refusal earns, or ``None`` for any other failure.

    Two shapes are a busy vault: a :class:`CreekVaultRateLimitedError` (any
    ``429``, or Creek's ``rate_limited`` code), and an availability error whose
    code is Creek's own ``temporarily_unavailable`` -- the answer its
    content-mutation lock and its concurrency limits both give. An uncoded 503,
    Creek's ``unavailable``, a dropped connection, any other 5xx is a real
    outage and is not a wait.
    """
    if not _is_retryable_refusal(error):
        return None
    named = error.retry_after_seconds if isinstance(error, CreekVaultUnavailableError) else None
    if named is None:
        return DEFAULT_VAULT_BUSY_RETRY_AFTER_SECONDS
    return max(MIN_VAULT_BUSY_RETRY_AFTER_SECONDS, named)


def _is_retryable_refusal(error: CreekVaultError) -> bool:
    """Whether ``error`` is a vault refusing *for now*, which waiting clears.

    The operator's send suspension is excluded first: it subclasses the
    availability error, but no amount of waiting lifts it (#3618).
    """
    if isinstance(error, VaultSendSuspendedError):
        return False
    if isinstance(error, CreekVaultRateLimitedError):
        return True
    return (
        isinstance(error, CreekVaultUnavailableError)
        and error.code is VaultErrorCode.TEMPORARILY_UNAVAILABLE
    )


def _degrade_fields(error: CreekVaultError) -> dict[str, object]:
    """Build the content-free fields describing why an upload degraded.

    ``code`` appears only when the error carries one of *our own*
    :class:`~domain.creek_vault.VaultErrorCode` members: the adapter has already
    dropped anything a vault sent that we do not recognize, so this can never put
    a vault-chosen string into a log line.
    """
    fields: dict[str, object] = {"reason": _degrade_reason_for(error).value}
    if isinstance(error, CreekVaultContractError) and error.code is not None:
        fields["code"] = error.code.value
    return fields


def _is_unnegotiable(error: CreekVaultError) -> bool:
    """Return whether ``error`` says the route is closed to this caller.

    Two shapes say it. A :class:`CreekCapabilityUnsupportedError` is the vault
    having withdrawn ``upload`` between the handshake and the call -- a real race
    now that a 0.8 vault advertises it, and one the person holding the document
    cannot influence. A contract error carrying one of :data:`_UNNEGOTIABLE_CODES`
    is the vault refusing at the route itself, which from contract 0.8.0 is a
    routine runtime state rather than a theoretical one: the capability list is
    keyed on the caller's declared minor, so a vault can be reachable, advertise
    honestly to others, and still answer this caller ``incompatible_version``.
    """
    if isinstance(error, CreekCapabilityUnsupportedError):
        return True
    return isinstance(error, CreekVaultContractError) and error.code in _UNNEGOTIABLE_CODES


def _is_refused_source(error: CreekVaultError) -> bool:
    """Return whether ``error`` is the vault refusing this file's type (#3771)."""
    return (
        isinstance(error, CreekVaultContractError)
        and error.code is VaultErrorCode.UNSUPPORTED_SOURCE
    )


def _failed_outcome_for(error: CreekVaultError) -> VaultUploadOutcome:
    """Choose the outcome one failed upload call is answered with.

    The split is between failures a retry can clear and failures it cannot, and
    it only became meaningful once the call was genuinely made. While
    ``upload()`` refused unconditionally, every failure a real deployment reached
    here was that refusal, so ``DEGRADED`` -- whose whole meaning is "it broke,
    try again" -- was telling people to retry something no retry could reach.
    That is why the refused-capability branch exists.

    Now that a document actually goes over the wire, the other half of the split
    is live for the first time: a dropped connection, a rejected credential, a
    5xx, a body adepthood could not read are *mishaps* during a working upload,
    and trying again is exactly the right advice. They keep ``DEGRADED``.
    :func:`_is_unnegotiable` names the two shapes that do not: a capability
    withdrawn under us, and a route refused to this caller's version. Both leave
    the person in the same place as an unadvertised capability, so both answer
    the same status the pre-call gate does.

    A third answer sits between them (#3770): a vault that refused *for now* --
    ``temporarily_unavailable`` or a ``429`` -- is neither broken nor closed,
    and is answered :attr:`VaultUploadStatus.VAULT_BUSY` with the wait it named.
    See :func:`_busy_wait`.

    A fourth is silence (#3852). A call that timed out or dropped got no answer
    at all, and is answered :attr:`VaultUploadStatus.VAULT_UNRESPONSIVE` with a
    wait, because the idempotent upload is safe to send again.

    And one more that is the file rather than the moment (#3771): a ``415
    unsupported_source`` is the vault saying it does not ingest this file as a
    document, answered :attr:`VaultUploadStatus.UNSUPPORTED_SOURCE` -- nothing
    stored, and no retry offered, because the same file is refused the same way.
    """
    if _is_unnegotiable(error):
        return _UNSUPPORTED_OUTCOME
    if _is_refused_source(error):
        return _UNSUPPORTED_SOURCE_OUTCOME
    wait = _busy_wait(error)
    if wait is not None:
        return VaultUploadOutcome(
            status=VaultUploadStatus.VAULT_BUSY, vault_ref=None, tags=(), retry_after_seconds=wait
        )
    if _is_unanswered(error):
        return _UNRESPONSIVE_OUTCOME
    return _DEGRADED_OUTCOME


def _log_extra(request: VaultUploadRequest, fields: Mapping[str, object]) -> dict[str, object]:
    """Compose the structured payload every upload log record carries.

    Deliberately only the generated external id and closed vocabularies. The
    document bytes and the filename are absent by construction rather than by
    redaction, so there is nothing here to forget to scrub -- and the external
    id is still enough to find the fragment the failure was about.
    """
    return {
        "capability": CreekCapability.UPLOAD.value,
        "external_id": request.external_id,
        **fields,
    }


def _log_degraded(request: VaultUploadRequest, fields: Mapping[str, object]) -> None:
    """Record a failed upload at WARNING with a static message.

    The exception is deliberately neither formatted into the message nor passed
    as ``exc_info``: its text may quote the document or the vault's own prose,
    and this record is the one place either would otherwise escape.
    """
    _LOGGER.warning(_DEGRADED_EVENT, extra=_log_extra(request, fields))


def _log_stored(request: VaultUploadRequest, result: VaultUploadResult) -> None:
    """Record a durable upload at INFO, carrying which action the vault took.

    INFO rather than WARNING because nothing is wrong. The action is worth
    keeping because it is how an operator sees that a re-uploaded document
    edited its existing fragment instead of creating a second one. A transport
    that does not report an action logs ``None``, which honestly says "the vault
    did not say".
    """
    action = result.action.value if result.action is not None else None
    _LOGGER.info(_UPLOADED_EVENT, extra=_log_extra(request, {"action": action}))


async def _try_upload(
    client: CreekVaultClient, request: VaultUploadRequest
) -> VaultUploadResult | VaultUploadOutcome:
    """Attempt an upload, answering with the result or the outcome the failure earns.

    A :class:`CreekVaultError` (the seam's normalized transport failure) and a
    ``stored=False`` result both end the attempt here, as a finished outcome the
    caller returns rather than a raise or a fabricated ref. The failing outcome
    is returned instead of a bare ``None`` because not every failure means the
    same thing to the user -- see :func:`_failed_outcome_for` -- and only this
    frame still holds the error that decides which.

    Each path logs its own reason on the way out, because this is where the
    document is dropped and nothing downstream will hear of it again. A name
    conflict (#3869) is no failure: the vault refused to replace a different
    document, as asked, so it is logged at INFO and answered as a question.
    """
    try:
        result = await client.upload(request)
    except CreekVaultDocumentExistsError:
        _LOGGER.info(_NAME_CONFLICT_EVENT, extra=_log_extra(request, {}))
        return _NAME_CONFLICT_OUTCOME
    except CreekVaultError as error:
        _log_degraded(request, _degrade_fields(error))
        return _failed_outcome_for(error)
    if isinstance(result, VaultStagedUpload):
        _LOGGER.info(_STAGED_EVENT, extra=_log_extra(request, {}))
        return VaultUploadOutcome(
            status=VaultUploadStatus.STAGED, vault_ref=None, tags=(), job_id=result.job_id
        )
    if not result.stored:
        _log_degraded(request, {"reason": UploadDegradeReason.NOT_STORED.value})
        return _DEGRADED_OUTCOME
    _log_stored(request, result)
    return result


def _upload_request_for(
    document: UploadedDocument, tier_ceiling: VaultTierCeiling
) -> VaultUploadRequest:
    """Build the seam's request for one document at the tier its owner chose.

    Both the document's ``tier`` and the write ``tier_ceiling`` are the resolved
    tier, so the vault stores at exactly the depth the uploader chose -- never
    widened so a call can succeed, and never narrowed.

    Built before the vault is probed, and deliberately: nothing here touches the
    network, and having the request in hand is what lets the withheld path below
    log which upload it withheld.
    """
    return VaultUploadRequest(
        external_id=upload_external_id(document.owner_user_id, document.filename, document.source),
        filename=document.filename,
        content_base64=document.content_base64,
        tier=tier_ceiling,
        tier_ceiling=tier_ceiling,
        created_at=document.created_at,
    )


def _expressible_on_the_wire(tier_ceiling: VaultTierCeiling) -> bool:
    """Return whether ``tier_ceiling`` has a spelling Creek's ``/v1`` can carry.

    Asked *through* :func:`~domain.creek_vault.wire_ceiling_for` rather than by a
    membership test of this module's own. That function is the single door
    between adepthood's three tiers and the two Creek publishes, and a second
    reading of the same rule is how two readings of it come to disagree -- which
    on this seam would mean an intimate document filed at a depth its owner never
    chose.
    """
    try:
        wire_ceiling_for(tier_ceiling)
    except CreekCeilingUnrepresentableError:
        return False
    return True


@runtime_checkable
class _ReportsDegradeReason(Protocol):
    """A client that remembers why its last handshake degraded (the HTTP adapter)."""

    @property
    def last_degrade_reason(self) -> HandshakeDegradeReason | None:
        """Why the last handshake degraded, or ``None``."""


def _probe_timed_out(client: CreekVaultClient) -> bool:
    """Whether ``client``'s last probe degraded because the vault was too slow."""
    return (
        isinstance(client, _ReportsDegradeReason)
        and client.last_degrade_reason is HandshakeDegradeReason.TIMED_OUT
    )


def _vault_refusal(client: CreekVaultClient) -> VaultUploadOutcome | None:
    """Name what the probe found stops the upload, or ``None`` if nothing does.

    An unreachable vault and a vault that cannot take files are separated because
    they are separate problems with separate fixes, and the person holding the
    document needs to be told which one they have.

    Gated on UPLOAD specifically, never on JOURNAL: a vault that takes journal
    text has said nothing about whether it takes files, and treating one as the
    other would put a user's document on the wire toward a surface that never
    claimed it.

    The probe itself is :func:`store_upload`'s, so the handshake it returns can
    also say what the vault offers a conflicting name (#3869).

    A probe that *timed out* is a vault that is there and too slow, not one that
    is absent (#3852), so it answers the wait rather than "connect or fix your
    vault". A refused connection, a 5xx, or a vault reporting itself down stays
    unavailable.
    """
    if not client.is_available():
        if _probe_timed_out(client):
            return _UNRESPONSIVE_OUTCOME
        return _UNAVAILABLE_OUTCOME
    if not client.supports(CreekCapability.UPLOAD):
        return _UNSUPPORTED_OUTCOME
    return None


async def store_upload(
    client: CreekVaultClient, document: UploadedDocument, /
) -> VaultUploadOutcome:
    """Forward one document to the vault, degrading every vault failure to an outcome.

    Two things propagate rather than degrade, and both are refusals of the
    request itself rather than failures of the vault:

    * ``ValueError`` from :func:`~domain.creek_vault.tier_ceiling_for` for an
      unknown classification (step 1).
    * :class:`~services.creek_vault_upload_limits.ManagedUploadTooLargeError`
      (also a ``ValueError``) from the adapter, for a managed-vault document
      whose encoded request exceeds the replay ceiling (#3051). Nothing was
      sent, and a retry cannot succeed, so it is not an outcome: the router
      answers it as ``413 managed_document_too_large``. While the operator has
      suspended vault sends that refusal yields to the suspension, which
      degrades like any other unsent call (#3618).

    The order of checks is load-bearing:

    1. :func:`~domain.creek_vault.tier_ceiling_for` resolves the tier, raising
       ``ValueError`` (fail closed) for an unknown classification -- this
       propagates, since an unrecognized tier must never widen to OPEN.
    2. A tier Creek's wire cannot express stops here, before the vault is
       contacted at all, exactly as the journal write withholds an intimate entry
       before its client is touched. Today that is ``intimate`` and only
       ``intimate``. The status is the one that promises no retry, because none
       is possible: ``UploadRequest.tier`` is typed to the two ceilings a remote
       caller may name, so this is a fact about the contract rather than about
       today's weather.
    3. A handshake probes the vault -- see :func:`_vault_refusal`.
    4. The upload runs. A vault busy for now answers
       :attr:`VaultUploadStatus.VAULT_BUSY` with a wait (#3770), and one that never
       answered :attr:`VaultUploadStatus.VAULT_UNRESPONSIVE` (#3852). A mishap during it degrades to
       :attr:`VaultUploadStatus.DEGRADED`; a capability withdrawn under us, or a
       route refused to our version, lands on
       :attr:`VaultUploadStatus.CAPABILITY_UNSUPPORTED` alongside step 3. See
       :func:`_failed_outcome_for` for why those two are not the same sentence.
    4a. How the upload is sent follows the writer's ``on_conflict`` choice for a
       name that may hold a different document (#3869) -- see
       :func:`_store_as_chosen`. A refused replacement answers
       :attr:`VaultUploadStatus.NAME_CONFLICT`, with nothing stored.
    5. On a durable upload the call returns :attr:`VaultUploadStatus.ACCEPTED`
       with the fragment ref and whatever tags the vault's own pipeline assigned.
       A busy vault serving Creek 0.59 that kept the document to file later
       answers :attr:`VaultUploadStatus.STAGED` with its ``job_id`` (#4006):
       pending, never accepted, until :mod:`services.staged_uploads` reads the
       job's end.

    Never raises :class:`~domain.creek_vault.CreekVaultError`: for every vault
    failure the router answers the user from the status alone.
    """
    tier_ceiling = tier_ceiling_for(document.classification)
    request = _upload_request_for(document, tier_ceiling)
    if not _expressible_on_the_wire(tier_ceiling):
        _log_degraded(request, {"reason": UploadDegradeReason.CEILING_UNREPRESENTABLE.value})
        return _UNSUPPORTED_OUTCOME
    # A document sent as part of a Seed run reuses the run's handshake while it
    # is fresh rather than probing again (#3770, services.upload_handshake_memo).
    handshake = await UPLOAD_HANDSHAKE_MEMO.prepare(
        client, owner_user_id=document.owner_user_id, run_id=document.run_id
    )
    refusal = _vault_refusal(client)
    if refusal is not None:
        return refusal
    return await _store_as_chosen(client, request, document, handshake)


async def _store(
    client: CreekVaultClient, request: VaultUploadRequest, document: UploadedDocument
) -> VaultUploadOutcome:
    """Send ``request`` once and answer the outcome it earned."""
    attempt = await _try_upload(client, request)
    if isinstance(attempt, VaultUploadOutcome):
        if attempt.status not in _PROBE_KEEPING_STATUSES:
            UPLOAD_HANDSHAKE_MEMO.forget(
                client, owner_user_id=document.owner_user_id, run_id=document.run_id
            )
        return attempt
    return VaultUploadOutcome(
        status=VaultUploadStatus.ACCEPTED, vault_ref=attempt.vault_ref, tags=attempt.tags
    )


async def _store_as_chosen(
    client: CreekVaultClient,
    request: VaultUploadRequest,
    document: UploadedDocument,
    handshake: HandshakeResult,
) -> VaultUploadOutcome:
    """Upload as the writer chose for a name that may hold a different document (#3869).

    ``REPLACE`` -- and an absent choice -- is today's request, byte for byte.
    ``ASK`` and ``KEEP_BOTH`` need Creek 0.57's refusal to replace. A vault that
    does not list 0.57 cannot say whether a name is taken: ``ASK`` is then sent
    today's request and answered as today, and ``KEEP_BOTH`` stores nothing,
    because storing it would replace the very document the writer chose to keep.
    """
    choice = document.on_conflict
    if choice is UploadOnConflict.REPLACE:
        return await _store(client, request, document)
    if not refuses_existing_documents(handshake):
        if choice is UploadOnConflict.KEEP_BOTH:
            return _UNSUPPORTED_OUTCOME
        return await _store(client, request, document)
    refusing = replace(request, if_exists=UploadIfExists.REFUSE)
    if choice is UploadOnConflict.ASK:
        return await _store(client, refusing, document)
    return await _keep_both(client, refusing, document)


async def _keep_both(
    client: CreekVaultClient, refusing: VaultUploadRequest, document: UploadedDocument
) -> VaultUploadOutcome:
    """Store beside a different document under the first free sibling name.

    Each name is tried under its own ordinary loose identity, refusing to
    replace, so it settles on the first name that is free (``created``) or
    already holds these bytes (``unchanged``) -- which is why keeping the same
    file twice lands on the same sibling and never makes a third copy. A
    conflict tries the next name; any other outcome ends the search as it is.
    The names exhausted answer ``name_conflict``, with nothing stored.
    """
    for filename in keep_both_names(document.filename):
        attempt = replace(
            refusing,
            filename=filename,
            external_id=upload_external_id(document.owner_user_id, filename),
        )
        outcome = await _store(client, attempt, document)
        if outcome.status is VaultUploadStatus.NAME_CONFLICT:
            continue
        if outcome.status in _SENT_UNDER_SIBLING_STATUSES and filename != document.filename:
            return replace(outcome, stored_as=filename)
        return outcome
    return _NAME_CONFLICT_OUTCOME
