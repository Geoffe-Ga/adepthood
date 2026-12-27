"""Pure domain seam for the Creek Vault client.

This module holds the vocabulary and value types adepthood uses to talk to an
optional Creek Vault confidential-compute enclave, and *nothing else*: no
FastAPI, no SQLModel/DB, no ``httpx``. Mirroring :mod:`domain.resonance`, the
transport lives behind an injected :class:`CreekVaultClient` protocol so the
concrete adapter (``services.creek_vault_client``) can be swapped, faked, or
absent entirely without this module ever importing a network or persistence
dependency.

The governing principle is **graceful degradation**: no feature adepthood ships
today depends on a vault being present. Every value type here is designed so a
missing, unreachable, or capability-poor vault collapses to a well-defined
"unavailable" state rather than an error the caller must special-case.

Three invariants are load-bearing and deliberately encoded in the types:

* **Fail closed on tier.** :func:`tier_ceiling_for` raises rather than defaulting
  to :attr:`VaultTierCeiling.OPEN` for an unknown classification. Silently
  widening a tier would let sensitive content leave under a looser ceiling than
  the writer chose -- the opposite of "you choose your depth."
* **Intimate is unspellable on the wire.** :class:`VaultTierCeiling` is
  adepthood's vocabulary and carries ``INTIMATE``; :class:`WireTierCeiling` is
  the narrower one Creek's ``/v1`` publishes and cannot name it at all. Every
  request header is typed on the latter, and :func:`wire_ceiling_for` is the
  only door between them -- so intimate content leaving under a ceiling nobody
  can express is a type error rather than a review someone has to remember.
* **Privacy over debuggability.** The error hierarchy exists so the service layer
  can normalize any transport failure to :class:`CreekVaultUnavailableError`
  *without* echoing the entry body or an API key into the message.

Cross-references ``docs/creek-vault-mcp-contract.md`` for adepthood's own tier
and ontology mapping (notably the ``PUBLIC``/``OPEN`` name mismatch); Creek's
published contract, which that document points at, owns the wire shapes.
"""

from __future__ import annotations

import enum
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from http import HTTPStatus
from typing import Final, NoReturn, Protocol
from uuid import UUID

from domain.vault_access_log import CreekVaultAccessLogClient
from domain.vault_export import VaultExportPage
from domain.vault_letter_beside import VaultLetterBeside
from domain.vault_past_notes import VaultPastNote
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import (
    CreekVaultPraxisClient,
    VaultPraxisKind,
    VaultPraxisStatus,
)
from domain.vault_related import VaultRelatedThread, VaultReplyVoice

# Semantic contract version adepthood presents at handshake and compares against
# what a vault advertises. A major-version mismatch degrades to unavailable
# rather than risking a call under an incompatible surface.
#
# It matches Creek `main` (0.22), and it moves only in lockstep with the vault
# it talks to -- read this before moving it again:
#
# 1. `supported_contract_minors` is a property of the **deployed** vault, not of
#    Creek's `main`, and Creek refuses any minor that list does not name
#    exactly. Declaring a minor the deployed image does not serve fails *every*
#    handshake with `incompatible_version` (Creek-Vault#1888 was that outage, at
#    0.18). This pin moved to 0.22 together with the managed vault's re-image to
#    Creek `main` at c72f4362 -- the image that serves `/mcp` for epic
#    Creek-Vault#1961, whose window runs from 0.2 up to 0.22; the next move
#    belongs to the next re-image, not to whichever PR notices a gap.
# 2. What 0.19-0.22 add, and what adepthood does with each:
#    - `rate_limited` (0.19, `PROVENANCE_SINCE_MINOR`) on reflections, and on
#      letters from 0.21 (`LETTER_RATE_LIMITED_SINCE_MINOR`). Consumed: we are
#      at or above both gates, so a cap on either model-backed route now reaches
#      us as `429 rate_limited` -- a coded wait, `CreekVaultRateLimitedError`
#      carrying `VaultErrorCode.RATE_LIMITED` -- rather than being downgraded to
#      `503 temporarily_unavailable` (Creek-Vault#1903 step 6).
#    - `inference_source` (0.19) on reflection, letter and classification
#      answers. Consumed on reflections and letters (#3483): it is the vault's
#      receipt for the route that answered, and `request_key:<vendor>` is the
#      only evidence that a relayed writer key paid (`domain.vault_inference_route`).
#      `inference_pool` (0.19) on the handshake is parsed and ignored;
#      `tests/test_creek_contract_0_21.py` pins both.
#    - `keyless_inference` (0.20) on the handshake. Consumed (#3501, owner
#      decision 2026-10-21): a vault-bound pass carrying no key its vault will
#      spend, against a vault reporting `false`, is refused `402
#      vault_key_required` before any charge (`services.vault_byok`).
#    - `agent-activity` (0.22, Creek-Vault#1968): `GET /v1/agent-activity`, the
#      content-free projection of the vault's MCP audit chain. Consumed by the
#      Settings "Recent activity" list (#3535) through
#      `CreekVaultClient.agent_activity`; `tests/test_creek_contract_0_22.py`
#      pins the move.
# 3. Optional later minors are declared per call, never by moving this pin:
#    `reading-recommendations` declares 0.25 (`_READING_CALL`), and the job
#    status poll declares 0.26 -- whose failed job names `failure_code`
#    `request_key_rejected` (Creek-Vault#1877, #3595) -- only to a vault whose
#    handshake lists 0.26 (`JOB_FAILURE_CODE_SINCE_MINOR`); an older vault keeps
#    hearing 0.22. `tests/test_creek_contract_0_26.py` pins that negotiation.
#    It declares 0.29 instead -- whose failed job can also name a transient
#    `busy` -- to a vault listing 0.29 (#3710, `test_creek_contract_0_29_busy.py`).
#    The owner export (`GET /v1/export`, Creek-Vault#2033, #3579) declares 0.27
#    the same way (`VAULT_EXPORT_SINCE_MINOR`), and only to a vault that both
#    advertises `export` and lists 0.27; `tests/test_creek_contract_0_27_export.py`
#    pins it. The reflection and letter calls declare 0.28 -- which answers a
#    writer key its vendor refused as `424 request_key_rejected` instead of `503
#    temporarily_unavailable` -- only to a vault listing 0.28
#    (`domain.vault_key_rejection`). Creek gates nothing else on those two
#    routes above 0.21, so the declaration changes no answer they rely on;
#    `tests/test_creek_contract_0_28.py` pins it. They declare 0.36 instead --
#    the owner's own voice (0.35) and the related praxis, eddies and threads
#    (0.36, `domain.vault_related`, #3778) -- to a vault listing 0.36; a vault
#    listing neither keeps the Higher Self's voice.
#    `tests/test_creek_contract_0_36_related_voice.py` pins it. The pipeline
#    status read (`GET /v1/pipeline/status`, Creek-Vault#2124, #3775) declares
#    0.34 only to a vault listing 0.34 (`PIPELINE_STATUS_SINCE_MINOR`); an older
#    vault is asked nothing and the dashboard says it needs an update.
#    `tests/test_creek_contract_0_34_pipeline_status.py` pins it. The same read
#    declares 0.37 instead -- whose answer adds whole-corpus stage `totals`
#    (Creek-Vault#2147, #3795, `PIPELINE_TOTALS_SINCE_MINOR`) -- to a vault
#    listing 0.37; `tests/test_creek_contract_0_37_pipeline_totals.py` pins it.
#    The two praxis reads (`GET /v1/praxis` and `/v1/praxis/{praxis_id}`,
#    Creek-Vault#2184, #3908) declare 0.49 only to a vault that advertises
#    `praxis` and lists 0.49 (`PRAXIS_PAGES_SINCE_MINOR`); any other vault is
#    asked nothing and Your Corpus keeps its praxis count alone.
#    `tests/test_creek_contract_0_49_praxis.py` pins it.
#    The access-log read (`GET /v1/access-log`, Creek-Vault#2210/#2213, #3886)
#    declares 0.54 to a vault listing it and 0.53 otherwise, only to a vault that
#    advertises `access-log`; `tests/test_creek_contract_0_53_access_log.py`
#    pins it. The bundle upload (`POST /v1/upload-bundles`, Creek-Vault#2309,
#    #3884) declares 0.58 only to a vault that advertises `upload-bundle` and
#    lists 0.58 (`UPLOAD_BUNDLE_SINCE_MINOR`); any other vault is sent nothing.
#    `tests/test_creek_contract_0_58_upload_bundle.py` pins it.
#    The completion check (`POST /v1/completion-checks`, Creek-Vault#2392, #4159)
#    declares 0.66 only to a vault that advertises `completion-checks` and lists
#    0.66 (`COMPLETION_CHECKS_SINCE_MINOR`); any other vault is sent nothing and
#    the entry reads as not checked.
#    `tests/test_creek_contract_0_66_completion_checks.py` pins it.
CONTRACT_VERSION = "0.22.0"


class CreekCapability(enum.StrEnum):
    """The vault capabilities adepthood may call, keyed by their wire names.

    A vault advertises the subset it supports in its capability document;
    adepthood must never assume a capability exists without first seeing it
    there. Values are the ``creek.``-prefixed names the vocabulary was minted
    with, and they stay that way because they are what adepthood's own telemetry
    and error messages are keyed by -- they are this app's name for each
    capability rather than a claim about how it is reached.

    ``DRIVE_CONNECTOR`` and ``PIPELINE`` are Creek's 0.9 and 0.10 additions, and
    they are members here for one reason only: adepthood must be able to *name*
    every capability a conformant vault advertises, or an advertised capability
    is silently dropped at the parse boundary and no telemetry ever says so.
    Naming is not calling -- neither has a route, a client method, or a caller in
    adepthood today, so :meth:`supports` reporting one of them true means the
    vault offers it, not that adepthood can use it.

    ``PIPELINE`` is deliberately *not* folded into ``CLASSIFY``. Creek's pipeline
    is a whole-vault classify-and-link pass that names no fragment; ``CLASSIFY``
    is adepthood's own per-entry concept with an unratified request shape that
    :meth:`HttpCreekVaultClient.classify` still refuses. Mapping the wire name
    onto it would make ``supports(CLASSIFY)`` answer true for a call that always
    raises. ``VOICE_DRAFTS`` is different: contract 0.15 publishes the
    AI-attributed draft resource specifically for this consumer, so adepthood
    both names and calls it without routing model prose through ``UPLOAD``.
    ``LETTERS`` (contract 0.17) is the vault writing a margin note's letter
    itself and storing it as one of those Voice Drafts, so a vault-bound
    writer's first letter is answered by their vault and never by the app's
    provider (#3203). ``AGENT_ACTIVITY`` (contract 0.22) is the content-free
    list of what agents asked the vault for, which Settings renders under the
    agents a person approved (#3535): who, which tool, when and whether it was
    admitted -- never an argument and never a result. ``EXPORT`` (contract
    0.27) is the owner's paged export of everything the vault holds of theirs,
    which "Export my data" hands back to a managed-vault writer (#3579).
    ``PRAXIS`` (contract 0.49) is the writer's ``04-Praxis`` pages, listed and
    opened on Your Corpus (#3908). ``ACCESS_LOG`` (contract 0.53, with
    operator-grant reasons from 0.54) is the vault's content-free, separately
    chained record of every call that reached it, which the app copies into
    its own append-only table and shows the writer as "Who has read your
    Corpus" (#3886). ``UPLOAD_BUNDLE`` (contract 0.58) is one ZIP of a
    folder's small documents filed member by member, each exactly as a lone
    ``UPLOAD`` of it would have been (#3884). ``COMPLETION_CHECKS`` (contract
    0.66) is a model in the vault reading which tracked habits and practices an
    entry says were done, so a vault-bound writer is offered them (#4159).
    """

    HANDSHAKE = "creek.handshake"
    JOURNAL = "creek.journal"
    JOURNAL_WITHDRAW = "creek.journal_withdraw"
    UPLOAD = "creek.upload"
    SAVE = "creek.save"
    CLASSIFY = "creek.classify"
    REFLECT = "creek.reflect"
    WHEEL = "creek.wheel"
    DRIVE_CONNECTOR = "creek.drive_connector"
    PIPELINE = "creek.pipeline"
    VOICE_DRAFTS = "creek.voice_drafts"
    LETTERS = "creek.letters"
    AGENT_ACTIVITY = "creek.agent_activity"
    READING_RECOMMENDATIONS = "creek.reading_recommendations"
    EXPORT = "creek.export"
    PRAXIS = "creek.praxis"
    ACCESS_LOG = "creek.access_log"
    UPLOAD_BUNDLE = "creek.upload_bundle"
    VOICE_PROFILES = "creek.voice_profiles"
    COMPLETION_CHECKS = "creek.completion_checks"


class VaultTierCeiling(enum.StrEnum):
    """Creek's privacy tier ceiling, applied before every vault call.

    Adepthood owns the mapping from its own ``JournalClassification`` onto this
    enum and labels each call honestly; Creek's router enforces the ceiling at
    the transport boundary. Note the ``OPEN`` name: it is Creek's word for what
    adepthood calls ``PUBLIC`` (see the contract's tier-mapping table).
    """

    OPEN = "open"
    PERSONAL = "personal"
    INTIMATE = "intimate"


class WireTierCeiling(enum.StrEnum):
    """The subset of :class:`VaultTierCeiling` Creek's ``/v1`` wire can express.

    Creek caps every *network* consumer below intimate -- the boundary is the
    network, not the tier -- so the two members here are the only ceilings a
    remote caller may declare, and its own wire enum has exactly these two. A
    separate type rather than a comment saying so: adepthood's
    :class:`VaultTierCeiling` carries an ``INTIMATE`` member that has no wire
    spelling at all, and a type with no way to name it is the only guard that
    cannot be forgotten. Everything that builds a request header is typed on
    *this* enum, so putting an intimate ceiling on the wire is a type error
    rather than a mistake caught at runtime -- and :func:`wire_ceiling_for` is
    the one door between the two vocabularies.

    Values are the wire strings Creek reads out of ``X-Creek-Tier-Ceiling``, so
    they are contract and must not be reworded.
    """

    OPEN = "open"
    PERSONAL = "personal"


# Maps a journal classification *string* onto its tier ceiling. Keyed by the raw
# ``JournalClassification`` values (not the enum) so this domain module stays
# free of DB/model imports, exactly as :mod:`domain.resonance` keeps ``VALID_KINDS``
# as literals. A drift-guard test imports ``JournalClassification`` and asserts
# this key set matches, so the two can never silently diverge.
TIER_CEILING_BY_CLASSIFICATION: Mapping[str, VaultTierCeiling] = {
    "public": VaultTierCeiling.OPEN,
    "personal": VaultTierCeiling.PERSONAL,
    "intimate": VaultTierCeiling.INTIMATE,
}


def tier_ceiling_for(classification: str) -> VaultTierCeiling:
    """Resolve a journal classification to its Creek tier ceiling, failing closed.

    Raises :class:`ValueError` for any unknown or empty classification rather
    than defaulting to :attr:`VaultTierCeiling.OPEN`. Defaulting to the loosest
    ceiling on unrecognized input would let content leave the app under a looser
    privacy tier than the writer chose -- so the safe answer to "I don't know
    this tier" is to refuse the call, not to widen it.
    """
    try:
        return TIER_CEILING_BY_CLASSIFICATION[classification]
    except KeyError:
        raise ValueError(f"unknown journal classification: {classification!r}") from None


# The smallest value that can name a person. User ids are assigned from a
# positive sequence, so anything at or below this floor names nobody -- which is
# what lets :func:`resolve_vault_owner` refuse ``0`` without special-casing it.
_LOWEST_USER_ID = 1

# The only spelling of a user id this binding accepts: ASCII digits, nothing
# else. ``int`` is considerably more generous -- it reads ``1_0`` as ten, ``+7``
# as seven, and every Unicode decimal digit as its numeric value, so an
# ARABIC-INDIC or FULLWIDTH seven is just as much a seven to it. None of that is
# wrong arithmetic; it is the wrong *contract* for a value an operator reads back
# to confirm. A binding whose rendered text and parsed meaning can disagree is
# one nobody can audit by looking at it, and this is the setting that decides
# whose journal a shared corpus accumulates. Narrowing here only ever rejects
# spellings no operator meant to type. (The confusables themselves are named
# rather than shown: the lint that forbids them in source is the same instinct
# this pattern encodes.)
_ASCII_USER_ID = re.compile(r"\A[0-9]+\Z")


def resolve_vault_owner(raw: str | None) -> int | None:
    """Read the single adepthood user a configured vault belongs to, or nobody.

    Adepthood reaches a vault with one deployment-wide identity, so everything it
    replicates lands in one corpus and every answer the vault grounds is drawn
    from that same corpus. The contract carries no tenant of any kind, so the
    only way that corpus can stay one person's is for the deployment to name the
    person: this parses that binding, and ``None`` means the vault is nobody's
    and therefore no one's to write into or read from.

    It fails closed for the same reason :func:`tier_ceiling_for` does, with a
    higher price for guessing. An unparseable ceiling would widen one entry's
    tier; an unparseable owner would decide *whose* journal a shared corpus
    accumulates, so anything that is not plainly a user id resolves to nobody and
    the whole deployment degrades to its local pipeline.

    ``0`` is refused explicitly rather than by accident. It parses, so a check
    that only rejected unreadable text would admit it -- and ``0`` is the
    commonest way an unset numeric variable is spelled, by a default in a
    template, by an integer cast of an empty string, by an orchestrator filling a
    blank. Ids are assigned from a positive sequence (:data:`_LOWEST_USER_ID`),
    so no user is ever ``0`` and admitting it could only ever bind a vault to a
    person who does not exist -- or, worse, to whoever a future sequence hands
    that id to. Negatives are refused on the same reasoning.

    The digits themselves are matched before they are converted
    (:data:`_ASCII_USER_ID`), rather than left to ``int``, whose generosity is
    the wrong contract here: it would silently read ``1_0`` as ten and any
    Unicode decimal digit as its value, so a binding could parse as a user
    nobody would guess from reading it. Surrounding whitespace is still
    forgiven, since it survives a copy-paste and changes nothing about which id
    is named.
    """
    if raw is None:
        return None
    candidate = raw.strip()
    if not _ASCII_USER_ID.match(candidate):
        return None
    owner = int(candidate)
    if owner < _LOWEST_USER_ID:
        return None
    return owner


class VaultErrorCode(enum.StrEnum):
    """The machine-readable failure vocabulary a vault may answer an error with.

    Nine of the eleven codes Creek publishes, and deliberately still closed: these
    are the *only* strings the adapter may ever parse out of a vault response.
    Anything else -- a newer code, a typo, or a hostile string smuggling control
    characters toward a log -- is dropped on the floor rather than stored or
    rendered, so a vault can never choose what text appears in adepthood's
    exceptions or telemetry. That drop-unknown-strings property is exactly as it
    was when the vocabulary was smaller; widening the set widens what we can
    classify, never what a vault may put in front of an operator.

    Two of the three published codes absent are deliberately so:
    ``unauthenticated`` and ``internal_error``. Neither adds anything a member
    would be read for: a refused credential already classifies from its status
    class alone, and so does a server fault, so parsing either code would only
    give two spellings of a decision already made.

    ``UNSUPPORTED_SOURCE`` (0.8, ``POST /v1/uploads`` only) is the #3771
    addition: a ``415`` saying the file is not something the vault ingests as a
    document. Before it had a member it classified from its 4xx status as an
    uncoded contract error, which the upload path answered ``degraded`` -- an
    invitation to resend a file the vault will refuse every time. It is a
    contract code like ``invalid_request``, and last so the order of the others
    does not move.

    ``RATE_LIMITED`` is the 0.19 addition, and the only member that is not
    about the request or the vault itself: it is the relayed model-call cap, a
    wait rather than an outage. It is last so the pinned order of the others
    does not move.

    Values are the wire strings, so they are contract and must not be reworded
    casually, and the member order is pinned by a test.
    """

    INVALID_REQUEST = "invalid_request"
    UNSUPPORTED_CAPABILITY = "unsupported_capability"
    INCOMPATIBLE_VERSION = "incompatible_version"
    TEMPORARILY_UNAVAILABLE = "temporarily_unavailable"
    PRIVACY_REFUSED = "privacy_refused"
    NOT_FOUND = "not_found"
    UNAVAILABLE = "unavailable"
    RATE_LIMITED = "rate_limited"
    UNSUPPORTED_SOURCE = "unsupported_source"


#: The static message a suspended vault send carries: content-free by design.
VAULT_SEND_SUSPENDED_MESSAGE = "creek vault content sends are suspended by the operator"


class CreekVaultError(RuntimeError):
    """Base type for every Creek Vault failure callers should degrade on.

    Subclasses ``RuntimeError`` so a caller can catch one vault-agnostic type.
    Only genuine vault-seam failures normalize to this hierarchy; an unrelated
    internal bug propagates unchanged so the real defect is not masked.
    """


class CreekVaultUnavailableError(CreekVaultError):
    """A configured vault could not service a call (a transport failure).

    The service layer raises this in place of the underlying transport
    exception. Its message is deliberately static and capability-named -- it
    must never interpolate the entry body or an API key, since exception
    strings surface in logs and tracebacks (privacy invariant).

    ``code`` carries the vault's own reason when it named one we recognize, and
    it lives on *this* type rather than on :class:`CreekVaultContractError`
    because the codes it can hold (``unavailable``, ``temporarily_unavailable``)
    are the vault reporting on **itself** rather than faulting the call we made.
    It defaults to ``None``, which is what every purely transport-level failure
    leaves it as: nothing answered, so nothing named a reason.

    ``retry_after_seconds`` is the wait the answer's ``Retry-After`` header
    named, in whole seconds, when it named one this adapter could read (#3770).
    Only a number survives: the header is read as delta-seconds and nothing
    else, so no vault-chosen text rides on the exception. ``None`` means no wait
    was named -- every transport failure, and every answer without the header.
    """

    def __init__(
        self,
        message: str,
        *,
        code: VaultErrorCode | None = None,
        retry_after_seconds: int | None = None,
    ) -> None:
        """Store the static message, the vault's known code, and any wait it named."""
        super().__init__(message)
        self.code = code
        self.retry_after_seconds = retry_after_seconds


class CreekVaultRateLimitedError(CreekVaultUnavailableError):
    """The destination this call would have reached refused to admit it: a wait, not an outage.

    **Relayed, never minted.** The vault keeps no hourly or in-flight counter
    of its own, so the refusal is the shared inference pool's ``429`` or one
    from whichever vendor the call reached -- the writer's own request key, or
    an operator's cloud key on a self-hosted vault. Whether that budget is
    scoped per vault or per account is a pool-side fact Creek's contract does
    not publish, so this type does not claim it either.

    What *is* provable, and is the load-bearing part: the cap is **one budget
    across both model-backed routes**, not one per route.
    ``POST /v1/reflections`` and ``POST /v1/letters/{external_id}`` resolve the
    one ``generation`` stage through the same provider chokepoint, and the
    request
    Creek sends the pool carries no route, verb or capability -- so a per-route
    budget cannot exist even in principle, and a writer held at the cap is held
    at it on both in the same second. Creek reports it identically on both from
    contract 0.21 (``429 rate_limited`` with ``Retry-After: 60``,
    Creek-Vault#1903 step 6), and this is adepthood's side of that: one type,
    raised from one place, so the two routes cannot tell a writer two different
    stories about one limit.

    **Raised for any ``429`` on any ``/v1`` call**, not only on those two
    routes. Creek's model-call cap is its principal cause rather than its only
    one: a ``429`` shed by an intermediary that never reached the vault's error
    vocabulary arrives here too, and is still a wait. What it is *not* is
    Creek's two concurrency limits, which shed as ``temporarily_unavailable``
    with a ``503`` on every route whatever the minor -- they are about how many
    requests that process is carrying, not about an allowance.

    **What the pin buys.** Creek downgrades a capped *reflection* to ``503
    temporarily_unavailable`` for a caller declaring a minor below ``0.19``,
    and a capped *letter* the same way below ``0.21``. :data:`CONTRACT_VERSION`
    is at ``0.21``, above both gates, so a vault cap on either route reaches us
    as ``429 rate_limited`` and is raised as this type with
    :attr:`~VaultErrorCode.RATE_LIMITED` as its ``code``. A ``503`` from a
    vault is therefore an outage again, not a cap nothing on the wire could
    distinguish from one.

    It subclasses :class:`CreekVaultUnavailableError` rather than sitting
    beside it, which is the whole of the design. A cap *is* a reason the call
    did not land, so every caller that already degrades on an absent vault
    keeps degrading untouched -- the narrowing costs no call site anything --
    and only a caller that wants to show a wait rather than an outage has to
    know the difference. :class:`~services.creek_vault_telemetry.VaultCallTimedOutError`
    is the same shape for the same reason, and the same observer redeems both:
    :attr:`~services.creek_vault_telemetry.VaultTelemetryOutcome.RATE_LIMITED`
    is what keeps a shedding vault from reading like an absent one on a
    dashboard. Without that row the narrowing would buy nothing today, since
    the letters service records one ``vault_error`` reason for any vault error
    and the read path collapses every availability fault into one degrade
    reason.

    It is never a :class:`CreekVaultContractError`: a cap says nothing about
    the request adepthood sent, and classifying it as a contract defect would
    send an operator hunting a payload bug that is not there.
    """


#: The one HTTP status Creek publishes ``rate_limited`` at, and the status an
#: intermediary sheds load with before the vault's vocabulary is ever reached.
RATE_LIMITED_STATUS = HTTPStatus.TOO_MANY_REQUESTS


def signals_rate_limit(status_code: int, code: VaultErrorCode | None) -> bool:
    """Return whether a failed vault answer is the model-call cap: a wait, not an outage.

    The vault's own ``rate_limited`` code decides it whatever status carried the
    code -- the code-first rule every classifier in the adapter follows. Absent
    that code, a ``429`` still decides it, because a shed from an intermediary
    carries no code at all and ``429`` has no competing code to be misattributed
    from. :class:`CreekVaultRateLimitedError` is what a ``True`` here raises.
    """
    return code is VaultErrorCode.RATE_LIMITED or status_code == RATE_LIMITED_STATUS


class VaultSendSuspendedError(CreekVaultUnavailableError):
    """The operator has suspended content-bearing vault requests (#3075).

    Raised by the vault adapter's single request site, before anything is put
    on the wire, for every request that carries content while
    ``PRIVACY_SUSPEND_VAULT_SEND`` is on. Content-free withdrawals and deletions
    are not refused.

    It subclasses :class:`CreekVaultUnavailableError` for the callers that
    degrade: the journal write is saved without a vault copy, and a reflection
    or upload degrades as if the vault were absent. The vault pipeline is the
    exception. Its ladders list this subclass *ahead* of its transient parent,
    so a stage ends, without further retries, on the first attempt the switch
    refuses -- fresh, retried or resumed. The refusal proves only that its own
    attempt never left the process: the run is recorded FAILED when no attempt
    could have reached the vault, and AMBIGUOUS when an earlier, unanswered
    attempt may have.
    """

    def __init__(self) -> None:
        """Carry the one static, content-free message."""
        super().__init__(VAULT_SEND_SUSPENDED_MESSAGE)


class CreekVaultContractError(CreekVaultError):
    """The vault answered, and what it refused was *our* end of the contract.

    Raised when a reachable, authenticated vault rejects the call because the
    payload we sent, the contract version we pinned, or the capability we
    claimed is wrong. That makes it a defect on adepthood's side with a concrete
    remedy (fix the request, realign the pins) -- deliberately a different type
    from :class:`CreekVaultUnavailableError`, because "the vault said no" and
    "the vault was not there" call for opposite operator responses and would be
    indistinguishable if they shared a type.

    ``code`` carries the vault's reason only when it is one of our own
    :class:`VaultErrorCode` members; an unrecognized wire string is dropped and
    leaves it ``None``. Like every error in this hierarchy the *message* must
    stay static and content-free -- exception strings reach logs and tracebacks,
    so they may never interpolate the entry body, the API key, or any
    vault-supplied text.
    """

    def __init__(self, message: str, *, code: VaultErrorCode | None = None) -> None:
        """Store the static message and, when the vault named one we know, its code."""
        super().__init__(message)
        self.code = code


class CreekCeilingUnrepresentableError(CreekVaultContractError):
    """A call was about to declare a tier ceiling Creek's wire cannot express.

    Raised by :func:`wire_ceiling_for` **before** anything is sent, so the
    refusal is adepthood's own rather than one the vault has to make for it --
    which is the whole point: the body of an intimate entry may not leave this
    process to be refused elsewhere.

    A :class:`CreekVaultContractError` because that is exactly what an operator
    should read it as: a defect in the request adepthood was building, with a
    remedy on adepthood's side. Its subtype is spelled out so the one refusal
    that means "intimate nearly went on the wire" stays greppable apart from
    every other contract fault. It inherits that type's degrade too, so a caller
    that never expected it drops the replication and keeps the user's own save
    intact rather than crashing their request.
    """


class CreekVaultPayloadError(CreekVaultError):
    """The vault answered, and its answer could not be read as the published shape.

    The third of three sibling stories, and it exists because the other two were
    being made to tell it. :class:`CreekVaultUnavailableError` means the vault
    was not there; :class:`CreekVaultContractError` means a reachable vault
    refused the call we made. This one means a reachable vault accepted the call,
    answered successfully, and sent something adepthood cannot parse as the shape
    Creek publishes -- a body that will not decode, a missing required field, or a
    declared ceiling wider than the one we were willing to accept.

    Keeping it apart is what makes a schema failure *observable* apart from vault
    absence. Folded into unavailability -- as it was -- a vault bug worth
    reporting upstream is indistinguishable from infrastructure worth restoring,
    and only one of those two is anybody's to fix.

    Same privacy discipline as the rest of the hierarchy: the message is static
    and capability-named, and never interpolates the entry body, the credential,
    or any vault-supplied string. The unreadable payload is precisely the input
    least safe to quote.
    """


class CreekVaultAuthError(CreekVaultError):
    """A reachable vault rejected our credential.

    Distinct from :class:`CreekVaultUnavailableError` on purpose: a rejected key
    is a *configuration* problem (unset, stale, or scoped wrong) that a restart
    or a retry will not cure, and reporting it as "no vault present" would hide
    a broken deployment behind the same silence as a deliberately vault-less
    one. Its message is static and capability-named for the same privacy reason
    as the rest of the hierarchy.
    """


class CreekVaultCareEscalationError(Exception):
    """A vault answered a reflection request with its care handoff instead of notes.

    **Deliberately not a** :class:`CreekVaultError`, and that is the whole point
    of the type. :class:`~services.creek_vault_reflect.VaultResonanceLLM` catches
    :class:`CreekVaultError` and answers from the cloud instead; an escalation
    caught there would override the vault's care guard with exactly the model
    prose it refused to produce, for exactly the person it refused it for. Living
    outside that hierarchy makes the escape structural rather than a matter of
    ordering an ``except``.

    **Content-free by construction.** Creek's ``reason``, its ``care_signal``
    message, and its resource list are Creek's own copy, and they are dropped at
    the adapter rather than carried here: adepthood renders only the care surface
    it has reviewed itself, so a vault may never choose the words a distressed
    person reads. Nothing is stored on the instance and nothing is passed to
    ``super().__init__``.

    The name ends in ``Error`` to satisfy the exception-naming rule every other
    type in this module follows, but an escalation is **not a failure**: it is a
    successful, published 200 answer whose content is a routing decision. It is
    raised rather than returned so it cannot be mistaken for a reflection by a
    caller that forgot to check.
    """


class CreekCapabilityUnsupportedError(CreekVaultError):
    """A call was attempted for a capability the current handshake did not advertise.

    Distinct from :class:`CreekVaultUnavailableError`: it does not mean the vault
    is down. Either a reachable vault's handshake did not offer this capability,
    or no vault is configured at all -- the local-fallback client raises it for
    every read/compute capability, since it has no vault to serve them. Either
    way the caller should fall back to its local pipeline for that one feature;
    degradation is per-capability, not all-or-nothing.
    """


# The one translation from adepthood's tier vocabulary into the narrower one
# Creek's wire speaks. Total over the two representable ceilings and *deliberately
# partial* over the third: ``INTIMATE`` is absent rather than folded onto
# ``PERSONAL``, because a mapping that quietly narrows an intimate ceiling would
# make an intimate body sendable under a tier its writer never chose -- which is
# the exact failure the wire vocabulary exists to prevent.
_WIRE_CEILING_BY_TIER: Mapping[VaultTierCeiling, WireTierCeiling] = {
    VaultTierCeiling.OPEN: WireTierCeiling.OPEN,
    VaultTierCeiling.PERSONAL: WireTierCeiling.PERSONAL,
}

# What :func:`wire_ceiling_for` refuses with. Static, like every message in this
# module: the refused ceiling is adepthood's own closed vocabulary rather than
# user text, but there is exactly one value that can reach it, so naming it would
# add nothing an operator does not already learn from the type.
_UNREPRESENTABLE_CEILING_MESSAGE = "creek vault cannot express this tier ceiling on the wire"


def wire_ceiling_for(ceiling: VaultTierCeiling) -> WireTierCeiling:
    """Translate a tier ceiling into the one Creek's wire can carry, or refuse.

    The single door between :class:`VaultTierCeiling` and
    :class:`WireTierCeiling`, and the last of the guards keeping intimate
    content off the network. The write path holds the first two -- it withholds
    an intimate entry by its classification, then again by the tier that
    classification resolves to -- and both run before any client is touched.
    This one is different in kind rather than a third copy: it sits at the
    moment a *request* is built, so it covers every capability, including the
    ones the write path knows nothing about, and it is the only one that would
    still catch a caller reaching the adapter directly.

    Raises :class:`CreekCeilingUnrepresentableError` rather than narrowing to
    :attr:`WireTierCeiling.PERSONAL`, for the reason
    :func:`tier_ceiling_for` fails closed: a translation that widened or
    narrowed on its own would move content across a boundary the writer chose.
    """
    try:
        return _WIRE_CEILING_BY_TIER[ceiling]
    except KeyError:
        raise CreekCeilingUnrepresentableError(_UNREPRESENTABLE_CEILING_MESSAGE) from None


class VaultKeyProvider(enum.StrEnum):
    """A vendor whose writer-supplied key a managed vault will spend (Creek contract 0.18).

    Creek-Vault's ADR-0015 (Creek-Vault#1873) lets a managed vault answer OPEN and
    PERSONAL work with the writer's own Anthropic or OpenAI key, sent per
    request. A vault lists the vendors it accepts in its handshake's
    ``request_key_providers``; anything else on the wire is dropped at the parse
    boundary rather than trusted.
    """

    ANTHROPIC = "anthropic"
    OPENAI = "openai"


#: What every rendering of a :class:`VaultProviderKey` shows in place of the key.
REDACTED_KEY = "<redacted>"


@dataclass(frozen=True, slots=True, eq=False)
class VaultProviderKey:
    """A writer's own provider key, held for one request on its way to their vault (#3437).

    ADR 0009's 2026-10-16 amendment: a vault-bound writer's BYOK key travels
    device -> adepthood -> vault per request, so the vault's own grounding and
    voice pipeline can write with it. This type is how it travels. ``repr`` and
    ``str`` name the vendor and redact the key, it refuses to pickle so no
    queue, cache or log record can carry it to disk, and only
    :meth:`reveal` -- called by the one header builder in
    :mod:`services.creek_vault_client` -- reads the value.

    Attributes:
        provider: The vendor the key belongs to.
    """

    provider: VaultKeyProvider
    _secret: str = field(repr=False)

    def reveal(self) -> str:
        """Return the key, for the vault request header and nothing else."""
        return self._secret

    def __repr__(self) -> str:
        """Name the vendor and redact the key."""
        return f"VaultProviderKey(provider={self.provider.value!r}, key={REDACTED_KEY})"

    def __str__(self) -> str:
        """Render exactly as :meth:`__repr__` does."""
        return self.__repr__()

    def __reduce__(self) -> NoReturn:
        """Refuse to pickle, so the key cannot be serialised anywhere.

        Raises:
            TypeError: Always.
        """
        msg = "a writer's provider key is never serialised"
        raise TypeError(msg)


@dataclass(frozen=True)
class AgentMcpDiscovery:
    """The public agent resource and its issuer, from this allocation's discovery."""

    resource: str
    authorization_server: str


@dataclass(frozen=True)
class HandshakeResult:
    """Immutable outcome of a ``creek.handshake`` negotiation.

    Carries whether the vault is usable at all (:attr:`available`), the
    negotiated ``contract``/``ontology`` versions, the advertised capability set
    (already narrowed to known :class:`CreekCapability` members), and any
    attestation evidence the caller needs to decide whether the enclave is
    trustworthy for the intimate write path. Frozen so a cached handshake cannot
    be mutated out from under later ``is_available``/``supports`` reads.
    """

    available: bool
    contract_version: str | None
    ontology_version: str | None
    capabilities: frozenset[CreekCapability]
    attestation: Mapping[str, object] | None
    #: The vendors whose writer-supplied key the vault will use for OPEN and
    #: PERSONAL work (Creek contract 0.18). Empty for a self-connected vault, an
    #: older vault, and every degraded handshake.
    request_key_providers: frozenset[VaultKeyProvider] = frozenset()
    #: Whether the vault may attempt a model call carrying no writer key
    #: (Creek contract 0.20, #3501). ``False`` is a managed vault with no shared
    #: pool, which refuses every keyless reflection; ``None`` is a vault that
    #: did not say, and changes nothing.
    keyless_inference: bool | None = None
    #: Optional authenticated discovery extension (0.24). Content stays pinned
    #: independently; absent or malformed metadata leaves the address unconfirmed.
    agent_mcp: AgentMcpDiscovery | None = None
    #: Every ``major.minor`` the vault says it will answer
    #: (``supported_contract_minors``). Kept so a call that can use a newer
    #: optional field declares that minor only to a vault that serves it. Empty
    #: on every degraded handshake.
    supported_contract_minors: frozenset[str] = frozenset()
    #: Creek 0.52's ``journal_revisions: true``; see ``domain.vault_journal_revision``.
    journal_revisions: bool = False

    def serves_minor(self, minor: str) -> bool:
        """Whether this usable vault listed ``minor`` among the ones it answers."""
        return self.available and minor in self.supported_contract_minors

    def accepts_key(self, provider: VaultKeyProvider) -> bool:
        """Whether this usable vault will spend a writer's ``provider`` key."""
        return self.available and provider in self.request_key_providers

    def refuses_keyless_inference(self) -> bool:
        """Whether this usable vault said a keyless model call cannot run here."""
        return self.available and self.keyless_inference is False

    @classmethod
    def unavailable(cls) -> HandshakeResult:
        """Return the canonical "no usable vault" result.

        Every degradation path (absent config, transport error, malformed
        payload, version mismatch) collapses to this single value so callers
        have exactly one shape to branch on for "fall back to local."
        """
        return cls(
            available=False,
            contract_version=None,
            ontology_version=None,
            capabilities=frozenset(),
            attestation=None,
        )


@dataclass(frozen=True)
class VaultIngestRequest:
    """A piece of writing plus the metadata Creek needs to store it durably.

    ``entry_id`` is the entry's stable external id: Creek keys the stored
    fragment off it, so re-sending the same id is idempotent and edits the
    fragment in place rather than duplicating it. ``tier`` is
    the entry's own privacy tier and ``tier_ceiling`` is the write ceiling the
    vault's router enforces; for a journal entry both equal the entry's tier,
    so Creek stores at exactly that tier and refuses any widening (it never
    downgrades). Frozen so the request cannot mutate between building it and
    sending it.
    """

    entry_id: int
    body: str
    tier: VaultTierCeiling
    tier_ceiling: VaultTierCeiling
    created_at: datetime
    #: The entry's revision for this write (Creek 0.52), sent only to a vault that orders them.
    revision: int | None = None


class VaultIngestAction(enum.StrEnum):
    """What the vault actually did with an upserted entry.

    Ingest is keyed off the entry's stable id, so a re-send edits one fragment
    in place instead of creating a second. That makes the outcome three-valued,
    and the distinction is worth carrying rather than flattening into "stored":
    ``UNCHANGED`` says a re-send was a no-op, ``UPDATED`` says the vault's copy
    moved, and only ``CREATED`` is a genuinely new fragment. Values are the wire
    strings the vault answers with.
    """

    CREATED = "created"
    UPDATED = "updated"
    UNCHANGED = "unchanged"


@dataclass(frozen=True)
class VaultIngestResult:
    """Outcome of an ingest attempt.

    ``stored`` is ``False`` (with ``vault_ref`` ``None``) whenever the content
    was not durably written -- notably on the local-fallback path, where the
    operator's Postgres remains the sole system of record and ingest is a no-op
    rather than an error.

    ``action`` is what the vault did with the fragment, when it says so. It
    defaults to ``None`` for the local-fallback path, which has no vault to
    report one, and for every not-stored result, so "the vault did not tell us"
    stays distinguishable from any of the three real outcomes.
    """

    stored: bool
    vault_ref: str | None
    action: VaultIngestAction | None = None


@dataclass(frozen=True)
class VaultJournalWithdrawResult:
    """Whether Creek confirmed one stable journal identity absent.

    The response deliberately carries no external id, fragment id, path, or
    prose: the caller already knows what it addressed, and the absence of those
    fields keeps the destructive operation from becoming an enumeration
    surface. ``False`` means a 2xx response could not be verified against the
    closed published confirmation shape; callers must preserve their retry
    marker and never present that as completed withdrawal.
    """

    withdrawn: bool


class VaultUploadStatus(enum.StrEnum):
    """The terminal outcome of a :func:`store_upload` attempt.

    Exactly one is always returned, and the three non-accepted values stay apart
    because each sends the user somewhere different: ``VAULT_UNAVAILABLE`` is
    "connect or fix your vault", ``CAPABILITY_UNSUPPORTED`` is "uploads do not
    work between these two versions yet", and ``DEGRADED`` is "it broke, try
    again". Values are the wire strings the API answers with, so they are
    contract and must not be reworded casually.

    ``CAPABILITY_UNSUPPORTED`` deliberately does not say *whose* version is
    behind. Either side can be: a vault too old to take files, or a vault
    offering an upload route this client recognises but cannot yet speak. What
    the user needs from the status is the same in both -- that no retry helps --
    and splitting it would add a fourth wire value every consumer of this enum
    would have to learn before it could render anything at all.

    ``VAULT_BUSY`` (#3770) is the one outcome that is a wait rather than an
    answer: the vault refused with a retryable ``503 temporarily_unavailable``
    or a ``429`` -- a classify or link pass holding its lock, or a shed in
    front of it -- kept nothing, and named (or was given) a wait. It is apart
    from ``DEGRADED`` because the advice differs: "try again" after a mishap,
    "wait this long, then send it" for a vault that is merely occupied. Last,
    so the order of the others does not move.

    ``UNSUPPORTED_SOURCE`` (#3771) is the vault refusing the file's type with
    ``415 unsupported_source``: nothing was stored, and sending the same file
    again is refused the same way. It is apart from ``DEGRADED`` because that
    one says "try again", and from ``CAPABILITY_UNSUPPORTED`` because uploads
    work -- only this file does not go. Last, after ``VAULT_BUSY``.

    ``VAULT_UNRESPONSIVE`` (#3852) is the second wait. The call went out and
    no answer came back: the upload timed out or its connection dropped, or the
    capability probe before it timed out. It is ambiguous where ``VAULT_BUSY``
    is not, because the vault may have kept the document and lost only its
    reply. But the upload is idempotent by ``external_id``, so it is answered
    as a wait, with ``retry_after_seconds``, and the caller sends the same
    document again. It is apart from ``DEGRADED`` because that one settles
    the document. A starved vault answers nothing at all, and settling each
    document while sending the next at full pace is how the 2026-11-29
    incident ran a vault into the ground. Last, after ``UNSUPPORTED_SOURCE``.

    ``NAME_CONFLICT`` (#3869) is a question rather than an outcome: the upload
    asked not to replace, and the name already holds a different document, so
    nothing was stored and the writer chooses whether to replace it or keep
    both. Nothing failed, so it is neither retried nor logged as a failure.
    Last, after ``VAULT_UNRESPONSIVE``.

    ``STAGED`` (#4006) is pending, never success: a busy vault serving Creek
    0.59 kept the document to file once its pass lets go, and its job, not this
    answer, says how it ended. Nothing is resent; the server follows the job
    (:mod:`services.staged_uploads`) and keeps the receipt only once it
    succeeds. Last, after ``NAME_CONFLICT``.
    """

    ACCEPTED = "accepted"
    VAULT_UNAVAILABLE = "vault_unavailable"
    CAPABILITY_UNSUPPORTED = "capability_unsupported"
    DEGRADED = "degraded"
    VAULT_BUSY = "vault_busy"
    UNSUPPORTED_SOURCE = "unsupported_source"
    VAULT_UNRESPONSIVE = "vault_unresponsive"
    NAME_CONFLICT = "name_conflict"
    STAGED = "staged"


class UploadIfExists(enum.StrEnum):
    """What an upload asks Creek to do when its id holds a different document (0.57).

    Creek's published ``UploadIfExists``, member for member. ``REPLACE`` updates
    the held document in place, as every upload did before 0.57; ``REFUSE``
    answers ``409 document_exists`` and writes nothing. Identical bytes are
    never a conflict under either. Sent only to a vault that lists 0.57, and
    only when the uploader's choice needs it (#3869).
    """

    REPLACE = "replace"
    REFUSE = "refuse"


@dataclass(frozen=True)
class VaultUploadRequest:
    """One user-supplied document handed to the vault for its own ingestors to parse.

    The sibling of :class:`VaultIngestRequest` rather than a widening of it: a
    journal entry is text adepthood already holds, while an upload is a *file*
    -- bytes plus the filename the vault reads an extension off to choose an
    ingestor. Adepthood never parses the document itself and never names a
    source type; guessing one here would override a decision the vault is
    better placed to make.

    ``external_id`` is the stable identity the vault keys the stored fragment
    off, so re-sending the same document edits that fragment in place instead of
    accumulating duplicates -- the same idempotence a journal entry gets from its
    entry id. ``tier`` and ``tier_ceiling`` are both the uploader's own tier, so
    the vault stores at exactly the depth the user chose and refuses any
    widening.

    ``content_base64`` is excluded from ``repr()``: this dataclass is the one
    object carrying a user's document through the seam, and a frozen dataclass's
    generated ``repr`` is exactly what a logging call or a traceback would
    otherwise render in full.
    """

    external_id: str
    filename: str
    content_base64: str = field(repr=False)
    tier: VaultTierCeiling
    tier_ceiling: VaultTierCeiling
    created_at: datetime
    #: Creek 0.57's ``if_exists``; ``None`` sends today's request, without it.
    if_exists: UploadIfExists | None = None


@dataclass(frozen=True)
class VaultUploadResult:
    """Outcome of an upload attempt, mirroring :class:`VaultIngestResult`.

    ``stored`` is ``False`` (with ``vault_ref`` ``None``) whenever the document
    was not durably written -- notably on the local-fallback path, where there
    is no vault to hold it and Postgres remains the sole system of record.

    ``tags`` are the per-fragment classification tags the vault assigns *in its
    own ingest pipeline*. Adepthood reads them and never re-derives them: a
    second local classifier would be a second opinion nobody asked for. A vault
    that does not return them yields an empty tuple, which is the expected
    answer today rather than a failure.
    """

    stored: bool
    vault_ref: str | None
    action: VaultIngestAction | None = None
    tags: tuple[str, ...] = ()


@dataclass(frozen=True)
class VaultStagedUpload:
    """An upload a busy vault kept to file later, and the job that reports it (Creek 0.59).

    Not a result: nothing is known to have landed. ``job_id`` is the handle
    ``GET /v1/jobs/{job_id}`` reports the outcome under (#4006).
    """

    external_id: str
    job_id: UUID


@dataclass(frozen=True)
class VaultVoiceDraftRequest:
    """One AI-authored essay addressed by the consumer's stable external id.

    Voice Drafts are deliberately not uploads. ``content`` is model-authored
    markdown and Creek fixes its attribution to ``ai-as-user`` with zero owner
    voice weight; routing it through :class:`VaultUploadRequest` would instead
    describe it as a document the owner supplied. ``tier`` is inherited from
    the source journal entry and ``tier_ceiling`` is the matching admission
    ceiling. Both remain domain values until the HTTP adapter proves they have
    a remote spelling.

    ``content`` is omitted from ``repr()`` so an exception or debug statement
    cannot print the generated essay merely by rendering this request.
    """

    external_id: str
    content: str = field(repr=False)
    tier: VaultTierCeiling
    tier_ceiling: VaultTierCeiling


@dataclass(frozen=True)
class VaultVoiceDraftResult:
    """Outcome of an idempotent Voice Draft upsert."""

    stored: bool
    vault_ref: str | None
    action: VaultIngestAction | None = None


@dataclass(frozen=True)
class VaultVoiceDraftDeleteResult:
    """Outcome of retracting one Voice Draft by its opaque external id."""

    deleted: bool


@dataclass(frozen=True)
class VaultLetterRequest:
    """Ask the vault to write one margin note's letter and keep it as a Voice Draft.

    The vault-side twin of the app provider's essay call (contract 0.17,
    ``POST /v1/letters/{external_id}``). ``external_id`` is the same stable id
    :class:`VaultVoiceDraftRequest` addresses, so the letter the vault stores
    is withdrawn by the same ``DELETE /v1/voice-drafts/{external_id}`` that
    retracts a mirrored one. ``content`` is the source entry, ``note`` /
    ``anchor_text`` / ``kind`` the margin note it expands, and ``tier`` the
    entry's tier, which is both the stored draft's tier and the ceiling the
    call is admitted at -- an intimate entry has no wire spelling and so cannot
    ask at all.

    Every prose field is omitted from ``repr()`` so an exception or a debug
    statement cannot print the writer's entry or note merely by rendering this
    request.
    """

    external_id: str
    content: str = field(repr=False)
    note: str = field(repr=False)
    anchor_text: str = field(repr=False)
    kind: str
    tier: VaultTierCeiling
    #: What a vault that lists 0.67 is told as well; no other vault is sent it.
    beside: VaultLetterBeside | None = None


@dataclass(frozen=True)
class VaultLetter:
    """The letter a vault wrote, verified to be the Voice Draft that was asked for.

    Only ever constructed from a response whose identity, tier and fixed
    ``ai-as-user`` / zero-weight attribution all verified, so holding one is
    holding a durable vault write. ``letter`` is model prose and is kept out of
    ``repr()`` for the reason :class:`VaultLetterRequest` gives.
    """

    letter: str = field(repr=False)
    vault_ref: str
    action: VaultIngestAction
    #: The route the vault says wrote it (contract 0.19), or ``None`` when it
    #: named none -- including an ``unchanged`` letter re-read without a model call.
    inference_source: str | None = None
    #: Which voice wrote it (0.35), or ``None`` when the vault made no claim.
    voice: VaultReplyVoice | None = None
    #: The writer's own pages its entry touches (0.36); empty when none qualify.
    related_praxis: tuple[VaultRelatedPraxis, ...] = ()
    related_eddies: tuple[VaultRelatedEddy, ...] = ()
    related_threads: tuple[VaultRelatedThread, ...] = ()
    #: The pages of this journal among the past notes it was shown (0.67).
    shown_entry_ids: frozenset[int] = frozenset()


@dataclass(frozen=True)
class VaultClassification:
    """Frequency/Wavelength-phase tags Creek assigns to a piece of content."""

    tags: tuple[str, ...]


class VaultReflectionStatus(enum.StrEnum):
    """The two statuses a successful reflection response may carry.

    Exactly the pair Creek's ``ReflectionResponse`` publishes, spelled Creek's
    way, because these are wire strings a payload is matched against: a member
    adepthood invented would never match anything a vault sent. ``escalate`` is
    deliberately **not** a member -- it arrives as a different published document
    at the same status and leaves this seam as
    :class:`CreekVaultCareEscalationError`, so it can never be read as a
    reflection that merely had nothing to say.
    """

    OK = "ok"
    EMPTY = "empty"


@dataclass(frozen=True)
class VaultReflectionNote:
    """One margin note a vault produced, already in adepthood's own vocabulary.

    ``kind`` is the *projected* marginalia kind, not Creek's: the adapter maps
    Creek's seven note kinds onto adepthood's before building this value, so
    nothing downstream has to know Creek's ontology or risk rendering a note as
    something the user never wrote. ``quote`` is carried verbatim, because the
    resonance pass anchors it character-for-character against the entry body.
    ``past_note`` is the writer's own earlier note this one draws on (contract
    0.63), or ``None`` when it draws on none.
    """

    kind: str
    quote: str
    note: str
    past_note: VaultPastNote | None = None


@dataclass(frozen=True)
class VaultRelatedPraxis:
    """One praxis page the reflected entry contributed to.

    Compiled from the writer's own fragments by their own vault, which is what
    makes it renderable at all: adepthood neither derives nor stores these
    pages, and carries no tier on them, because a page that reached the wire is
    one whose whole provenance the vault already admitted at the declared
    ceiling.

    ``excerpt`` is the page as written -- its own opening prose -- rather than a
    model summary, so it is the writer's words and may be shown as such.
    """

    title: str
    praxis_type: VaultPraxisKind
    status: VaultPraxisStatus
    excerpt: str


@dataclass(frozen=True)
class VaultRelatedEddy:
    """One eddy -- a cluster of the writer's own fragments -- the reflected entry belongs to.

    ``description`` may legitimately be the empty string: an eddy page that
    declares none says so with a blank rather than by omitting the field, and
    inventing prose in its place would put words in the writer's corpus.
    ``fragment_count`` is a tally of what the eddy clusters, so it is never
    negative, and ``formed`` is the ``YYYY-MM-DD`` the vault first detected it.
    """

    title: str
    description: str
    fragment_count: int
    formed: str


@dataclass(frozen=True)
class VaultReflection:
    """A vault's whole answer to one reflection request, structured rather than flattened.

    The seam returns this instead of a string so the outcomes stay
    distinguishable: an ``EMPTY`` answer is a vault saying it has nothing to add,
    an ``OK`` answer with zero surviving notes is a vault that answered with
    nothing adepthood can render, and neither is a failure -- while an unreadable
    payload raises and an escalation raises something else again. Collapsing all
    of those onto one blank string is what made a vault bug, a legitimate silence,
    and a care handoff indistinguishable at the call site.

    ``essay`` is free model prose the vault may attach, and ``essay_grounded`` is
    the published claim about it. The essay is **not the user's own words**, so it
    must never be rendered, anchored, logged, or interpolated into an exception --
    it is carried only so the seam is honest about what the vault answered, and
    the consumer is where that restraint is enforced. ``essay_grounded`` is
    required by the published contract and only ``False`` is admissible at
    contract 0.2, so a payload claiming a grounded essay is rejected whole rather
    than read past.

    ``routed_tier`` is the tier the vault says it actually keyed the call with,
    verified against the ceiling the caller was willing to accept before this
    value is ever built.

    ``related_praxis``, ``related_eddies`` and ``related_threads`` (0.36) are
    the writer's own compiled pages the entry touched. All are optional on the
    wire and default to empty here, so a vault that publishes none -- an older bundle, an entry that
    touched nothing -- is an ordinary answer rather than a fault, and no consumer
    has to distinguish "absent" from "none".
    """

    status: VaultReflectionStatus
    notes: tuple[VaultReflectionNote, ...]
    essay: str | None
    essay_grounded: bool
    routed_tier: VaultTierCeiling
    related_praxis: tuple[VaultRelatedPraxis, ...] = ()
    related_eddies: tuple[VaultRelatedEddy, ...] = ()
    related_threads: tuple[VaultRelatedThread, ...] = ()
    #: The route the vault says answered (contract 0.19), or ``None`` when it
    #: named none or named one outside the published vocabulary.
    inference_source: str | None = None


@dataclass(frozen=True)
class VaultWheelAspect:
    """One Aspect's fullness at a stage, in a vault-computed wheel read.

    A domain-native mirror of the transport's per-Aspect wheel row so the seam's
    return type stays pure Python; the adapter owns the wire shape and projects
    it onto this value.
    """

    stage_number: int
    aspect: str
    fullness: float


class VaultClassificationMethod(enum.StrEnum):
    """The one classifier a classification pass may ask for, and be answered by.

    Model-only (#3817): Creek's keyword ``rules`` method is not a member, and
    an answer naming it is refused (:mod:`domain.vault_model_only`).

    Attributes:
        LLM: Semantic classification through Creek's durable job surface.
    """

    LLM = "llm"


class VaultLinkStage(enum.StrEnum):
    """The linker stages a link pass may ask for.

    Creek's published members less ``temporal``, which wrote nothing and is
    never requested (#3817, :mod:`domain.vault_model_only`). ``EMBEDDINGS`` is
    the durable O(n²) pass and precedes the clustering stages so neither
    discovers a cold vector cache inside its synchronous response. Values are
    the wire strings of ``LinkRequest.method``, which carries no default.

    Attributes:
        EMBEDDINGS: Durable local vector preparation and similarity links.
        EDDIES: Topic clusters. Embeds on a cold cache.
        THREADS: Narrative currents. Embeds on a cold cache, and reads the
            labels a classification pass writes.
    """

    EDDIES = "eddies"
    THREADS = "threads"
    EMBEDDINGS = "embeddings"


class VaultPipelineStage(enum.StrEnum):
    """One rung of the ontologization ladder adepthood drives a vault through.

    Adepthood's own vocabulary rather than Creek's: the wire has three routes
    and this has five stages, because classification, the voice pass and each
    linker stage are separately schedulable, separately debounced and separately
    recorded. The three that also name a linker stage share
    :class:`VaultLinkStage`'s wire spellings, and the mapping between the two
    vocabularies is a table rather than a branch -- so "classification is not a
    link stage" is expressed by its absence from that table instead of by a
    condition somebody could invert.

    Values are stored, so they are a persisted vocabulary and must not be
    reworded without a migration; a retired one moves to
    :data:`~domain.vault_model_only.RETIRED_PIPELINE_STAGES`.

    Attributes:
        CLASSIFY: The whole-vault classification pass. First, always: the two
            cluster stages read the labels it writes.
        EMBEDDINGS: Durable vector preparation before either clustering stage.
        EDDIES: The first of the two embedding stages.
        THREADS: The second, and the one that most wants classification to have
            landed already.
    """

    CLASSIFY = "classify"
    EMBEDDINGS = "embeddings"
    EDDIES = "eddies"
    THREADS = "threads"
    VOICE = "voice"


class VaultPipelineJobState(enum.StrEnum):
    """A durable Creek pipeline job state that has not produced counts yet."""

    QUEUED = "queued"
    RUNNING = "running"
    FAILED = "failed"


#: The first Creek minor whose ``GET /v1/jobs/{job_id}`` carries ``failure_code``
#: (Creek-Vault#1877, ``JOB_FAILURE_CODE_SINCE_MINOR`` upstream). Declared on the
#: job-status poll only, and only to a vault whose handshake lists it: the pin
#: above stays where the deployed vaults are, and Creek refuses an unlisted minor.
JOB_FAILURE_CODE_SINCE_MINOR: Final = "0.26"


class VaultJobFailureCode(enum.StrEnum):
    """Why a ``failed`` pipeline job failed, when the vault publishes a reason (contract 0.26).

    Creek's closed ``JobFailureCode`` vocabulary, member for member; not every
    code is final (:mod:`domain.vault_job_failure`). Any other failure, and
    every answer from a vault below 0.26, carries no code. Values are persisted
    on :class:`~models.vault_pipeline_run.VaultPipelineRun`: rewording one, or
    adding one, needs a migration of its ``failure_code`` CHECK.

    Attributes:
        REQUEST_KEY_REJECTED: The writer's own provider key, relayed for the
            pass, was refused by its vendor with ``401``/``403``. Retrying with
            the same key fails the same way: the writer has to replace it.
        BUSY: Another writer held the vault content-mutation lock past its
            bounded wait, so nothing was written. Transient: the same request
            is resubmitted with backoff. Since contract 0.29.
        INFERENCE_UNAVAILABLE: No model could run the pass (Creek-Vault#2152,
            #3817). Final: see :mod:`domain.vault_job_failure`.
        INTERRUPTED: A restarted vault gave the job up. Transient: resubmitted
            after the lost-job cooldown. Since contract 0.56 (#3995).
    """

    REQUEST_KEY_REJECTED = "request_key_rejected"
    BUSY = "busy"
    INFERENCE_UNAVAILABLE = "inference_unavailable"
    INTERRUPTED = "interrupted"


@dataclass(frozen=True)
class VaultPipelineJob:
    """An opaque, consumer-bound handle for one durable Creek pipeline pass.

    ``stage`` is Adepthood-owned correlation metadata, not a value read from the
    job-status document. Keeping it beside the opaque UUID ensures a successful
    result is parsed as exactly the operation that was admitted.

    ``failure_code`` is set only on a ``FAILED`` job whose vault published a
    reason adepthood knows (:class:`VaultJobFailureCode`); ``None`` means the
    vault gave none, gave one this build cannot name, is older than 0.26, or
    was asked at a minor older than the code's own (``busy`` needs 0.29).
    """

    job_id: UUID
    stage: VaultPipelineStage
    state: VaultPipelineJobState
    failure_code: VaultJobFailureCode | None = None


@dataclass(frozen=True)
class VaultClassificationPass:
    """What one whole-vault classification pass did, in counts alone.

    **Nothing here names a fragment**, and that is a property of Creek's response
    rather than of this projection: the pass reads material above the ceiling
    adepthood declared, on the host, and reports no id, no path, no title, no
    excerpt and no error string about any of it. That is exactly what makes it
    safe for a caller capped at ``personal`` to ask for a pass over everything.

    ``status`` and ``tier_ceiling`` are published required fields and are
    verified on the way in -- the first as a constant, the second against the
    widest ceiling adepthood was willing to accept -- and then deliberately not
    carried: a field kept only to be ignored is a field a later reader will
    branch on.

    Attributes:
        total: Fragments visited.
        classified: Fragments whose frontmatter this run rewrote.
        preserved_manual: Fragments left alone because an operator stamped them.
        preserved_llm: Fragments left alone by the resume short-circuit.
        privacy_tiers_assigned: Fragments whose privacy tier this run derived.
            **Zero is the expected answer for a network-seeded corpus** and is
            not a degrade: every fragment adepthood uploads already carries the
            tier adepthood declared, so the tier pass does not own it.
        retiered: Of those, how many replaced a recorded tier with a stricter
            one. Only ever non-zero under a ``retier`` request, which adepthood
            cannot spell.
        praxis_marked: Fragments raised to a stronger praxis potential.
        tags_extracted: Fragments that gained a hashtag entry.
        complete: Whether every visited fragment was processed without error.
            ``False`` is not a failure -- the pass is resumable, so it means the
            honest next step is to call again.
        method: The classifier that ran: always the model (#3817).
        inference_source: The route the vault named, or ``None``.
        split_route: Whether any fragment used another route; ``None`` is "not
            said" (:mod:`domain.vault_inference_route` explains both).
    """

    total: int
    classified: int
    preserved_manual: int
    preserved_llm: int
    privacy_tiers_assigned: int
    retiered: int
    praxis_marked: int
    tags_extracted: int
    complete: bool
    method: VaultClassificationMethod = VaultClassificationMethod.LLM
    inference_source: str | None = None
    split_route: bool | None = None


@dataclass(frozen=True)
class VaultLinkPass:
    """What one linker stage did, in counts alone.

    Counts only, for the reason :class:`VaultClassificationPass` carries none:
    the stage runs over every fragment in the vault, including material far above
    the caller's ceiling, and a thread title or an eddy name is the corpus
    talking.

    There is no ``complete`` twin here, and its absence is Creek's design rather
    than an omission: the linker has no per-fragment error accumulator, so a
    stage either finishes or raises. :attr:`oversized_discarded` is the honest
    partial-loss signal instead.

    Attributes:
        stage: The stage the vault says it ran, carried so the answer can be
            correlated with the request -- a response echoing another stage is
            refused rather than recorded under the one that was asked for.
        fragment_count: Fragments loaded from the vault.
        link_count: The stage's own count: similarity links, eddies, or threads.
        largest_cluster_fragments: Members of the biggest cluster emitted.
        clusters_split: Clusters re-clustered at a tighter parameter.
        oversized_discarded: Fragments dropped to noise because their cluster
            stayed oversized after the split budget was spent. **This is data
            loss** -- those fragments carry no link at all -- and Creek publishes
            it rather than folding it away, so adepthood records it rather than
            reading a lossy pass as a clean one.
    """

    stage: VaultLinkStage
    fragment_count: int
    link_count: int
    largest_cluster_fragments: int
    clusters_split: int
    oversized_discarded: int


@dataclass(frozen=True)
class VaultVoicePass:
    """What one voice pass did, in counts alone (Creek ``VoiceProfilesResponse``, #3816).

    The pass copies each register's chosen passages verbatim into
    ``07-Voice/Register-Samples/``, so a sample's name is a fragment id and its
    body is the writing; Creek publishes neither, and nothing here could carry
    them. ``status`` and ``tier_ceiling`` are verified on the way in and not
    kept, for the reason :class:`VaultClassificationPass` gives.

    Attributes:
        profiles: Voice profiles written, one per register with exemplars.
        samples_written: Register sample copies written this pass.
        samples_removed: Stale copies deleted: their fragment was deleted, rose
            above the ceiling, or no longer ranks.
    """

    profiles: int
    samples_written: int
    samples_removed: int


@dataclass(frozen=True)
class VaultWheelBalance:
    """A vault's Wheel-of-Wholeness read: Aspect fullness in canonical order.

    The domain-layer return type of :meth:`CreekVaultClient.wheel` -- a plain,
    immutable value carrying no FastAPI/DB/schema dependency, exactly as the rest
    of this module. The concrete adapter owns the parse and hands back this
    value, keeping the domain free of any wire or response type.
    """

    aspects: tuple[VaultWheelAspect, ...]


#: The most rows one ``GET /v1/agent-activity`` answers with. Creek clamps a
#: larger ``limit`` to it (``AGENT_ACTIVITY_MAX_LIMIT``, contract 0.22) and its
#: response schema publishes the same bound as ``maxItems``.
AGENT_ACTIVITY_MAX_LIMIT = 200


class VaultAgentActivityOutcome(enum.StrEnum):
    """Whether one call against the vault got past its pre-dispatch gates.

    Creek's closed two-member enum, mirrored. ``ADMITTED`` means "dispatched to
    the tool" and nothing more: the audit chain logs the attempt before a tool
    resolves its target and never the result, so it cannot say whether content
    came back, and neither can anything built on it. ``REFUSED`` is a refusal
    before any tool ran -- a tool outside the agent's profile, or a ceiling
    above ``personal``.
    """

    ADMITTED = "admitted"
    REFUSED = "refused"


@dataclass(frozen=True)
class VaultAgentActivityRow:
    """One call against the vault, reduced to who, what, when and whether.

    ``consumer`` is the vault's audit stamp, verbatim: the static bearer's
    consumer name, or a JWT agent's ``client_id`` (Creek-Vault#1976); a row
    stamped before #1976 carries the agent's ``sub``, which names the *person*.
    ``tool`` is the tool name the entry was written under. Neither is copy:
    both are identifiers a caller maps onto its own words before anyone reads
    them. ``at`` is timezone-aware UTC.
    """

    consumer: str
    tool: str
    at: datetime
    outcome: VaultAgentActivityOutcome


@dataclass(frozen=True)
class VaultAgentActivity:
    """The vault's most recent calls, newest first, as :meth:`agent_activity` reads them.

    Only the rows cross the seam. Creek's ``skipped`` count (log lines it could
    not project) and its echoed ``tier_ceiling`` are validated at the parse
    boundary and dropped: neither is anything a person reading their activity
    could act on.
    """

    rows: tuple[VaultAgentActivityRow, ...]


class CreekVaultClient(Protocol):
    """The seam adepthood calls into for all vault interaction.

    Both the HTTP-backed adapter and the local-fallback no-op implement this
    protocol, so callers depend only on this surface and never on whether a
    vault is actually present. Parameters are positional-only so concrete
    implementations may name (or underscore-ignore) them freely while remaining
    structurally compatible.
    """

    async def handshake(self) -> HandshakeResult:
        """Probe the vault and return the negotiated capability/version result.

        Never raises: an absent, unreachable, or incompatible vault yields
        :meth:`HandshakeResult.unavailable` so callers can branch on the result
        instead of guarding a call in ``try``/``except``.
        """

    def is_available(self) -> bool:
        """Return whether the most recent handshake found a usable vault."""

    def supports(self, capability: CreekCapability, /) -> bool:
        """Return whether the most recent handshake advertised ``capability``."""

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Hand a piece of writing to the vault for durable storage."""

    async def withdraw_journal_entry(
        self, entry_id: int, revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Retract one stable journal identity without sending its content."""

    async def upload(self, request: VaultUploadRequest, /) -> VaultUploadResult | VaultStagedUpload:
        """Hand one user-supplied document to the vault for its ingestors to parse.

        Separate from :meth:`ingest` because the two carry different things and
        are advertised separately: a vault may accept journal text without
        accepting files, so a caller must gate on
        :attr:`CreekCapability.UPLOAD` rather than assuming journal ingest
        implies it.

        Fails exactly as ingest does -- a refused request as
        :class:`CreekVaultContractError`, a rejected credential as
        :class:`CreekVaultAuthError`, an absent or unreadable vault as
        :class:`CreekVaultUnavailableError`, and a capability the vault never
        advertised as :class:`CreekCapabilityUnsupportedError` raised *before*
        any document bytes reach the wire.
        """

    async def classify(self, body: str, tier_ceiling: VaultTierCeiling, /) -> VaultClassification:
        """Request Frequency/Wavelength-phase tags for ``body``."""

    async def classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Run one whole-vault classification pass and report it in counts.

        Deliberately *not* a batched :meth:`classify`, and the two must not be
        confused. :meth:`classify` is adepthood's own per-entry concept, whose
        request shape Creek has never ratified and which the HTTP adapter still
        refuses; this is Creek's published whole-vault pass, which takes no
        fragment selector and never will. There is no id list to send, because
        an id list would be an enumeration primitive over a corpus this consumer
        is not allowed to read -- and because the pass is idempotent and
        resumable, so "classify everything" converges on repetition anyway.

        Failures normalize into this module's hierarchy exactly as
        :meth:`wheel`'s do -- an unreadable answer as
        :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent vault as
        :class:`CreekVaultUnavailableError` -- and a vault that never advertised
        :attr:`CreekCapability.PIPELINE` raises
        :class:`CreekCapabilityUnsupportedError` before any request is built.
        """

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass | VaultPipelineJob:
        """Run one linker stage over the whole vault and report it in counts.

        One stage per call because Creek serves one per call: the four are not
        interchangeable -- one writes adjacency into fragment frontmatter, one
        materialises the eddies, one the threads -- which is why the wire's
        ``method`` is required and carries no default. ``stage`` is therefore a
        parameter rather than a loop inside the adapter, so a caller that can
        only afford the cheap stage can ask for exactly it.

        Fails exactly as :meth:`classify_corpus` does. It is the caller's job,
        not this seam's, to have run a classification pass first: the thread
        stage reads the labels one writes, and a seam cannot know whether an
        earlier pass already landed.
        """

    async def reflect(
        self, body: str, tier_ceiling: VaultTierCeiling, /, *, entry_id: int | None = None
    ) -> VaultReflection:
        """Produce a Higher Self reflection grounded in the user's own corpus.

        ``entry_id`` names the journal entry ``body`` is the text of, so a vault
        that speaks 0.63 does not read the entry beside its own saved copy.

        Answers with a structured :class:`VaultReflection` so the vault's real
        outcome survives the seam. A vault that had nothing to say answers
        :attr:`VaultReflectionStatus.EMPTY`, and one whose notes did not survive
        projection answers :attr:`VaultReflectionStatus.OK` with an empty note
        tuple: both are the vault answering successfully, and it is the consumer
        that decides such an answer means deferring to the cloud.

        Failures normalize into this module's hierarchy exactly as
        :meth:`wheel`'s do -- an unreadable answer as
        :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent vault as
        :class:`CreekVaultUnavailableError` -- so the three stay countable apart.

        A care escalation is none of those. It raises
        :class:`CreekVaultCareEscalationError`, which is outside that hierarchy
        on purpose so a caller degrading on :class:`CreekVaultError` cannot
        answer a person in acute distress with the cloud prose the vault's care
        guard just refused to produce.
        """

    async def wheel(self) -> VaultWheelBalance:
        """Return a Wheel-of-Wholeness balance read from the vault's corpus.

        Degrades exactly like every other capability: a malformed, refused, or
        otherwise unreadable payload is normalized into this module's error
        hierarchy rather than surfacing a parse error -- an unreadable answer as
        :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent vault as
        :class:`CreekVaultUnavailableError`, so the three stay countable apart.
        Domain-range validation of a well-formed balance belongs to the
        read/compute path that consumes it. The wheel is an optional read, never
        a write, so a caller that cannot obtain it falls back to computing the
        balance locally.
        """


class CreekVaultAgentActivityClient(CreekVaultClient, Protocol):
    """The client surface the Settings activity list needs: ``agent-activity`` (0.22).

    Separate from :class:`CreekVaultClient` for the reason
    :class:`CreekVaultVoiceDraftClient` is: consumers and doubles that only
    ingest or read a vault should not acquire a method they never call.
    """

    async def agent_activity(self, limit: int, /) -> VaultAgentActivity:
        """Read the vault's most recent calls, newest first, at most ``limit`` of them.

        Content-free by construction: Creek publishes four fields per call and
        the adapter refuses an answer carrying a fifth. Fails as
        :meth:`CreekVaultClient.wheel` does -- an unreadable or off-schema
        answer as :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent vault as
        :class:`CreekVaultUnavailableError`, and an unadvertised capability as
        :class:`CreekCapabilityUnsupportedError` before any request is built.
        """


class CreekVaultExportClient(CreekVaultClient, Protocol):
    """The client surface the owner's vault export needs: ``export`` (0.27, #3579).

    Separate from :class:`CreekVaultClient` for the reason
    :class:`CreekVaultAgentActivityClient` is.
    """

    async def export_page(self, cursor: str | None, /) -> VaultExportPage:
        """Read one page of the owner's vault-held content, starting at ``cursor``.

        ``None`` asks for the first page; every later cursor is the previous
        page's ``next_cursor``. Every tier is returned, intimate included: this
        is the owner's own content coming back to the owner. Fails as
        :meth:`CreekVaultClient.wheel` does -- an off-schema or corrupted page as
        :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent or unreadable vault as
        :class:`CreekVaultUnavailableError` -- and a vault that does not
        advertise the read at a minor it serves raises
        :class:`CreekCapabilityUnsupportedError` before any request is built.
        """


class CreekVaultPipelineStatusClient(CreekVaultClient, Protocol):
    """The client surface the "Your vault" dashboard needs: pipeline status (0.34, #3775).

    Separate from :class:`CreekVaultClient` for the reason
    :class:`CreekVaultAgentActivityClient` is.
    """

    async def pipeline_status(self, limit: int, /) -> VaultPipelineStatus:
        """Read the vault's folders, the caller's ``limit`` newest uploads, and its jobs.

        Content-free and read-only: no stage is started. Fails as
        :meth:`CreekVaultClient.wheel` does -- an off-schema answer as
        :class:`CreekVaultPayloadError`, a refusal (an ``incompatible_version``
        included) as :class:`CreekVaultContractError`, an absent or unlistable
        vault as :class:`CreekVaultUnavailableError` -- and a vault whose
        handshake did not list 0.34 raises :class:`CreekCapabilityUnsupportedError`
        before any request is built. A vault listing 0.37 is asked at 0.37 and
        its answer carries ``totals`` (#3795); an earlier one leaves it ``None``.
        """


class CreekVaultVoiceDraftClient(CreekVaultClient, Protocol):
    """The narrow client surface required by optional Voice Draft mirroring.

    Kept separate from :class:`CreekVaultClient` so consumers and test doubles
    that only ingest or read a vault do not acquire two unrelated methods. The
    per-request concrete client implements both this and the pipeline surface.
    """

    async def upsert_voice_draft(self, request: VaultVoiceDraftRequest, /) -> VaultVoiceDraftResult:
        """Create or update one AI-attributed draft at its external id."""

    async def delete_voice_draft(
        self, external_id: str, tier_ceiling: VaultTierCeiling, /
    ) -> VaultVoiceDraftDeleteResult:
        """Retract one draft without sending any of its content."""


class CreekVaultLetterClient(CreekVaultVoiceDraftClient, Protocol):
    """The client surface a vault-written letter needs: Voice Drafts plus ``letters``.

    A letter is stored *as* a Voice Draft, so a client that can write one must
    be able to retract it through the same resource; that is why this extends
    :class:`CreekVaultVoiceDraftClient` rather than standing beside it.
    """

    async def write_letter(self, request: VaultLetterRequest, /) -> VaultLetter:
        """Have the vault write and store one margin note's letter.

        Fails as :meth:`CreekVaultClient.reflect` does: an unreadable answer as
        :class:`CreekVaultPayloadError`, a refusal as
        :class:`CreekVaultContractError`, an absent vault as
        :class:`CreekVaultUnavailableError`, and an unadvertised capability as
        :class:`CreekCapabilityUnsupportedError` before any request is built. A
        care escalation raises :class:`CreekVaultCareEscalationError`, outside
        that hierarchy, so it can never be degraded onto another source.
        """


class CreekVaultPipelineClient(
    CreekVaultLetterClient,
    CreekVaultAgentActivityClient,
    CreekVaultExportClient,
    CreekVaultPipelineStatusClient,
    CreekVaultPraxisClient,
    CreekVaultAccessLogClient,
    Protocol,
):
    """The whole per-request surface: every narrower client, plus pipeline polling.

    Status polling is absent from :class:`CreekVaultClient` deliberately. Most
    consumers use ingest, upload, reflection, or wheel reads and should not have
    to implement a pipeline-only operation in their adapters or test doubles.
    This is the type the per-request dependency resolves, so it also carries
    :class:`CreekVaultAgentActivityClient`: the Settings activity route (#3535)
    reads through the same resolved client every other route does, and
    :class:`CreekVaultExportClient` for the same reason: the owner's vault
    export (#3579) dials the caller's own resolved vault and no other.
    """

    async def pipeline_job(
        self, job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob:
        """Poll a durable pipeline job, returning counts only once they land."""
