"""Concrete Creek Vault client adapters and their factory.

This is the service-layer counterpart to the pure :mod:`domain.creek_vault`
seam, following the same domain-protocol -> service-adapter pattern as
:mod:`services.marginalia` and the env-var config / error-normalization pattern
as :mod:`services.botmason`.

Two implementations of :class:`~domain.creek_vault.CreekVaultClient` live here:

* :class:`HttpCreekVaultClient` -- talks to a real vault over plain HTTP/JSON,
  handshaking with a single ``GET /v1/capabilities``. It is written to
  **degrade, never crash**: :meth:`~HttpCreekVaultClient.handshake` swallows
  every transport, parsing, and version-mismatch failure into
  :meth:`HandshakeResult.unavailable`, and every per-capability call normalizes
  any transport exception to :class:`CreekVaultUnavailableError` with a
  **static, capability-named message** that never echoes the entry body or the
  API key. It additionally records *which* failure mode degraded it
  (:class:`HandshakeDegradeReason`) so contract-version skew stays countable
  apart from a vault that is merely unreachable, one that is merely slow, and
  one that refused our credential.
  Journal ingest, the wheel read, and the reflection are the capabilities whose
  ``/v1`` shapes Creek has ratified, so they are wired up -- a ``PUT`` of the
  entry's own URL, a parameterless ``GET`` of the whole-corpus aggregate, and a
  ``POST`` of the reflections collection; classify alone still refuses, because
  guessing an unratified wire format is worse than staying local. A failed
  ingest is not retried here; the entry's row records that its vault copy is
  owed (#3881), the recovery loop re-sends it
  (:mod:`services.journal_vault_resend`), and the local Postgres row stays the
  system of record either way.
* :class:`LocalFallbackCreekVaultClient` -- the no-vault path. Handshake reports
  unavailable, nothing is supported, ingest is a silent no-op (operator Postgres
  stays the system of record), and the read/compute capabilities raise
  :class:`CreekCapabilityUnsupportedError`.

HTTP/JSON over ``/v1`` is the whole application boundary, per Decision 1 of
``docs/adr/0004-creek-vault-http-application-boundary.md``. Adepthood once
reached a vault over an MCP client of its own as well; that client is retired,
and MCP remains what the ADR says it is -- Creek's adapter for *agents*, served
by Creek and called by nothing in this repository.

:func:`build_creek_vault_client` chooses between the two from
``CREEK_VAULT_URL`` (unset means the local fallback, so an unconfigured
deployment transparently degrades) and ``CREEK_VAULT_PROTOCOL``, which now
admits exactly one value. Nothing here is ever guessed at, since guessing a
transport would send vault traffic somewhere the operator did not choose --
but every way the configuration can be unusable degrades to the local fallback
with one WARNING rather than raising: a stale ``mcp`` selector, a selector
nobody ever supported, and a ``CREEK_VAULT_URL`` no transport can be built for
alike. This factory runs inside a per-request dependency, so a raise there would
cost the writer their entry over an optional capability. It answers that
question and no other: *who* may hold a configured client is settled one layer
up, in :mod:`dependencies.creek_vault`, because a vault reached under a single
deployment-wide identity is one shared corpus rather than any user's.

Transport security: a URL is refused outright if it is one this seam cannot
safely bind the ``CREEK_VAULT_API_KEY`` bearer credential to -- plaintext
``http://`` to any non-loopback host, because the credential must never cross a
network in cleartext; userinfo, which is itself a credential that httpx would
log unmasked and turn into a Basic-auth downgrade of our bearer; a query or
fragment, either of which would silently redirect the credential away from the
endpoint the operator configured; and a value that parses to no host, or does
not parse at all, which no request could ever be built from. Deciding which of
those a given string is belongs to :mod:`services.creek_vault_url`, a
stdlib-only leaf that reads no environment and holds no credential; what to *do*
about the answer is decided here.
:func:`unusable_creek_vault_url` names which of those a configured value is,
and the two callers answer it differently *on purpose*.
:class:`HttpCreekVaultClient` fails closed at construction, before the key is
bound to anything: reaching its constructor with a URL nobody classified is a
programming error, and it does not run on a request path, so it stays loud.
:func:`build_creek_vault_client` does run on one, per request, so it warns and
returns the local fallback -- the credential still never reaches the suspect
URL, because no HTTP adapter is built at all.
:class:`HttpCreekVaultClient` speaks request/response JSON over a shared,
credential-free pooled connection (:class:`_VaultHttpPool`), building its
authorization header per call so the pooled connection never holds the key. This
seam does not itself encrypt the entry *body*. Ordinary managed Fly vaults use
provider-managed custody and remain operator-readable, while the unshipped
attested intimate-transit design is a separate future contract. The shipped
write path therefore excludes INTIMATE content rather than implying this HTTP
adapter provides confidential compute.

Every attempt made through either adapter is counted exactly once by
:mod:`services.creek_vault_telemetry`, which is the only place an operator can
see a seam that degrades in silence.

Cross-references ``docs/creek-vault-mcp-contract.md`` for the shipped
per-capability fallback rules; Creek's published contract owns the wire shapes.
"""

from __future__ import annotations

import asyncio
import enum
import logging
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import partial
from http import HTTPStatus
from types import TracebackType
from typing import Final, NoReturn
from urllib.parse import quote
from uuid import UUID

import httpx

from domain.creek_vault import (
    CONTRACT_VERSION,
    JOB_FAILURE_CODE_SINCE_MINOR,
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultAuthError,
    CreekVaultCareEscalationError,
    CreekVaultContractError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultPipelineClient,
    CreekVaultRateLimitedError,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultAgentActivity,
    VaultClassification,
    VaultClassificationPass,
    VaultErrorCode,
    VaultIngestRequest,
    VaultIngestResult,
    VaultJournalWithdrawResult,
    VaultLetter,
    VaultLetterRequest,
    VaultLinkPass,
    VaultLinkStage,
    VaultPipelineJob,
    VaultPipelineStage,
    VaultReflection,
    VaultSendSuspendedError,
    VaultStagedUpload,
    VaultTierCeiling,
    VaultUploadRequest,
    VaultUploadResult,
    VaultVoiceDraftDeleteResult,
    VaultVoiceDraftRequest,
    VaultVoiceDraftResult,
    VaultWheelBalance,
    WireTierCeiling,
    signals_rate_limit,
    wire_ceiling_for,
)
from domain.reading_recommendations import (
    ReadingRecommendation,
    ReadingRequest,
)
from domain.vault_access_log import (
    ACCESS_LOG_SINCE_MINOR,
    OPERATOR_GRANT_SINCE_MINOR,
    VaultAccessPage,
)
from domain.vault_classification_scope import CLASSIFICATION_SCOPE_SINCE_MINOR
from domain.vault_export import VAULT_EXPORT_SINCE_MINOR, VaultExportPage
from domain.vault_job_failure import (
    BUSY_FAILURE_CODE_SINCE_MINOR,
    INFERENCE_UNAVAILABLE_SINCE_MINOR,
    INTERRUPTED_SINCE_MINOR,
)
from domain.vault_journal_revision import JOURNAL_REVISIONS_SINCE_MINOR
from domain.vault_link_jobs import LINK_JOBS_SINCE_MINOR, link_departures
from domain.vault_model_only import vouch_praxis_count
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import PRAXIS_PAGES_SINCE_MINOR, VaultPraxisList, VaultPraxisRead
from domain.vault_upload_bundle import (
    UPLOAD_BUNDLE_SINCE_MINOR,
    VaultUploadBundleRequest,
    VaultUploadBundleResult,
    upload_bundle_offered,
)
from domain.vault_upload_conflict import UPLOAD_IF_EXISTS_SINCE_MINOR
from domain.vault_upload_staged import (
    UPLOAD_STAGED_SINCE_MINOR,
    VaultUploadJob,
    serves_staged_uploads,
)
from services.creek_vault_access_log_wire import access_log_minor, read_access_log
from services.creek_vault_activity_wire import read_agent_activity
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS as _HTTP_CALL_FAILED_ERRORS
from services.creek_vault_call_errors import (
    HTTP_CALL_TIMED_OUT_ERRORS as _HTTP_CALL_TIMED_OUT_ERRORS,
)
from services.creek_vault_export_wire import (
    EXPORT_DEADLINE_SECONDS,
    export_offered,
    read_export_page,
)
from services.creek_vault_handshake_parse import IncompatibleContractVersionError, parse_handshake
from services.creek_vault_journal_revision import (
    ingest_failure_for,
    sent_revision,
    with_revision,
    withdraw_failure_for,
    withdraw_url,
)
from services.creek_vault_key_rejected import key_rejected_or, keyed_generation_minor
from services.creek_vault_lock_wait import call_budget
from services.creek_vault_on_behalf_of import on_behalf_of_headers
from services.creek_vault_payload import (
    _CALL_FAILED,
    _CREDENTIAL_REJECTED,
    _LETTER_UNREADABLE_MESSAGE,
    _REFLECT_UNREADABLE_MESSAGE,
    _REQUEST_REJECTED,
    _RESPONSE_UNREADABLE,
    _WHEEL_UNREADABLE_MESSAGE,
    _WHEEL_WIRE_CEILING,
    _capability_message,
    _classification_request_body,
    _journal_entry_body,
    _letter_body,
    _link_request_body,
    _parse_classification_pass,
    _parse_http_ingest_result,
    _parse_http_journal_withdraw_result,
    _parse_http_letter_result,
    _parse_http_voice_draft_delete_result,
    _parse_http_voice_draft_result,
    _parse_link_pass,
    _parse_pipeline_job_accepted,
    _parse_pipeline_job_status,
    _parse_reflection_result,
    _reflection_request_body,
    _upload_document_body,
    _voice_draft_body,
    _wheel_balance_from,
)
from services.creek_vault_pinned_transport import build_pinned_destination_transport
from services.creek_vault_pipeline_status_wire import (
    PIPELINE_STATUS_MINORS,
    pipeline_status_minor,
    read_pipeline_status,
)
from services.creek_vault_praxis_wire import praxis_offered, read_praxis_list, read_praxis_page
from services.creek_vault_readings import recommend_from_vault
from services.creek_vault_relay import relay_headers
from services.creek_vault_retry_after import read_retry_after_seconds
from services.creek_vault_telemetry import (
    VaultCallDroppedError,
    VaultCallTimedOutError,
    VaultTelemetryOutcome,
    code_for_error,
    outcome_for_error,
    record_vault_outcome,
)
from services.creek_vault_upload_bundle_wire import UploadBundleRoute, send_upload_bundle
from services.creek_vault_upload_if_exists import (
    require_if_exists_served,
    upload_failure_for,
    with_if_exists,
)
from services.creek_vault_upload_limits import guard_managed_upload_body
from services.creek_vault_upload_staged_wire import read_upload_job, upload_answer_from
from services.creek_vault_url import (
    VaultUrlDefect,
    VaultUrlFinding,
    classify_vault_url,
    vault_base_url,
)
from services.creek_vault_url_user import (
    UserVaultUrlFinding,
    classify_user_vault_url_host,
    vault_url_host,
)
from services.privacy_suspension import vault_send_suspended

_LOGGER = logging.getLogger(__name__)

# Timeout (seconds) for a single HTTP call to the vault. Bounds how long a slow
# or hung vault can block a request before adepthood degrades to local.
_VAULT_TIMEOUT_SECONDS = 10.0

# The same budget applied to each phase of an HTTP call separately -- connect,
# read, write, and pool acquisition -- rather than as httpx's bare scalar. Naming
# every phase means none can silently inherit an unbounded default: a vault that
# accepts the connection and then goes quiet is bounded by the read phase, and a
# starved connection pool is bounded by the pool phase. These are per-phase
# budgets, *not* a request deadline -- httpx restarts the read budget on every
# socket read, so a vault that trickles stays inside all four indefinitely.
# Bounding the call as a whole is :data:`_VAULT_TOTAL_DEADLINE_SECONDS`'s job.
_VAULT_HTTP_TIMEOUT = httpx.Timeout(
    connect=_VAULT_TIMEOUT_SECONDS,
    read=_VAULT_TIMEOUT_SECONDS,
    write=_VAULT_TIMEOUT_SECONDS,
    pool=_VAULT_TIMEOUT_SECONDS,
)

# How many per-phase budgets one whole capability fetch may span. Three is the
# count a single GET traverses when the first address answers -- pool
# acquisition, connect, and read, its write phase carrying only headers. A dial
# falling over to another approved address spends one more connect budget each
# time, so this bounds the deadline and the deadline bounds the walk: a vault
# whose every address blackholes ends in a timeout degrade rather than in a
# request nobody bounded.
_VAULT_DEADLINE_PHASE_BUDGETS = 3

# Wall-clock ceiling (seconds) on one whole capability fetch. Necessary because
# httpx's phase budgets are not a request deadline: the ``read`` timeout is
# restarted by every socket read, so a vault trickling one byte just inside it
# stays within all four budgets forever while holding a pooled connection and a
# worker -- and the journal write path handshakes on every write.
_VAULT_TOTAL_DEADLINE_SECONDS = _VAULT_TIMEOUT_SECONDS * _VAULT_DEADLINE_PHASE_BUDGETS

# Creek requires an ``X-Creek-Contract-Version: <major.minor>`` header on every
# ``/v1`` *capability* call and refuses a missing or mismatched one with
# ``409 incompatible_version`` before any vault read. ``GET /v1/capabilities`` is
# exempt by design -- the negotiation endpoint must never itself be able to fail
# to negotiate -- which is why sending it is a per-call decision rather than a
# default baked into the pooled client.
_CONTRACT_VERSION_HEADER = "X-Creek-Contract-Version"

# Creek admits every ``/v1`` request at the ceiling this header declares, and
# **defaults an absent one to ``open``** -- the most restrictive value, chosen so
# an omitted header can only ever fail closed on the server's side. That default
# is why the header is not optional here: ``open`` cannot admit a ``personal``
# write, and ``personal`` is adepthood's default journal classification, so a
# client that omits the header has every default entry refused and reads a wheel
# computed over open-tier material alone. It is one of the two standing ``Vary``
# tokens upstream, so it is also what keeps one caller's ceiling-filtered answer
# out of another's cache.
_CEILING_HEADER = "X-Creek-Tier-Ceiling"

# The ceiling a call carrying no user content declares. Only the capability
# handshake qualifies: it names no entry and reads no fragment, so the narrowest
# ceiling is the honest one, and declaring it explicitly means no request leaves
# this adapter relying on a server-side default to be what we assumed.
_CONTENT_FREE_CEILING = WireTierCeiling.OPEN

# The header carries ``major.minor`` wherever the contract sits relative to 1.0,
# so this is its own width rather than a reuse of the pre-1.0 match width above,
# which shares the value but not the meaning.
_CONTRACT_MINOR_COMPONENTS = 2
CONTRACT_MINOR = ".".join(CONTRACT_VERSION.split(".")[:_CONTRACT_MINOR_COMPONENTS])

# Payload-parsing failures. A malformed or wrong-typed handshake response should
# degrade to unavailable exactly like a transport error, never propagate.
_PARSE_ERROR_TYPES: tuple[type[Exception], ...] = (KeyError, TypeError, AttributeError, ValueError)


#: The methods that write: a request with one of these is content-bearing even
#: when it happens to carry no body, because the verb itself is the send.
_CONTENT_BEARING_METHODS: Final = frozenset({"POST", "PUT", "PATCH"})


def carries_content(method: str, json_body: Mapping[str, object] | None) -> bool:
    """Whether a vault request may carry account content, and so is suspendable.

    Structural rather than a list of verbs (#3075): any body, on any method, is
    content -- so a future ``DELETE`` that grows a body is refused under
    ``PRIVACY_SUSPEND_VAULT_SEND`` by construction -- and any write method is
    content even without one. What remains is a body-free ``GET`` or ``DELETE``:
    the capability probe, a job poll, the wheel read, and the two withdrawals,
    which only ever reduce what the vault holds.
    """
    return json_body is not None or method.upper() in _CONTENT_BEARING_METHODS


# Where the vault lives. Public, and the only one of this seam's variable names
# that is, because :mod:`main` names it in the boot record it emits about it --
# exactly as ``client_ip`` publishes the throttle-prefix variable name, and for
# the same reason: one spelling, so a check and the record announcing it can
# never name different variables.
CREEK_VAULT_URL_ENV_VAR = "CREEK_VAULT_URL"

# Which transport a *configured* vault is reached over, and the one value that
# selector still admits. It survives as a selector at all so a stale setting left
# in a deployment's environment is never silently reinterpreted as the transport
# it is not: whatever else adepthood does about one, it does not guess.
_PROTOCOL_ENV_VAR = "CREEK_VAULT_PROTOCOL"
_PROTOCOL_HTTP = "http"

# The one selector adepthood used to honour and no longer does. Named as its own
# constant because it is the one stale value whose *intent* is knowable -- this
# repository's own env template prescribed it until the MCP application transport
# was retired -- which is what lets :func:`build_creek_vault_client` treat it
# differently from a value it never supported.
_PROTOCOL_RETIRED_MCP = "mcp"

# The one static log event this module emits, and the fields that travel with it.
# Static for the same reason every record in this seam is: a message assembled
# from configuration is a message that can carry the vault URL or the bearer
# credential into a log. Both field values are this module's own constants rather
# than anything read from the environment, so there is nothing here to scrub. The
# message carries the remedy because a record naming only the fault would leave an
# operator to rediscover which selector is still honoured.
_RETIRED_PROTOCOL_EVENT = (
    "creek vault protocol selector is retired; using the local fallback -- "
    "unset CREEK_VAULT_PROTOCOL or set it to http"
)
# The same shape for a selector adepthood never supported. A second message
# rather than one shared with the retired value, because the two are different
# news: "the transport you asked for is gone" tells an operator their deployment
# has drifted, while "nobody has heard of this" almost always means a typo, and a
# record that conflated them would send half its readers looking for the wrong
# thing. The offending value travels as a structured field rather than in the
# message so the message stays the static, greppable constant every record in
# this seam is -- the value is the operator's own configuration, never a
# credential and never anything a user or a vault chose.
_UNKNOWN_PROTOCOL_EVENT = (
    "creek vault protocol selector is not recognized; using the local fallback -- "
    "unset CREEK_VAULT_PROTOCOL or set it to http"
)
# The third way a deployment lands on the local fallback with something wrong in
# its environment: the selector is honoured, but the URL it points at is one no
# transport can be built for. A third message rather than a share of either
# protocol one, because an operator reading a degrade needs to know *which
# variable* to go and look at, and a record that named the selector for a typo in
# the URL would send them to the wrong file. Static and value-free like its
# siblings: what was configured travels as structured fields, and the one field
# that could carry a value carries a component name instead -- see
# :func:`~services.creek_vault_url.classify_vault_url`. One message for all four
# defects, with the defect itself as a field, on the same reasoning
# :mod:`dependencies.creek_vault`'s
# ``binding`` field follows: a dashboard should be able to count "the vault URL
# is unusable" without unioning four filters, and still break it down when it
# wants to.
_UNUSABLE_URL_EVENT = (
    "creek vault URL is unusable; using the local fallback -- "
    "fix CREEK_VAULT_URL or unset it to run without a vault"
)
# The same defect on the per-user path, and a separate message because the
# remedy is a different person's. The deployment-wide record tells an operator
# which variable to edit; this one is about a vault somebody connected for
# themselves, which no operator can fix by editing an environment. Neither the
# URL nor the account is named: the URL is the field most likely to have a
# credential in it, and the account did nothing wrong -- an ordinary user whose
# vault moved is not an incident, and filing them in a warning stream by id
# would read as one.
_UNUSABLE_STORED_URL_EVENT = (
    "a connected creek vault URL is unusable; that user gets the local fallback -- "
    "they can reconnect their vault to fix it"
)
# The same degrade for a different reason: the URL is shaped fine and points
# somewhere this server must not dial. A separate message because it is separate
# news -- the first is a vault that cannot be described, this is one that can be
# described and must not be reached, and only the second is ever the shape of an
# attempt on the deployment's own network.
_FORBIDDEN_STORED_DESTINATION_EVENT = (
    "a connected creek vault URL names a destination this server must not dial; "
    "that user gets the local fallback -- they can reconnect their vault to fix it"
)

# What the per-user degrade record says the configuration came from, in place of
# the environment variable name its deployment-wide sibling carries. A field
# rather than prose so the two records stay countable together on ``url_defect``
# while still being separable by where the bad value was stored.
_STORED_VAULT_SOURCE = "user_vault_connection"


def _protocol_fields(protocol: str) -> Mapping[str, str]:
    """Build the structured fields both unhonoured-selector records carry.

    One builder rather than two literals so the two branches cannot drift apart
    on a key name: a dashboard filtering on ``protocol`` should find the retired
    selector and the unrecognized one in the same query, since to an operator
    they are the same question ("what did my deployment ask for, and what will it
    actually do?") asked of two different answers.
    """
    return {"protocol": protocol, "supported_protocol": _PROTOCOL_HTTP}


# What the constructor says about each defect, keyed rather than branched so the
# refusal is a lookup and the four wordings sit where they can be read together.
# The environment variable's name is prefixed at the raise site rather than
# written into each clause, so no future member can be added that forgets to name
# the variable an operator has to go and fix. The forbidden-components and
# insecure-transport wordings are the ones this seam has always used and are
# preserved verbatim: they are in runbooks.
_REFUSAL_CLAUSES: Mapping[VaultUrlDefect, str] = {
    VaultUrlDefect.UNPARSEABLE: "is unusable: {detail}",
    VaultUrlDefect.FORBIDDEN_COMPONENTS: "must not carry these URL components: {detail}",
    VaultUrlDefect.MALFORMED: "is missing required URL components: {detail}",
    VaultUrlDefect.INSECURE_TRANSPORT: "must use https for a non-loopback host ({detail})",
}


def unusable_creek_vault_url() -> VaultUrlFinding | None:
    """Return what the runtime cannot use about the configured vault URL, else ``None``.

    Exists so a caller that *can* log once -- boot -- can say what the
    per-request path would otherwise only ever say at request rate, mirroring
    :func:`client_ip.unusable_throttle_prefix_config` for the same kind of
    setting.

    Unset and blank both answer ``None``. ``backend/.env.example`` ships
    ``CREEK_VAULT_URL`` present and empty, so treating blank as a fault would
    fire on every stock boot and teach operators to scroll past the finding that
    matters -- and running with no vault is this product's supported floor, not a
    misconfiguration. :func:`build_creek_vault_client` asks the same question the
    same way, deliberately: a variable holding nothing but a stray space would
    otherwise be unset to this check and configured-but-broken to the factory,
    which is the worst pairing available -- silence at boot, where an operator is
    actually looking, and a WARNING on every request, where it costs the most.
    """
    raw = os.getenv(CREEK_VAULT_URL_ENV_VAR)
    if raw is None or not raw.strip():
        return None
    return classify_vault_url(raw)


def _require_secure_vault_url(url: str) -> None:
    """Reject a vault URL that is unsafe to bind a credential to, failing closed.

    Guards the configured transport, :class:`HttpCreekVaultClient`, which sends
    the ``CREEK_VAULT_API_KEY`` bearer credential over the wire on every request
    -- so any future transport must keep calling it too. It is a free function
    rather than a method for exactly that reason: the rule belongs to the
    credential, not to whichever adapter happens to be carrying it today.

    It raises where :func:`build_creek_vault_client` degrades, and the asymmetry
    is the design rather than an oversight. The factory sits behind a per-request
    dependency, so a raise there costs the writer their entry over an optional
    capability. This constructor does not: a caller reaching it with a URL nobody
    classified is a programming error, and letting that through would bind the
    bearer credential to an endpoint no check approved. So it stays loud.

    The message names the variable an operator has to go and fix, repeats the
    finding's detail, and carries nothing else -- never the API key, never
    userinfo, never the configured value.

    ``from None`` is not decoration. The classifier
    (:func:`~services.creek_vault_url.classify_vault_url`) has already
    discarded the parser's exception, so nothing is being suppressed here today;
    the clause states the invariant at the boundary that must never regress,
    because the object it keeps out is the one guaranteed to quote a netloc --
    userinfo included -- into whatever traceback a 500 handler renders.
    :func:`_refuse_unratified` cuts its chain for the same reason.
    """
    finding = classify_vault_url(url)
    if finding is None:
        return
    clause = _REFUSAL_CLAUSES[finding.defect].format(detail=finding.detail)
    raise ValueError(f"{CREEK_VAULT_URL_ENV_VAR} {clause}") from None


def _url_defect_fields(finding: VaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the unusable-URL degrade record carries.

    A builder rather than a literal at the call site, for the reason
    :func:`_protocol_fields` is one: the key names are what a dashboard groups
    on, so they belong in one place. Three fields and no fourth -- the variable,
    the defect, and the defect's value-free detail. What is deliberately absent
    is the configured URL itself: it is the one setting most likely to have a
    credential pasted into it, and this record is emitted on the writer's request
    path, at request rate, into whatever aggregator the deployment ships to.
    """
    return {
        "env_var": CREEK_VAULT_URL_ENV_VAR,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }


def _stored_url_defect_fields(finding: VaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the per-user unusable-URL degrade carries.

    The same two defect fields as :func:`_url_defect_fields`, so one dashboard
    filter counts "the vault URL is unusable" across both paths, and
    ``config_source`` in place of ``env_var`` because there is no variable to
    name -- the value came out of a row. What is absent is the same in both:
    the configured URL, which is the setting most likely to have a credential
    pasted into it, and here also the account, which is nobody an operator
    should be reading about in a warning stream for having a vault that moved.
    """
    return {
        "config_source": _STORED_VAULT_SOURCE,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }


def _stored_destination_fields(finding: UserVaultUrlFinding) -> Mapping[str, str]:
    """Build the structured fields the per-user forbidden-destination degrade carries.

    The same three keys :func:`_stored_url_defect_fields` uses, deliberately, so
    one dashboard filter still counts "this user's vault could not be dialled"
    across both reasons while ``url_defect`` keeps them separable. Only the
    vocabulary behind ``url_defect`` differs, because the two questions have
    different answers: :class:`~services.creek_vault_url.VaultUrlDefect` says
    what is wrong with the URL's shape, and
    :class:`~services.creek_vault_url_user.UserVaultUrlDefect` says what is wrong
    with where it points.

    Absent here is what is absent there and one thing more: not the URL, which is
    the value most likely to have a credential in it; not the account, which is
    nobody an operator should read about for having a vault that moved; and not
    the host, which is the part of the URL this record would be most tempted to
    quote and is exactly the part a stranger chose.
    """
    return {
        "config_source": _STORED_VAULT_SOURCE,
        "url_defect": finding.defect.value,
        "url_detail": finding.detail,
    }


def _unsupported_message(capability: CreekCapability) -> str:
    """Build the body/key-free message for an unsupported-capability error.

    Kept here so both the reachable-but-unadvertised paths in
    :class:`HttpCreekVaultClient` and the no-vault-configured paths in
    :class:`LocalFallbackCreekVaultClient` derive the wire name from
    :class:`~domain.creek_vault.CreekCapability` rather than duplicating it as a
    literal that could silently drift from the enum.
    """
    return f"creek vault capability unsupported: {capability.value}"


class _CountingOutcome:
    """Count whatever vault failure escapes this block, then let it go on its way.

    The failure half of "one attempt, one outcome". Every wired capability wraps
    its real body in one of these and the body records its *own* success on the
    way out, so exactly one outcome is counted whichever way the call ends: the
    wrapper only ever fires on the exception path and the body only ever on the
    return path. That is a property of the structure rather than of each branch
    remembering to do it.

    A plain synchronous context manager even though every block it guards is
    ``await``-ing. It needs nothing from the event loop -- it looks at an
    exception on the way out and nothing else -- and staying synchronous keeps it
    non-generic, so the four capabilities' four different return types travel
    through it unchanged and untyped-around.

    Three things it deliberately does not do. It never matches bare ``Exception``
    or ``BaseException``: a cancellation must pass through untouched, and an
    unrelated internal bug must stay the loud defect it is rather than being
    relabelled a vault fault. It returns ``None`` from :meth:`__exit__`, so
    nothing is ever swallowed -- the caller sees precisely the exception it would
    have seen before telemetry existed. And it holds no state beyond the
    capability label, so nesting or reusing one is meaningless rather than
    dangerous.

    :class:`~domain.creek_vault.CreekVaultCareEscalationError` is matched
    alongside the error hierarchy precisely because it sits deliberately outside
    it: it is a successful, published answer that happens to arrive as an
    exception, and an escalation nobody counted is an escalation nobody knows
    happened.
    """

    def __init__(self, capability: CreekCapability) -> None:
        """Store the capability every outcome counted here is labelled with."""
        self._capability = capability

    def __enter__(self) -> None:
        """Enter the guarded block; there is nothing to set up."""

    def __exit__(
        self,
        _exc_type: type[BaseException] | None,
        error: BaseException | None,
        _traceback: TracebackType | None,
    ) -> None:
        """Count a vault failure on the way out, and never suppress it."""
        if isinstance(error, CreekVaultError | CreekVaultCareEscalationError):
            record_vault_outcome(
                outcome_for_error(error), self._capability, code=code_for_error(error)
            )


class HandshakeDegradeReason(enum.StrEnum):
    """Why a handshake degraded to :meth:`HandshakeResult.unavailable`.

    Callers still see exactly one degraded state -- that is the whole point of
    the unavailable result -- but operators need these apart: a contract-version
    skew is a coordination problem with a specific remedy (align the two pins),
    while an unreachable vault is an infrastructure problem, and a malformed
    payload is a vault bug. Values are the wire strings telemetry counts by, so
    they are part of this module's contract and must not be reworded casually.

    ``UNREACHABLE`` is the widest of these and its name still slightly
    overstates it: a 500 (a vault-side fault) lands there too, so telemetry
    should read it as "the call did not complete", not strictly as "the network
    is down".

    ``TIMED_OUT`` and ``AUTH`` are each carved out of exactly that width, and
    both sit after the members that predate them because these values are
    appended, never inserted or reordered -- they are the strings telemetry
    counts by, so moving one silently re-labels a historical series.

    A refused connection and a probe that ran out of time are both "no usable
    vault" to a caller, but they are not the same problem: a refusal says nothing
    answered, while a timeout says something did answer and then could not
    finish, so one remedy is to restore the vault and the other is to give it
    capacity. Collapsed together, the second reads as the first and sends an
    operator hunting a network that is perfectly fine.

    ``AUTH`` splits off for the same shape of reason. A refused credential and an
    unreachable vault are both "no usable vault" too, but their remedies are
    opposite: rotate a key, or go and see whether the vault is up. Collapsed
    together -- as they were -- an operator whose key was rotated out from under
    them spends the incident checking a network that is perfectly healthy.
    """

    UNREACHABLE = "unreachable"
    MALFORMED_PAYLOAD = "malformed_payload"
    INCOMPATIBLE_VERSION = "incompatible_version"
    VAULT_REPORTED_UNAVAILABLE = "vault_reported_unavailable"
    TIMED_OUT = "timed_out"
    AUTH = "auth"


# Which outcome each handshake result is counted as. A table rather than a branch
# tree, so attributing a probe costs a lookup and adding a degrade reason costs a
# line: the ``None`` key is the successful probe, and the two availability
# reasons deliberately share :attr:`~VaultTelemetryOutcome.UNAVAILABLE` because a
# vault that reported itself unavailable and one that could not be reached are
# the same story to whoever is on call. The distinction they *do* keep lives in
# :attr:`HttpCreekVaultClient.last_degrade_reason`, which is a finer instrument
# for a narrower question.
_HANDSHAKE_OUTCOME_BY_DEGRADE_REASON: Mapping[
    HandshakeDegradeReason | None, VaultTelemetryOutcome
] = {
    None: VaultTelemetryOutcome.SUCCESS,
    HandshakeDegradeReason.TIMED_OUT: VaultTelemetryOutcome.TIMEOUT,
    HandshakeDegradeReason.UNREACHABLE: VaultTelemetryOutcome.UNAVAILABLE,
    HandshakeDegradeReason.VAULT_REPORTED_UNAVAILABLE: VaultTelemetryOutcome.UNAVAILABLE,
    HandshakeDegradeReason.MALFORMED_PAYLOAD: VaultTelemetryOutcome.SCHEMA_FAILURE,
    HandshakeDegradeReason.INCOMPATIBLE_VERSION: VaultTelemetryOutcome.INCOMPATIBLE_VERSION,
    HandshakeDegradeReason.AUTH: VaultTelemetryOutcome.AUTH_FAILED,
}

# The vault's capability document, relative to the configured base URL.
_CAPABILITIES_PATH = "/v1/capabilities"

# The collection a journal entry is upserted into, relative to the configured
# base URL. One entry is one resource: the write is a ``PUT`` of the entry's own
# id, which is what makes a re-send idempotent (the vault edits the fragment it
# already keyed off that id instead of appending a second one). This and the
# capability document are the only ``/v1`` shapes Creek has ratified.
_JOURNAL_ENTRIES_PATH = "/v1/journal-entries/"


# The whole-corpus frequency aggregate, relative to the configured base URL. Not
# a resource but a computation over every admitted fragment, so it is read from
# one collection-level URL that takes no identifier -- and, on the ratified
# surface, no parameter of any kind either.
_WHEEL_PATH = "/v1/wheel"

# Where a reflection is asked for, relative to the configured base URL. A
# reflection is requested rather than addressed: adepthood posts an ad-hoc body
# to the collection instead of naming a fragment the vault already stores, so
# there is no per-resource URL to ``PUT`` the way a journal entry has.
_REFLECTIONS_PATH = "/v1/reflections"

# Where a document is handed over, relative to the configured base URL.
# Published at contract 0.8.0 and read off the vendored bundle rather than
# guessed: a ``POST`` of the collection, never a ``PUT`` of a per-document URL.
# The idempotency key is ``external_id``, a *field* of ``UploadRequest``, so the
# vault keys a re-send off the body it reads rather than off a URL adepthood
# assembled -- which is also why nothing on this path builds a path segment. An
# earlier implementation invented ``PUT /v1/uploads/{external_id}``; Creek has
# never served that route, and the refusal that replaced it stood until the real
# one was published.
_UPLOADS_PATH = "/v1/uploads"

# One AI-authored draft is addressed by the caller-owned external id in its URL.
# Published at contract 0.15.0; unlike uploads this is a resource-level PUT and
# DELETE, and the distinction preserves Creek's fixed AI attribution.
_VOICE_DRAFTS_PATH = "/v1/voice-drafts/"

# Where the vault writes one margin note's letter (contract 0.17.0). Addressed by
# the same caller-owned external id as the Voice Draft it stores, so the draft is
# withdrawn through :data:`_VOICE_DRAFTS_PATH` exactly as a mirrored one is.
_LETTERS_PATH = "/v1/letters/"

# Where a whole-vault classification pass and one linker stage are asked for,
# relative to the configured base URL. Two collections, ``POST``ed to with a body
# and no identifier of any kind: neither route takes a fragment selector, and
# neither ever will -- an id list would be an enumeration primitive over a corpus
# this consumer is not permitted to read. Read off the vendored bundle rather
# than assembled from a pattern, for the reason :data:`_UPLOADS_PATH` records:
# an earlier capability here was given a route Creek never served, and the way
# that is not repeated is that only published routes are spelled.
_CLASSIFICATIONS_PATH = "/v1/classifications"
_LINKS_PATH = "/v1/links"
_JOBS_PATH = "/v1/jobs"

# The percent-encoded form of ``.``, used to neutralize a dot segment in an
# entry id (see :func:`_entry_path_segment`). Uppercase because RFC 3986 names
# uppercase hex the normal form for percent-encoding.
_ENCODED_DOT = "%2E"

# Statuses that mean "your credential was refused" rather than "the vault is
# missing". Checked before any body parsing, since a gateway rejecting the
# bearer will not answer in the vault's error vocabulary at all.
_CREDENTIAL_REJECTED_STATUSES: frozenset[int] = frozenset(
    {HTTPStatus.UNAUTHORIZED, HTTPStatus.FORBIDDEN}
)

# The two 4xx statuses that are *not* a statement about the request we sent.
# The rest of the 4xx range faults our payload, but 408 says the vault's own
# clock ran out waiting and 429 says it is shedding load: both are "come back
# later" -- an availability story identical to a 5xx, and both are cured by
# waiting rather than by changing anything in adepthood. Classifying them as
# contract defects would send an operator hunting a bug that is not there.
_RETRYABLE_CLIENT_STATUSES: frozenset[int] = frozenset(
    {HTTPStatus.REQUEST_TIMEOUT, HTTPStatus.TOO_MANY_REQUESTS}
)

# Vault error codes that mean adepthood got the call wrong -- a bad payload, a
# capability we should not have claimed, a version we should not have pinned, a
# path this server does not serve, or a request for material above the ceiling
# that was declared. Every one of them is fixed by changing adepthood, so they
# map to a contract error, and Creek's own ``retry-policy.json`` marks all five
# terminal: retrying without changing the request cannot help.
#
# ``UNSUPPORTED_SOURCE`` (#3771) joins them on the same rule: a ``415`` refusing
# the file's type is answered the same way however often it is sent.
#
# ``NOT_FOUND`` is a *routing* code in Creek's vocabulary -- no such endpoint --
# and is never emitted for a vault object, so it faults our URL rather than
# reporting an absent vault. ``PRIVACY_REFUSED`` means we asked for material
# above the declared ceiling, which is likewise ours to correct.
#
# ``TEMPORARILY_UNAVAILABLE`` and ``UNAVAILABLE`` are deliberately absent: both
# are the vault reporting on *itself*, which is an availability fault, and that
# is the same rule that kept the first of them out from the start.
_CONTRACT_ERROR_CODES: frozenset[VaultErrorCode] = frozenset(
    {
        VaultErrorCode.INVALID_REQUEST,
        VaultErrorCode.UNSUPPORTED_CAPABILITY,
        VaultErrorCode.INCOMPATIBLE_VERSION,
        VaultErrorCode.PRIVACY_REFUSED,
        VaultErrorCode.NOT_FOUND,
        VaultErrorCode.UNSUPPORTED_SOURCE,
    }
)


# The static, capability-named messages the ingest, wheel, and reflection paths
# may raise with, interned so each is value-identical wherever it is used.
_INGEST_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.JOURNAL)
_INGEST_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.JOURNAL)
_CREDENTIAL_REJECTED_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.JOURNAL)
_JOURNAL_WITHDRAW_FAILED_MESSAGE = _capability_message(
    _CALL_FAILED, CreekCapability.JOURNAL_WITHDRAW
)
_JOURNAL_WITHDRAW_REJECTED_MESSAGE = _capability_message(
    _REQUEST_REJECTED, CreekCapability.JOURNAL_WITHDRAW
)
_JOURNAL_WITHDRAW_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.JOURNAL_WITHDRAW
)
_UPLOAD_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.UPLOAD)
_UPLOAD_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.UPLOAD)
_UPLOAD_CREDENTIAL_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.UPLOAD)
_UPLOAD_BUNDLE_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.UPLOAD_BUNDLE)
_UPLOAD_BUNDLE_REJECTED_MESSAGE = _capability_message(
    _REQUEST_REJECTED, CreekCapability.UPLOAD_BUNDLE
)
_UPLOAD_BUNDLE_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.UPLOAD_BUNDLE
)
_VOICE_DRAFT_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.VOICE_DRAFTS)
_VOICE_DRAFT_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.VOICE_DRAFTS)
_VOICE_DRAFT_CREDENTIAL_MESSAGE = _capability_message(
    _CREDENTIAL_REJECTED, CreekCapability.VOICE_DRAFTS
)
_LETTER_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.LETTERS)
_LETTER_REJECTED_MESSAGE = _capability_message(_REQUEST_REJECTED, CreekCapability.LETTERS)
_LETTER_CREDENTIAL_MESSAGE = _capability_message(_CREDENTIAL_REJECTED, CreekCapability.LETTERS)
_WHEEL_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.WHEEL)
_REFLECT_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.REFLECT)
_PIPELINE_FAILED_MESSAGE = _capability_message(_CALL_FAILED, CreekCapability.PIPELINE)
_PIPELINE_UNREADABLE_MESSAGE = _capability_message(_RESPONSE_UNREADABLE, CreekCapability.PIPELINE)

# The privacy ceiling adepthood presents when it drives the batch pipeline, and
# the same value in the vocabulary the header speaks. ``personal`` for the reason
# :data:`_WHEEL_TIER_CEILING` gives at length and one more besides: creek ranks
# unclassified content with personal, and a pass that ran at ``open`` would
# silently decline to classify every not-yet-classified fragment -- which is the
# entire population this pass exists for, so an ``open`` ceiling here would make
# the call a no-op that looked like work. Nothing above personal is reachable:
# intimate content never crosses this seam in either direction, and Creek caps a
# network consumer below it independently.
#
# Read twice for one reason, as the wheel's is: outbound it is *declared*, in
# :data:`_CEILING_HEADER`; inbound it is the widest ceiling adepthood is willing
# to **accept**, which the parsers verify the vault's echo against.
_PIPELINE_TIER_CEILING = VaultTierCeiling.PERSONAL
_PIPELINE_WIRE_CEILING = wire_ceiling_for(_PIPELINE_TIER_CEILING)

# Withdrawal carries no prose and returns no identity, but it must be admitted
# to remove either network-storable journal tier. ``personal`` is therefore the
# narrowest ceiling that can retract every copy this adapter could have created;
# intimate remains unspellable on the wire.
_JOURNAL_WITHDRAW_TIER_CEILING = VaultTierCeiling.PERSONAL
_JOURNAL_WITHDRAW_WIRE_CEILING = wire_ceiling_for(_JOURNAL_WITHDRAW_TIER_CEILING)

# How long one cold embedding stage may hold the wire. Creek's own schema is
# explicit that ``eddies`` and ``threads`` fill a vector cache on first use -- a
# local sentence-transformer pass over every uncached fragment, minutes of work
# on a large vault -- and equally explicit that these are writes its server
# deadline deliberately does not shed. So the ordinary
# :data:`_VAULT_TOTAL_DEADLINE_SECONDS` is not merely tight here, it is the wrong
# question: a call cut off at thirty seconds abandons work the vault is still
# doing and will still have done.
#
# It is nonetheless a bound rather than an absence of one, and a modest one. The
# vector store is a *cache*, so the work a truncated call performed still lands
# and the next pass resumes from it: the honest budget is therefore whatever a
# caller can afford to wait, not whatever a cold vault might need, because the
# pass converges over repetition either way. What this number must not do is sit
# below :data:`_VAULT_TIMEOUT_SECONDS`, which is the per-phase read budget the
# pooled client applies -- a deadline the transport quietly caps is a deadline
# that does not exist, which is why the override travels as an httpx timeout as
# well as an asyncio one.
_COLD_EMBEDDING_DEADLINE_SECONDS = 45.0

# Which stages get that longer budget. A table rather than a condition, so a
# stage added to the linker vocabulary has to be given a budget rather than
# inheriting one by falling through an ``else``. ``embeddings`` is absent
# because it answers with a durable job handle rather than inside the request;
# its admission still waits on the content lock, which every pipeline call
# hears out (#3860), as the clustering stages do to a 0.55 vault (#3995).
_LINK_STAGE_DEADLINE_SECONDS: Mapping[VaultLinkStage, float] = {
    VaultLinkStage.EDDIES: _COLD_EMBEDDING_DEADLINE_SECONDS,
    VaultLinkStage.THREADS: _COLD_EMBEDDING_DEADLINE_SECONDS,
}


@dataclass(frozen=True)
class _CallDepartures:
    """The two ways one vault call may depart from the standing request defaults.

    A value rather than two more keyword parameters, because the sender already
    takes a verb, a URL, a body and a ceiling, and a signature that keeps growing
    a flag per capability is one nobody reads before adding the next. Both fields
    default to the standing behaviour, so a call that departs from neither says
    nothing at all -- which is most calls.

    Attributes:
        contract_versioned: Whether to carry :data:`_CONTRACT_VERSION_HEADER`.
            ``True`` by default so a capability added later carries it without
            anyone remembering; the capability document fetch is the sole opt-out,
            because the negotiation endpoint must never itself fail to negotiate.
        deadline: A whole-request budget in place of
            :data:`_VAULT_TOTAL_DEADLINE_SECONDS`, for the one class of call that
            genuinely cannot fit inside it. ``None`` is not "no deadline" but
            "the standing one".
        forwards_provider_key: Whether this route spends a writer's
            request-scoped key (reflections, letters, the classification pass).
            ``False`` by default, so a capability added later never carries a
            key unless it says so.
        waits_on_content_lock: Whether the route is one of Creek's content-lock
            participants, whose busy answer arrives after the standing ``read``
            phase (:mod:`services.creek_vault_lock_wait`, #3860).
    """

    contract_minor: str = CONTRACT_MINOR
    contract_versioned: bool = True
    deadline: float | None = None
    forwards_provider_key: bool = False
    waits_on_content_lock: bool = False


#: The departures of a call that departs from nothing, and of the one call that
#: opts out of the contract header. Module constants rather than constructions at
#: each site, so the common case allocates nothing and reads as the default it is.
_STANDING_CALL = _CallDepartures()
_UNVERSIONED_CALL = _CallDepartures(contract_versioned=False)
_READING_CALL = _CallDepartures(contract_minor="0.25", deadline=30.0)
# A call onto a content-lock participant (#3860): the journal write and
# withdrawal, the Voice Draft write and delete, and every pipeline admission.
_LOCK_PARTICIPANT_CALL = _CallDepartures(waits_on_content_lock=True)

# A journal write or withdrawal that carries a revision declares the minor that
# published it (#3917); one that carries none keeps the pin. Both wait on the
# content lock.
_REVISIONED_CALL = _CallDepartures(
    contract_minor=JOURNAL_REVISIONS_SINCE_MINOR, waits_on_content_lock=True
)

# The owner export (#3579): 0.27 and a longer deadline, both explained in
# :mod:`services.creek_vault_export_wire`.
_EXPORT_CALL = _CallDepartures(
    contract_minor=VAULT_EXPORT_SINCE_MINOR, deadline=EXPORT_DEADLINE_SECONDS
)

# The two praxis reads (#3908): 0.49, on those calls alone.
_PRAXIS_CALL = _CallDepartures(contract_minor=PRAXIS_PAGES_SINCE_MINOR)

# The access-log read (#3886), by the minor it declares: 0.54, whose grant rows
# carry their reason, to a vault listing it, else 0.53.
_ACCESS_LOG_CALLS: Final = {
    minor: _CallDepartures(contract_minor=minor)
    for minor in (OPERATOR_GRANT_SINCE_MINOR, ACCESS_LOG_SINCE_MINOR)
}


def _revisioned(revision: int | None) -> _CallDepartures:
    """A journal call's departures: 0.52 when it carries a revision, else the pin.

    Both wait on the content lock (#3860); the minor is the only thing a
    revision changes.
    """
    return _LOCK_PARTICIPANT_CALL if revision is None else _REVISIONED_CALL


# The pipeline status read (#3775, #3795), by the minor it declares: 0.37, whose
# answer carries whole-corpus totals, to a vault listing it, else 0.34.
_PIPELINE_STATUS_CALLS: Final = {
    minor: _CallDepartures(contract_minor=minor) for minor in PIPELINE_STATUS_MINORS
}

# The job-status poll against a vault that serves contract 0.26, which is the
# minor whose failed job says *why* it failed (Creek-Vault#1877). Only this read
# departs: the body it changes is the status document, and every other call --
# the admission that carries the writer's key included -- stays on the pin.
_FAILURE_CODE_POLL = _CallDepartures(contract_minor=JOB_FAILURE_CODE_SINCE_MINOR)

# The same poll against a 0.29 vault, whose failed job can also say ``busy``.
_BUSY_CODE_POLL = _CallDepartures(contract_minor=BUSY_FAILURE_CODE_SINCE_MINOR)

# The same poll against a vault that can say no model ran the pass
# (``inference_unavailable``, Creek-Vault#2152, #3817).
_INFERENCE_CODE_POLL = _CallDepartures(contract_minor=INFERENCE_UNAVAILABLE_SINCE_MINOR)

# The poll's departures by the minor that earns them, newest first: the first
# one a vault's handshake lists is the one declared to it.
_JOB_POLLS_NEWEST_FIRST: Final = (
    (INTERRUPTED_SINCE_MINOR, _CallDepartures(contract_minor=INTERRUPTED_SINCE_MINOR)),
    (INFERENCE_UNAVAILABLE_SINCE_MINOR, _INFERENCE_CODE_POLL),
    (BUSY_FAILURE_CODE_SINCE_MINOR, _BUSY_CODE_POLL),
    (JOB_FAILURE_CODE_SINCE_MINOR, _FAILURE_CODE_POLL),
)


def _job_status_departures(handshake: HandshakeResult) -> _CallDepartures:
    """Declare the newest failure-code minor a vault listed on a job poll, else the pin.

    Creek refuses any minor its ``supported_contract_minors`` does not name, and
    the deployed managed vaults run older images, so an older vault keeps
    hearing a minor it serves and answers its own body, whose failed job carries
    fewer codes or none. Read on every poll from the last handshake the vault
    answered (#3865), so a probe that timed out does not narrow the declaration.
    """
    for minor, departures in _JOB_POLLS_NEWEST_FIRST:
        if handshake.serves_minor(minor):
            return departures
    return _STANDING_CALL


# The departures one reflection runs under: keyed, like the letter route beside
# it, and one of the two calls that ask for the standing deadline *explicitly*.
# Its deadline is :data:`_VAULT_TOTAL_DEADLINE_SECONDS` rather than a longer
# one, so
# nothing about how long a reflection may take changes here -- what changes is
# that the deadline becomes *reachable*. Naming it is the only way to say so,
# because the standing path leaves the pooled client's per-phase budgets in
# place and that client's ``read`` phase is :data:`_VAULT_TIMEOUT_SECONDS`: a
# phase budget is checked long before a whole-request deadline is, so a
# reflection asked for without a named deadline died ten seconds from request
# to first byte -- the vault's model wake included -- however generous the
# ``asyncio.timeout`` around it looked. Creek-Vault's ADR 0016 R2 holds a
# reflection to a p95 of 25 s measured from the vault's receipt of the request,
# and a promise the transport cuts off at 10 s is not a promise anybody can
# measure, which is why the warm-pool latency harness names this widening as
# its prerequisite.
_REFLECTION_CALL = _CallDepartures(
    deadline=_VAULT_TOTAL_DEADLINE_SECONDS, forwards_provider_key=True
)

# The departures one letter runs under: the reflection's values, for the
# reflection's reason (#3493) -- a letter wakes the same model on the same
# ``generation`` chokepoint, and this call site had simply not been given the
# named deadline. Its own constant rather than an alias of
# :data:`_REFLECTION_CALL`, so the two agree on a value and not an identity;
# ``test_a_letter_runs_under_the_widened_phase_budgets`` holds both halves.
_LETTER_CALL = _CallDepartures(deadline=_VAULT_TOTAL_DEADLINE_SECONDS, forwards_provider_key=True)

# The whole-request budget for one ``POST /v1/uploads`` (#3858). Five minutes,
# because the upload is a write the vault runs to completion. Creek dispatches it
# through ``write_off_loop``, which its own 30 s server deadline deliberately
# does not bind: the caller is meant to wait and hear the true answer, not be
# told it timed out about a write that landed. Under the standing departures
# the pooled client's ``read`` phase cut every upload at
# :data:`_VAULT_TIMEOUT_SECONDS`, from request to first byte. On 2026-11-29 that
# had two effects. A split part still ingesting minutes later on a throttled
# vault read as unresponsive. So did the vault's own answer to the resend, a
# ``503 temporarily_unavailable`` with ``Retry-After`` that arrived 11.2 s in,
# after waiting about 11 s for the content lock. A run that never hears the
# busy answer never takes the wait it names, and so cycled forever.
#
# Why 300 s. The largest body this call sends is bounded:
# :data:`~services.creek_vault_upload_limits.MANAGED_UPLOAD_BODY_BYTES` (1 MiB)
# on a managed vault, and ``splitSeedExport.ts`` keeps each part under 700 KiB
# zipped, about 2 MiB of conversation JSON. On a shared-cpu-1x Machine at its
# 6.25% baseline, a part a full core ingests in 15-20 s takes about 16 times
# longer, roughly 240-320 s. The live part had written 457 fragments and was
# still going minutes in. Five minutes covers that, and it is the bound the
# frontend's own request timeout is set above. It is still a bound. An upload
# past it is answered ``vault_unresponsive``, and the resend is safe because
# ``external_id`` is Creek's idempotency key. It also stays under Railway's
# documented 15-minute request ceiling. It costs a waiting coroutine and one
# pooled connection, never CPU, and the Seed run sends one document at a time.
_UPLOAD_DEADLINE_SECONDS = 300.0

# The departures one upload runs under. Not keyed: an upload spends no
# provider key, and that is unchanged here.
_UPLOAD_CALL = _CallDepartures(deadline=_UPLOAD_DEADLINE_SECONDS)

# An upload that carries ``if_exists`` declares the minor that published it,
# 0.57 (#3869), on the same budget; one that carries none keeps the call above.
_IF_EXISTS_UPLOAD_CALL = _CallDepartures(
    contract_minor=UPLOAD_IF_EXISTS_SINCE_MINOR, deadline=_UPLOAD_DEADLINE_SECONDS
)

# A single-file upload to a vault that stages a busy upload declares 0.59
# (#4006), with or without ``if_exists``, on the same budget: 0.59 serves every
# field 0.57 does, and a busy vault then answers ``202 staged`` rather than
# making the call wait out its lock.
_STAGED_UPLOAD_CALL = _CallDepartures(
    contract_minor=UPLOAD_STAGED_SINCE_MINOR, deadline=_UPLOAD_DEADLINE_SECONDS
)

# The poll of a staged upload's job, declared at 0.59 so its upload codes are
# served (#4006). A status read, so the standing deadline.
_UPLOAD_JOB_POLL = _CallDepartures(contract_minor=UPLOAD_STAGED_SINCE_MINOR)


def _upload_departures(handshake: HandshakeResult, request: VaultUploadRequest) -> _CallDepartures:
    """The minor a single-file upload declares: 0.59, else 0.57 with ``if_exists``, else the pin."""
    if serves_staged_uploads(handshake):
        return _STAGED_UPLOAD_CALL
    return _UPLOAD_CALL if request.if_exists is None else _IF_EXISTS_UPLOAD_CALL


# The departures one bundle upload runs under (#3884): 0.58, on this call
# alone, and the upload's own budget. A bundle is held to the upload's managed
# body ceiling, so it is no larger than one upload, and Creek answers it within
# its own 45 s soft budget by deferring any member that budget did not reach.
_UPLOAD_BUNDLE_CALL = _CallDepartures(
    contract_minor=UPLOAD_BUNDLE_SINCE_MINOR, deadline=_UPLOAD_DEADLINE_SECONDS
)


def _widened_phase_budgets(deadline: float) -> httpx.Timeout:
    """The per-phase budgets one over-long call runs under.

    Only ``read`` moves. Connecting, writing the request and acquiring a pooled
    connection are no slower against a vault that is busy computing than against
    an idle one, so widening them would buy nothing and would blunt the two
    budgets that catch a genuinely unreachable host. ``read`` is the phase that
    has to move, because it is the one a vault spends its embedding pass inside
    -- and because it is restarted on every socket read, it is a floor on how
    long the call may take rather than a ceiling, which is why the whole-request
    deadline is still applied around it.
    """
    return httpx.Timeout(
        connect=_VAULT_TIMEOUT_SECONDS,
        read=deadline,
        write=_VAULT_TIMEOUT_SECONDS,
        pool=_VAULT_TIMEOUT_SECONDS,
    )


def _build_pooled_vault_client(
    *, transport: httpx.AsyncBaseTransport | None = None
) -> httpx.AsyncClient:
    """Build a vault HTTP client: bare, credential-free, budget-bound.

    Deliberately carries no ``base_url`` and no authorization header. The pooled
    connection is shared by every :class:`HttpCreekVaultClient` in the process,
    so binding a URL or a credential to it would both leak the key into a
    long-lived object and invalidate the pool whenever the vault is
    reconfigured. Each adapter supplies its own absolute URL and builds its own
    header per request; the pool contributes only the reused connection and the
    timeout budget.

    ``transport`` separates the two pools this seam keeps. ``None`` reproduces
    the operator path byte for byte (httpx: ``allow_env_proxies = trust_env and
    transport is None``); passing one empties httpx's proxy mounts, so an ambient
    ``HTTPS_PROXY`` cannot resolve the host itself and route around the pin.
    """
    # ``follow_redirects`` is pinned rather than inherited from httpx's default:
    # not following redirects is a security property here, not a preference.
    # httpx preserves an *explicitly set* ``Authorization`` header across a
    # same-scheme cross-host redirect, so a hijacked or compromised vault could
    # 302 our bearer straight to an attacker's host. Refusing to follow turns
    # that into a non-2xx status, which degrades the handshake to unreachable.
    #
    # No ``limits=``: httpx ignores it beside a transport, so one added here
    # would bound this pool alone and never ``PINNED_CONNECTION_LIMITS``.
    return httpx.AsyncClient(
        timeout=_VAULT_HTTP_TIMEOUT, follow_redirects=False, transport=transport
    )


def _build_pinned_vault_client() -> httpx.AsyncClient:
    """Build the vault HTTP client that dials only checked addresses.

    Delegates its client-level settings -- not the pool's limits, which ride on
    the transport -- since two builders are two places to forget
    ``follow_redirects=False`` and let a hijacked vault redirect the bearer.
    """
    return _build_pooled_vault_client(transport=build_pinned_destination_transport())


class _VaultHttpPool:
    """Lazily built, closable holder for the shared vault HTTP client.

    An object rather than a module-level mutable, so building and closing the
    connection pool needs no ``global`` rebinding and so a test can substitute a
    pool with a scripted factory. Building is deferred until the first request:
    constructing a vault adapter must not open a connection pool, since an
    adapter is built per call site while a deployment with no reachable vault
    should never allocate one at all.
    """

    def __init__(self, build: Callable[[], httpx.AsyncClient] | None = None) -> None:
        """Store the client factory (defaulting to the production one) unbuilt."""
        self._build = build if build is not None else _build_pooled_vault_client
        self._client: httpx.AsyncClient | None = None

    def get(self) -> httpx.AsyncClient:
        """Return the pooled client, building it on first use and reusing it after."""
        if self._client is None:
            self._client = self._build()
        return self._client

    async def aclose(self) -> None:
        """Close the pooled client if one was built; idempotent by design.

        Clears the slot before awaiting the close so a repeat call (shutdown can
        be reached by more than one path) is a silent no-op, and so a later
        :meth:`get` builds a fresh client rather than handing back a closed one.
        """
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()


# The process-wide pool the deployment-wide vault borrows its connection from.
_VAULT_HTTP_POOL = _VaultHttpPool()

# Its twin for vaults users connected for themselves. Two pools because there
# are two rule sets: an operator's URL may name loopback, a user's may not.
_PINNED_VAULT_HTTP_POOL = _VaultHttpPool(build=_build_pinned_vault_client)


async def close_creek_vault_http_pool() -> None:
    """Release both pools at shutdown; one forgotten outlives the process."""
    await _VAULT_HTTP_POOL.aclose()
    await _PINNED_VAULT_HTTP_POOL.aclose()


def _refuse_unratified(capability: CreekCapability) -> NoReturn:
    """Refuse a capability whose request/response shape adepthood cannot know yet.

    Raised with ``from None`` so no upstream exception rides along as a cause or
    context -- the same privacy discipline the transport-error paths follow.
    """
    raise CreekCapabilityUnsupportedError(_unsupported_message(capability)) from None


def _journal_external_id(entry_id: int) -> str:
    """The ``external_id`` a journal write sends an entry under: its id, as text.

    One spelling for both the ``PUT`` path segment and the scoped
    classification's ``journal_external_ids`` (#3859), so the scope always names
    exactly the identity the write created.
    """
    return str(entry_id)


def _classification_answer(
    response: httpx.Response,
) -> VaultClassificationPass | VaultPipelineJob:
    """Read one classification answer: a durable job, counts, or a normalized failure.

    Shared by the whole-corpus and the scoped pass, which differ only in their
    body, so the two cannot drift into two ideas of what Creek answered.
    """
    if not response.is_success:
        raise _read_failure(CreekCapability.PIPELINE, response) from None
    payload = _pipeline_payload(response)
    if response.status_code == HTTPStatus.ACCEPTED:
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
        return _accepted_pipeline_job(payload, VaultPipelineStage.CLASSIFY)
    result = _classification_pipeline_result(payload)
    record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
    return result


def _entry_path_segment(entry_id: int) -> str:
    """Encode an entry id into exactly one path segment that cannot climb out of it.

    ``quote(..., safe="")`` blocks the obvious escape by encoding ``/``, but it
    leaves a dot alone even with nothing marked safe -- so a segment of ``..``
    survives encoding intact and every URL parser (httpx included) then
    normalizes it away, aiming the ``PUT`` one level above the journal
    collection. Encoding the dot with :data:`_ENCODED_DOT` is what makes the
    segment inert; a percent-encoded dot is not a dot segment, so nothing
    normalizes it. An id is an integer today, so this changes no URL adepthood
    actually builds -- it is here because the entry *body* is what rides on this
    request, and a future identifier type must not be able to redirect it by its
    shape alone.

    The journal entry is the only identifier adepthood puts in a URL. An
    upload's ``external_id`` is a *field* of Creek's published ``UploadRequest``
    and its route takes no identifier at all, so there is nothing on that path
    for this rule to protect -- which is why this is a single function again
    rather than a shared one with one caller.
    """
    return quote(_journal_external_id(entry_id), safe="").replace(".", _ENCODED_DOT)


def _voice_draft_path_segment(external_id: str) -> str:
    """Encode one external id as an inert path segment.

    Production ids are already lowercase hex behind a fixed prefix. Keeping the
    adapter safe for any protocol-conforming caller still matters: a slash or
    dot segment in a directly constructed request must not redirect the essay
    to another resource.
    """
    return quote(external_id, safe="").replace(".", _ENCODED_DOT)


def _vault_error_code(response: httpx.Response) -> VaultErrorCode | None:
    """Read the vault's own error code from an error body, parsing only what we know.

    Four narrowing steps, each of which fails to ``None`` rather than raising: a
    body that is not JSON, JSON that is not an object, a ``code`` that is not a
    string, and a string that is not one of :class:`VaultErrorCode`'s members.
    The last step is the security-relevant one -- an unrecognized code is
    *dropped*, never stored or echoed, so a compromised vault cannot inject text
    (control characters and all) into an exception message or a log record.
    """
    try:
        payload = response.json()
    except ValueError:
        return None
    if not isinstance(payload, Mapping):
        return None
    return _coerce_error_code(payload.get("code"))


def _coerce_error_code(raw: object) -> VaultErrorCode | None:
    """Map a wire ``code`` string onto our enum, dropping anything unrecognized."""
    if not isinstance(raw, str):
        return None
    try:
        return VaultErrorCode(raw)
    except ValueError:
        return None


def _availability_failure(
    response: httpx.Response, message: str, code: VaultErrorCode | None = None
) -> CreekVaultError:
    """Return the availability failure *response* reports: a wait, or an absence.

    The single place that distinction is made -- every ``/v1`` route, coded
    and uncoded path alike -- which is what keeps the two model-backed routes
    from telling a writer two stories about one cap (Creek-Vault#1903 step 6).

    A wait on the vault's own ``rate_limited`` code, whatever status carried
    it (code first, as its callers document), or on a bare ``429`` -- an
    intermediary's shed carries no code to misattribute. Since the 0.21 pin
    both routes send the code. The full argument is in
    :mod:`tests.test_creek_vault_rate_limited`.

    Args:
        response: The non-2xx answer being classified.
        message: The static, capability-named message to raise with.
        code: The vault's own reason, when it named one we recognize.

    Returns:
        :class:`CreekVaultRateLimitedError` for a 429 or a ``rate_limited`` code, else
        :class:`CreekVaultUnavailableError` -- the same degrade for every
        existing caller, since the first is a subclass of the second.
    """
    kind = (
        CreekVaultRateLimitedError
        if signals_rate_limit(response.status_code, code)
        else CreekVaultUnavailableError
    )
    return kind(message, code=code, retry_after_seconds=read_retry_after_seconds(response.headers))


def _faults_our_request(response: httpx.Response) -> bool:
    """Return whether an uncoded status blames the request adepthood sent.

    True for the 4xx range, minus :data:`_RETRYABLE_CLIENT_STATUSES` -- a
    throttled or timed-out call says nothing about the payload, so treating it
    as a contract defect would be a false accusation an operator then has to
    disprove.
    """
    return response.is_client_error and response.status_code not in _RETRYABLE_CLIENT_STATUSES


def _write_failure(
    response: httpx.Response,
    *,
    call_failed: str,
    request_rejected: str,
    credential_rejected: str,
) -> CreekVaultError:
    """Classify a non-2xx write response into the failure it actually is.

    Shared by both write capabilities -- journal ingest and document upload --
    because the *classification* is a property of the answer rather than of what
    was being written. Only the three static messages differ, and they are
    parameters precisely so each capability names itself in what it raises.

    The order encodes what each answer tells an operator to do:

    1. A code we recognize is authoritative over the status class. Creek
       publishes ``privacy_refused`` at 403, and 403 is also a
       credential-rejected status -- so deciding on status first reported a
       privacy refusal as a rejected credential, sending an operator to rotate
       a key that was never refused while the actual remedy (ask for less
       material) went unmentioned. The read paths consulted the code first for
       exactly this reason; this path now matches them.
    2. With no readable code, a credential-rejected status is a configuration
       fault with its own remedy. This is where the status-first rule was
       genuinely right and is kept: a gateway that rejects our bearer never
       reaches the vault's error vocabulary, so an uncoded 401 or 403 really is
       a credential problem.
    3. Otherwise the status class decides: a 4xx means the vault faulted the
       request we sent (ours to fix), and everything else -- 5xx, a redirect we
       refuse to follow -- means the call did not land (not ours).
       :data:`_RETRYABLE_CLIENT_STATUSES` is the documented exception to that
       rule: two 4xx statuses describe the vault's own state rather than our
       request, so they answer to the availability story instead.
    """
    code = _vault_error_code(response)
    if code is not None:
        return (
            CreekVaultContractError(request_rejected, code=code)
            if code in _CONTRACT_ERROR_CODES
            else _availability_failure(response, call_failed, code)
        )
    return _uncoded_write_failure(
        response,
        call_failed=call_failed,
        request_rejected=request_rejected,
        credential_rejected=credential_rejected,
    )


def _failure_degrade_reason(exc: Exception) -> HandshakeDegradeReason:
    """Attribute a handshake call failure to AUTH or to the availability story.

    Folded into the existing catch-all rather than added as its own ``except``:
    ``httpx.HTTPStatusError`` is an ``httpx.HTTPError`` and so already inside
    :data:`_HTTP_CALL_FAILED_ERRORS`, and a separate clause only added a branch
    that put the caller over the repo's complexity budget.
    """
    if isinstance(exc, httpx.HTTPStatusError):
        return _status_degrade_reason(exc.response)
    return HandshakeDegradeReason.UNREACHABLE


def _status_degrade_reason(response: httpx.Response) -> HandshakeDegradeReason:
    """Attribute a non-2xx handshake status to AUTH or to the availability story.

    Code first, then status -- the same rule the read and write paths follow,
    and for the same reason. Creek publishes ``privacy_refused`` at 403, which
    is also a credential-rejected status, so deciding on status alone would
    report a refusal as a bad key here exactly as it used to on the write path.
    Only an *uncoded* 401 or 403 is a credential problem: a gateway that rejects
    our bearer never reaches the vault's error vocabulary.
    """
    if (
        _vault_error_code(response) is None
        and response.status_code in _CREDENTIAL_REJECTED_STATUSES
    ):
        return HandshakeDegradeReason.AUTH
    return HandshakeDegradeReason.UNREACHABLE


def _uncoded_write_failure(
    response: httpx.Response,
    *,
    call_failed: str,
    request_rejected: str,
    credential_rejected: str,
) -> CreekVaultError:
    """Classify a write error from its status class, having read no usable code.

    The sibling of :func:`_uncoded_read_failure`, and split out for the same
    reason it was: "which code is this" and "what does this status mean" fail
    for unrelated reasons, and keeping them in one function put it over the
    repo's complexity budget.
    """
    if response.status_code in _CREDENTIAL_REJECTED_STATUSES:
        return CreekVaultAuthError(credential_rejected)
    if _faults_our_request(response):
        return CreekVaultContractError(request_rejected)
    return _availability_failure(response, call_failed)


def _ingest_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed journal ingest, naming the JOURNAL capability."""
    return _write_failure(
        response,
        call_failed=_INGEST_FAILED_MESSAGE,
        request_rejected=_INGEST_REJECTED_MESSAGE,
        credential_rejected=_CREDENTIAL_REJECTED_MESSAGE,
    )


def _upload_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed document upload, naming the UPLOAD capability.

    Shares :func:`_write_failure` with journal ingest rather than reimplementing
    the ordering, because how an answer is classified is a property of the answer
    and not of what was being written. Only the three static messages differ, so
    an operator still learns which capability failed from the message alone.
    """
    return _write_failure(
        response,
        call_failed=_UPLOAD_FAILED_MESSAGE,
        request_rejected=_UPLOAD_REJECTED_MESSAGE,
        credential_rejected=_UPLOAD_CREDENTIAL_MESSAGE,
    )


def _upload_bundle_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed bundle upload as a document upload's, under its own capability."""
    return _write_failure(
        response,
        call_failed=_UPLOAD_BUNDLE_FAILED_MESSAGE,
        request_rejected=_UPLOAD_BUNDLE_REJECTED_MESSAGE,
        credential_rejected=_UPLOAD_BUNDLE_CREDENTIAL_MESSAGE,
    )


def _journal_withdraw_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a journal withdrawal failure under its own capability."""
    return _write_failure(
        response,
        call_failed=_JOURNAL_WITHDRAW_FAILED_MESSAGE,
        request_rejected=_JOURNAL_WITHDRAW_REJECTED_MESSAGE,
        credential_rejected=_JOURNAL_WITHDRAW_CREDENTIAL_MESSAGE,
    )


def _voice_draft_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed Voice Draft PUT or DELETE under its own capability."""
    return _write_failure(
        response,
        call_failed=_VOICE_DRAFT_FAILED_MESSAGE,
        request_rejected=_VOICE_DRAFT_REJECTED_MESSAGE,
        credential_rejected=_VOICE_DRAFT_CREDENTIAL_MESSAGE,
    )


def _letter_failure(response: httpx.Response) -> CreekVaultError:
    """Classify a failed letter under its own capability.

    A write: the vault stores the letter it writes, so the write classifier
    applies -- ``privacy_refused`` at 403 is a refusal, not a rejected key.
    """
    return _write_failure(
        response,
        call_failed=_LETTER_FAILED_MESSAGE,
        request_rejected=_LETTER_REJECTED_MESSAGE,
        credential_rejected=_LETTER_CREDENTIAL_MESSAGE,
    )


def _coded_read_failure(
    capability: CreekCapability, code: VaultErrorCode, response: httpx.Response
) -> CreekVaultError:
    """Classify a read error from the code the vault itself named.

    Total by construction: :data:`_CONTRACT_ERROR_CODES` names the codes that
    fault adepthood's own call, and everything else falls through to the
    availability story -- which today is exactly ``unavailable`` and
    ``temporarily_unavailable``, the two codes with which a vault reports on
    itself. Fall-through rather than a second membership test for the reason
    :func:`_ingest_failure` already gives: a code this module has not classified
    is far more likely a vault naming its own condition than a defect in our
    request, and guessing "contract" sends someone hunting a bug that is not
    there. The code travels on the error either way, since it is one of our own
    members by the time it gets here.

    *response* is carried through only so :func:`_availability_failure` can see
    the status, which is what tells a cap from an absence.
    """
    if code in _CONTRACT_ERROR_CODES:
        return CreekVaultContractError(
            _capability_message(_REQUEST_REJECTED, capability), code=code
        )
    return _availability_failure(response, _capability_message(_CALL_FAILED, capability), code)


def _uncoded_read_failure(capability: CreekCapability, response: httpx.Response) -> CreekVaultError:
    """Classify a read error from its status class, having read no usable code.

    A refused credential is still a credential to rotate; a 4xx that is not one
    of :data:`_RETRYABLE_CLIENT_STATUSES` still faults the request adepthood
    sent; everything else -- a 5xx, a redirect we refuse to follow -- means the
    call did not land.
    """
    if response.status_code in _CREDENTIAL_REJECTED_STATUSES:
        return CreekVaultAuthError(_capability_message(_CREDENTIAL_REJECTED, capability))
    if _faults_our_request(response):
        return CreekVaultContractError(_capability_message(_REQUEST_REJECTED, capability))
    return _availability_failure(response, _capability_message(_CALL_FAILED, capability))


def _read_failure(capability: CreekCapability, response: httpx.Response) -> CreekVaultError:
    """Classify a non-2xx response on any ``/v1`` read into the failure it actually is.

    One classifier parameterized by capability rather than one per read: the rule
    below is a property of Creek's error envelope, which every read answers in,
    so a per-capability copy would only be a second place for it to drift. The
    capability enters solely through the static message each branch names.

    The error **code** is consulted first and the status class only after. Creek
    publishes ``privacy_refused`` at 403, and 403 is in
    :data:`_CREDENTIAL_REJECTED_STATUSES`, so a status-first rule would report a
    privacy refusal as a rejected credential -- sending an operator to rotate a
    key that was never refused, while the actual remedy (ask for less material)
    goes unmentioned. Reading the code first is what makes the two answers
    distinguishable at all.

    Code first, status second is now the rule on **every** ``/v1`` path rather
    than a read-path convention: the reads held that order first, and
    :func:`_write_failure` and :func:`_status_degrade_reason` were aligned to it,
    so the same misreport is no longer reachable from a write or from the
    handshake either. What survives of the status-first rule, on all three paths,
    is its one sound case -- an *uncoded* credential status really is a credential
    to rotate, because a gateway that rejects our bearer never reaches the vault's
    error vocabulary.
    """
    code = _vault_error_code(response)
    if code is not None:
        return _coded_read_failure(capability, code, response)
    return _uncoded_read_failure(capability, response)


def _decoded_object(response: httpx.Response) -> Mapping[str, object] | None:
    """Return a response body decoded as a JSON object, or ``None`` if it is neither.

    Answers ``None`` rather than raising, so the caller's refusal is raised
    *outside* this ``except``. An exception raised inside it would carry the JSON
    decoder's own message -- which quotes the vault's bytes -- as its
    ``__context__`` into every traceback that renders it, which is exactly the
    leak the static messages elsewhere exist to prevent.
    """
    try:
        decoded = response.json()
    except ValueError:
        return None
    return decoded if isinstance(decoded, Mapping) else None


def _pipeline_payload(response: httpx.Response) -> Mapping[str, object]:
    """Return one successful pipeline document or raise the static schema fault."""
    payload = _decoded_object(response)
    if payload is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return payload


def _accepted_pipeline_job(
    payload: Mapping[str, object], stage: VaultPipelineStage
) -> VaultPipelineJob:
    """Read one 202 admission as the stage-correlated opaque handle it is."""
    job = _parse_pipeline_job_accepted(payload, stage)
    if job is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return job


def _classification_pipeline_result(
    payload: Mapping[str, object],
) -> VaultClassificationPass:
    """Read one synchronous semantic classification result."""
    result = _parse_classification_pass(payload, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result


def _link_pipeline_result(payload: Mapping[str, object], stage: VaultLinkStage) -> VaultLinkPass:
    """Read one synchronous linker result correlated to ``stage``."""
    result = _parse_link_pass(payload, stage, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result


def _durable_pipeline_result(
    payload: Mapping[str, object], job: VaultPipelineJob
) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
    """Read one status response correlated to its opaque job and accepted ceiling."""
    result = _parse_pipeline_job_status(payload, job, _PIPELINE_TIER_CEILING)
    if result is None:
        raise CreekVaultPayloadError(_PIPELINE_UNREADABLE_MESSAGE)
    return result


class HttpCreekVaultClient:
    """A :class:`CreekVaultClient` that speaks plain HTTP/JSON to a configured vault.

    Handshakes with a single ``GET /v1/capabilities`` carrying a bearer
    ``Authorization`` header, caches the result so :meth:`is_available` and
    :meth:`supports` stay cheap synchronous reads, and records
    :attr:`last_degrade_reason` when the probe fails. It **degrades, never
    crashes**: :meth:`handshake` collapses every transport, parsing, and version
    failure into :meth:`HandshakeResult.unavailable`.

    Journal ingest is the one capability whose ``/v1`` request/response shape
    Creek ratified first, so :meth:`ingest` is wired up: it gates on the
    handshake, sends a ``PUT`` to the entry's own URL, and splits the answer into
    a durable write, a not-stored write, or one of three failure types (contract,
    auth, unavailable) an operator can act on differently. A failed ingest is
    **dropped, not queued** -- there is no retry and no backlog today, and it
    does not need one, because the local Postgres row is the system of record and
    the user's save already succeeded.

    The wheel read is ratified too, so :meth:`wheel` is wired up: a parameterless
    ``GET`` of the whole-corpus aggregate, gated on the handshake first so an
    unadvertised capability never puts a request on the wire, and split into a
    projected balance or one of four failure types (payload, contract, auth,
    unavailable) an operator can act on differently.

    So is the reflection, so :meth:`reflect` is wired up: a ``POST`` of the
    ratified two-field request to the reflections collection, gated on the
    handshake first for the same reason -- and here that gate matters most, since
    a whole journal entry rides on the request. It answers a structured
    :class:`~domain.creek_vault.VaultReflection`, or raises the same four failure
    types, or -- for Creek's 200 care handoff -- raises
    :class:`~domain.creek_vault.CreekVaultCareEscalationError`, which sits
    outside that hierarchy so no caller can degrade an escalation into cloud
    prose.

    :meth:`classify` alone still refuses with
    :class:`CreekCapabilityUnsupportedError`, *including* when the vault
    advertises it. Its shape has not shipped upstream, and this adapter will not
    guess a wire format: a refusal degrades the caller onto its local pipeline,
    whereas a wrong guess would send real journal content into a surface nobody
    has agreed on. Wiring it up is follow-on work, gated on that document.

    Every public capability is a thin wrapper that hands its real body to
    :class:`_CountingOutcome`, which records whatever the body raised while the
    body records its own return-path outcome. That split is what makes "one
    attempt, one outcome" hold by construction rather than by every branch
    remembering: the wrapper only ever fires on the exception path, and the body
    only ever on the return path, so neither double-counts and neither can be
    forgotten.

    A plain class on purpose -- no dataclass, no custom ``__repr__`` -- so the
    default object repr can never render the bearer credential this instance
    holds.
    """

    def __init__(
        self,
        url: str,
        api_key: str,
        *,
        http_client: httpx.AsyncClient | None = None,
        pin_destination: bool = True,
        managed: bool = False,
    ) -> None:
        """Validate the URL, then bind the credential, the client, and a safe cache.

        :func:`_require_secure_vault_url` runs first, before the key is stored
        anywhere, so a plaintext remote URL fails closed with the credential
        still only a parameter. ``http_client`` is an injection seam for tests;
        production leaves it ``None`` and borrows the shared pool per call. The
        handshake cache is seeded unavailable so a client that never handshook
        supports nothing.

        ``pin_destination`` chooses which pool that is, and defaults to the strict
        one deliberately: a caller nobody thought about gets the guarded pool, and
        the operator path opts out by name. Inert when ``http_client`` is given.
        """
        _require_secure_vault_url(url)
        self._api_key = api_key
        # Trailing slashes and an API-version suffix are stripped so a URL written
        # with or without either yields the same capability URL rather than a
        # double-slashed or ``/v1/v1/`` path.
        self._url = vault_base_url(url)
        self._http_client = http_client
        self._pin_destination = pin_destination
        self._managed = managed
        self._last_handshake = HandshakeResult.unavailable()
        # The newest handshake the vault itself answered (#3865). A degraded
        # probe says the vault could not be reached, not what it can do, so a
        # job this adapter already polls is gated on this one rather than on a
        # timeout's empty capability set.
        self._last_answered = HandshakeResult.unavailable()
        self._degrade_reason: HandshakeDegradeReason | None = None

    @property
    def base_url(self) -> str:
        """The vault this adapter reaches, trailing slash stripped.

        Read-only, and the credential has no counterpart: which vault an adapter
        was built for is answerable -- it is how a caller can tell one user's
        adapter from another's -- while what opens it is not, which is why this
        class still has no ``__repr__`` of its own.
        """
        return self._url

    def adopt_handshake(self, result: HandshakeResult, /) -> None:
        """Answer the cached reads from a probe this run already made (#3770)."""
        self._cache_handshake(result)
        self._degrade_reason = None

    def _cache_handshake(self, result: HandshakeResult) -> None:
        """Cache ``result``, keeping it as the answered one only when the vault answered."""
        self._last_handshake = result
        if result.available:
            self._last_answered = result

    def _active_client(self) -> httpx.AsyncClient:
        """Return the injected client, or borrow the shared pool's (built on demand).

        Which pool, and the client inside it, are resolved per call rather than
        in ``__init__``, so constructing an adapter forces neither pool into
        existence and a pool closed at shutdown and reopened needs no rebuild.

        One narrow window remains, by choice: a request that has already taken
        the pooled client when :func:`close_creek_vault_http_pool` runs at
        shutdown will see httpx's ``RuntimeError("Cannot send a request, as the
        client has been closed.")``. That is deliberately *not* in any degrade
        set -- catching bare ``RuntimeError`` would mask genuine bugs, and this
        one can only surface as a process is already stopping. The pool
        self-heals for every later call, because :meth:`_VaultHttpPool.aclose`
        nulls the slot and the next :meth:`get` builds a fresh client.
        """
        if self._http_client is not None:
            return self._http_client
        if self._pin_destination:
            return _PINNED_VAULT_HTTP_POOL.get()
        return _VAULT_HTTP_POOL.get()

    async def _authorized_request(
        self,
        method: str,
        url: str,
        json_body: Mapping[str, object] | None = None,
        *,
        ceiling: WireTierCeiling,
        departures: _CallDepartures = _STANDING_CALL,
    ) -> httpx.Response:
        """Send one authorized vault request under the whole-request deadline.

        The single place any request leaves this adapter, so the two properties
        that must hold for *every* call hold once. The authorization header is
        built here, per call, so the credential lives only for the duration of
        the request and never on the shared pooled client.

        ``ceiling`` carries :data:`_CEILING_HEADER`, the tier ceiling Creek
        admits the call at. It has **no default**, unlike ``contract_versioned``,
        and the asymmetry is the point: every capability declares a different
        ceiling, derived from the material that call actually touches, so a
        default would be a value somebody forgot to think about rather than one
        that is right for the next capability. Typed :class:`WireTierCeiling`
        rather than :class:`~domain.creek_vault.VaultTierCeiling` so an intimate
        ceiling is not merely refused here but unspellable at this signature.

        ``contract_versioned`` carries :data:`_CONTRACT_VERSION_HEADER`, which
        Creek requires on every ``/v1`` capability call and refuses a missing one
        with ``409 incompatible_version`` before any vault read. It defaults to
        ``True`` so a capability added later carries it without anyone
        remembering; the sole caller that opts out is the capability document
        fetch, which the contract exempts on purpose. No fixture can catch this
        omission -- the vendored bundle publishes schemas and examples, and says
        nothing about request headers -- so the test that guards it drives a fake
        which refuses requests lacking the header.

        The deadline is necessary because httpx's ``read`` budget is per
        socket-read rather than a deadline: a trickling vault would otherwise
        hold this coroutine (and its pooled connection) open indefinitely.
        Expiry raises ``TimeoutError``, an ``OSError`` subclass, so it lands in
        each caller's existing transport branch. The module constant is read at
        call time rather than captured, so a redeployment (or a test) can move
        the deadline without rebuilding the adapter.

        ``deadline`` overrides that ceiling for calls that genuinely cannot fit
        inside it. Creek's cold embedding stages are minutes of local model work.
        An upload is a write the vault runs to completion (:data:`_UPLOAD_CALL`).
        Its own server deadline deliberately sheds neither. ``None`` is not "no
        deadline" but "the standing one", read at call time exactly as before,
        so the wheel read is byte-identical to what it was. A content-lock
        participant (:attr:`_CallDepartures.waits_on_content_lock`, #3860)
        moves its ``read`` phase to that same standing deadline, still read at
        call time, so Creek's lock-wait busy answer is heard.

        **An override must move both clocks or it moves neither.** The pooled
        client carries :data:`_VAULT_HTTP_TIMEOUT`, whose ``read`` phase is ten
        seconds, and a phase budget is checked long before a whole-request
        deadline is reached -- so raising only the ``asyncio.timeout`` would
        produce a call that still dies at ten seconds while every test of the new
        parameter passed. The per-request ``timeout`` below is therefore not
        belt-and-braces; it is the half that does the work. Only the ``read``
        phase moves: connecting, writing and acquiring a pooled connection are no
        slower against a busy vault than against an idle one, and widening them
        would bound nothing.

        **The operator's vault-send suspension is checked first** (#3075): while
        ``PRIVACY_SUSPEND_VAULT_SEND`` is on, a request that
        :func:`carries_content` raises :class:`VaultSendSuspendedError` before
        the credential header is even built, so nothing reaches the wire. It is
        not an ``OSError`` or ``httpx`` error, so no verb's transport ``except``
        rewraps it.
        """
        if vault_send_suspended() and carries_content(method, json_body):
            raise VaultSendSuspendedError
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            _CEILING_HEADER: ceiling.value,
        }
        if departures.contract_versioned:
            headers[_CONTRACT_VERSION_HEADER] = departures.contract_minor
            headers.update(on_behalf_of_headers())
        headers.update(
            relay_headers(
                spends_key=departures.forwards_provider_key, handshake=self._last_handshake
            )
        )
        client = self._active_client()
        # Read at call time, like the standing deadline it may resolve to.
        deadline = call_budget(
            departures.deadline,
            waits_on_content_lock=departures.waits_on_content_lock,
            standing=_VAULT_TOTAL_DEADLINE_SECONDS,
        )
        if deadline is None:
            async with asyncio.timeout(_VAULT_TOTAL_DEADLINE_SECONDS):
                return await client.request(method, url, headers=headers, json=json_body)
        async with asyncio.timeout(deadline):
            return await client.request(
                method,
                url,
                headers=headers,
                json=json_body,
                timeout=_widened_phase_budgets(deadline),
            )

    async def _fetch_capabilities(self) -> Mapping[str, object]:
        """Fetch and minimally narrow the vault's capability document.

        A non-2xx status raises ``httpx.HTTPStatusError`` and a non-JSON body
        raises ``json.JSONDecodeError``; both are degraded by the caller. A body
        that decodes to something other than a JSON object is a malformed
        payload, so it raises ``TypeError`` rather than being cast.
        """
        response = await self._authorized_request(
            "GET",
            f"{self._url}{_CAPABILITIES_PATH}",
            ceiling=_CONTENT_FREE_CEILING,
            departures=_UNVERSIONED_CALL,
        )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, Mapping):
            raise TypeError("creek vault capability payload must be a JSON object")
        return payload

    async def _fetch_handshake(self) -> HandshakeResult | HandshakeDegradeReason:
        """Parse the capability document, or answer with the reason the probe degraded.

        A union of two disjoint types rather than a result-plus-reason pair,
        because a failed probe has no result and a successful one has no reason:
        a pair would have to spell both of those as ``None`` and leave a
        ``(None, None)`` nobody can produce sitting in the type.

        The ``except`` clauses are split purely to attribute the degradation --
        every one of them means the same thing to a caller.
        :data:`_HTTP_CALL_TIMED_OUT_ERRORS` comes **first** and that ordering is
        load-bearing rather than stylistic: ``TimeoutError`` is an ``OSError``
        and ``httpx.TimeoutException`` is an ``httpx.HTTPError``, so the wider
        clause below would otherwise swallow both and report a slow vault as an
        unreachable one. :data:`_HTTP_CALL_FAILED_ERRORS` then covers connection
        failures, every non-2xx status raised by ``raise_for_status``, a
        socket-level failure escaping httpx's hierarchy, and a URL httpx will not
        build a request for.
        """
        try:
            return parse_handshake(await self._fetch_capabilities())
        except IncompatibleContractVersionError:
            return HandshakeDegradeReason.INCOMPATIBLE_VERSION
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            return HandshakeDegradeReason.TIMED_OUT
        except _HTTP_CALL_FAILED_ERRORS as exc:
            return _failure_degrade_reason(exc)
        except _PARSE_ERROR_TYPES:
            return HandshakeDegradeReason.MALFORMED_PAYLOAD

    async def _probe(self) -> tuple[HandshakeResult, HandshakeDegradeReason | None]:
        """Run one capability probe, collapsing every failure to one canonical result.

        Whatever :meth:`_fetch_handshake` attributed the failure to, the caller
        gets the same :meth:`HandshakeResult.unavailable` -- that collapse is the
        whole point of the degraded result, and the reason travels alongside it
        for the operator rather than for the caller. A payload that parsed but
        whose vault reported itself unavailable is not an error at all -- it is
        the vault answering honestly -- and is recorded as its own reason.
        """
        parsed = await self._fetch_handshake()
        if isinstance(parsed, HandshakeDegradeReason):
            return HandshakeResult.unavailable(), parsed
        if not parsed.available:
            return parsed, HandshakeDegradeReason.VAULT_REPORTED_UNAVAILABLE
        return parsed, None

    async def handshake(self) -> HandshakeResult:
        """Probe the vault, cache the result and its degrade reason, and count it.

        The handshake is an attempt like any other, so it records one outcome of
        its own -- and it is the attempt most worth counting, since the write
        path handshakes on every write and a deployment whose vault has drifted
        out of contract shows up here long before any capability call does.

        Guarded by :class:`_CountingOutcome` like every capability call, and for
        the same structural reason rather than for a failure anyone has seen:
        :meth:`_probe` turns every failure it knows about into a degrade reason,
        so nothing vault-shaped should reach the wrapper. "Should" is the word
        that makes the guard worth its line -- with it, "one attempt, one
        outcome" holds because of how the method is built rather than because of
        which exceptions the probe happens to catch today.
        """
        with _CountingOutcome(CreekCapability.HANDSHAKE):
            result, self._degrade_reason = await self._probe()
            self._cache_handshake(result)
            # Looked up with a default rather than subscripted, for the reason
            # :mod:`services.creek_vault_telemetry` gives for its own severity
            # table: the mapping is total today, but a degrade reason added later
            # without updating it in lockstep would raise a ``KeyError`` from a
            # telemetry call and turn an observability gap into a failure on a
            # user's request path. An unclassified degrade reads as unavailable,
            # which is what a degraded handshake means whatever attributed it.
            outcome = _HANDSHAKE_OUTCOME_BY_DEGRADE_REASON.get(
                self._degrade_reason, VaultTelemetryOutcome.UNAVAILABLE
            )
            record_vault_outcome(outcome, CreekCapability.HANDSHAKE)
            return self._last_handshake

    @property
    def last_degrade_reason(self) -> HandshakeDegradeReason | None:
        """Why the last handshake degraded, or ``None`` if it succeeded (or never ran)."""
        return self._degrade_reason

    def is_available(self) -> bool:
        """Return whether the cached handshake found a usable vault."""
        return self._last_handshake.available

    def supports(self, capability: CreekCapability, /) -> bool:
        """Return whether the cached handshake advertised ``capability``."""
        return capability in self._last_handshake.capabilities

    async def _put_journal_entry(
        self, request: VaultIngestRequest, revision: int | None
    ) -> httpx.Response:
        """Upsert one entry at its own URL, normalizing any transport failure.

        The entry id contributes exactly one inert path segment
        (:func:`_entry_path_segment`) -- an id is an integer today, but a URL
        assembled by concatenation is exactly where a future identifier type
        would otherwise smuggle in a path traversal, and the entry body is what
        rides on this request.

        Every transport failure (connection refused, a socket error, a URL httpx
        will not build a request for) becomes
        :class:`CreekVaultUnavailableError` with ``from None``: the original
        exception's text can carry the URL or the entry body, and neither its
        message nor its traceback context may ride along. A call that ran out of
        time raises the :class:`VaultCallTimedOutError` *subclass* of that same
        type, carrying the same static message -- so every caller degrades
        exactly as it always did while telemetry can still tell a slow vault from
        an absent one. Its clause is ordered first because both timeout types are
        already inside :data:`_HTTP_CALL_FAILED_ERRORS`.
        """
        entry_url = f"{self._url}{_JOURNAL_ENTRIES_PATH}{_entry_path_segment(request.entry_id)}"
        # Resolved *before* the try, and before any request exists: an entry
        # whose ceiling has no wire spelling is refused while its body is still
        # only a field on a frozen dataclass, and that refusal is a contract
        # fault rather than one of the transport failures normalized below.
        ceiling = wire_ceiling_for(request.tier_ceiling)
        body = with_revision(_journal_entry_body(request), revision)
        try:
            return await self._authorized_request(
                "PUT", entry_url, body, ceiling=ceiling, departures=_revisioned(revision)
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_INGEST_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_INGEST_FAILED_MESSAGE) from None

    async def ingest(self, request: VaultIngestRequest, /) -> VaultIngestResult:
        """Upsert ``request`` into the vault, requiring the JOURNAL capability.

        A thin wrapper over :meth:`_ingest` so the attempt is counted exactly
        once: :class:`_CountingOutcome` records whatever the body raised, and
        the body records its own return-path outcome, so neither path can produce
        two records or none.
        """
        with _CountingOutcome(CreekCapability.JOURNAL):
            return await self._ingest(request)

    async def _ingest(self, request: VaultIngestRequest) -> VaultIngestResult:
        """Perform the journal upsert and report how it ended.

        Gated on the cached handshake first: a vault that did not advertise
        JOURNAL is refused *locally*, so no entry body is ever put on the wire
        toward a surface that never claimed to accept it.

        The answer splits three ways. A 2xx is projected by
        :func:`_parse_http_ingest_result`, which reports not-stored rather than
        inventing a ref it could not read. A 2xx whose body will not decode at
        all is an unavailable vault, not a failed write -- we cannot tell what
        happened, and a proxy error page served as 200 is the usual cause. A
        non-2xx is classified by :func:`_ingest_failure` into the fault it
        represents. Every raise uses ``from None`` so no vault-supplied text
        reaches a traceback.

        A 2xx the parser could not read as a durable write is counted as a schema
        failure rather than a success, because that is what it is: the vault
        answered 200 and did not say -- in the shape it publishes -- that
        anything was stored. Reporting it as a success would put the one number
        an operator trusts in front of a write that may not exist.
        """
        if not self.supports(CreekCapability.JOURNAL):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.JOURNAL))
        revision = sent_revision(self._last_handshake, request.revision)
        response = await self._put_journal_entry(request, revision)
        if not response.is_success:
            raise ingest_failure_for(response, revision, _ingest_failure) from None
        try:
            payload = response.json()
        except ValueError:
            raise CreekVaultUnavailableError(_INGEST_FAILED_MESSAGE) from None
        result = _parse_http_ingest_result(payload)
        record_vault_outcome(
            VaultTelemetryOutcome.SUCCESS
            if result.stored
            else VaultTelemetryOutcome.SCHEMA_FAILURE,
            CreekCapability.JOURNAL,
        )
        return result

    async def _delete_journal_entry(self, entry_id: int, revision: int | None) -> httpx.Response:
        """Issue one bounded, authorized, content-free DELETE by stable id."""
        entry_url = f"{self._url}{_JOURNAL_ENTRIES_PATH}{_entry_path_segment(entry_id)}"
        try:
            return await self._authorized_request(
                "DELETE",
                withdraw_url(entry_url, revision),
                ceiling=_JOURNAL_WITHDRAW_WIRE_CEILING,
                departures=_revisioned(revision),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_JOURNAL_WITHDRAW_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_JOURNAL_WITHDRAW_FAILED_MESSAGE) from None

    async def withdraw_journal_entry(
        self, entry_id: int, revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Withdraw one consumer-scoped journal identity without sending prose.

        ``revision`` rides as ``?revision=N`` only to a vault that orders
        revisions (contract 0.52, #3917); a ``stale_revision`` answer is a
        contract fault, because a withdrawal always erases.
        """
        with _CountingOutcome(CreekCapability.JOURNAL_WITHDRAW):
            if not self.supports(CreekCapability.JOURNAL_WITHDRAW):
                raise CreekCapabilityUnsupportedError(
                    _unsupported_message(CreekCapability.JOURNAL_WITHDRAW)
                )
            sent = sent_revision(self._last_handshake, revision)
            response = await self._delete_journal_entry(entry_id, sent)
            if not response.is_success:
                raise withdraw_failure_for(
                    response, _JOURNAL_WITHDRAW_REJECTED_MESSAGE, _journal_withdraw_failure
                ) from None
            try:
                payload = response.json()
            except ValueError:
                raise CreekVaultUnavailableError(_JOURNAL_WITHDRAW_FAILED_MESSAGE) from None
            result = _parse_http_journal_withdraw_result(
                payload,
                tier_ceiling=_JOURNAL_WITHDRAW_WIRE_CEILING,
            )
            record_vault_outcome(
                VaultTelemetryOutcome.SUCCESS
                if result.withdrawn
                else VaultTelemetryOutcome.SCHEMA_FAILURE,
                CreekCapability.JOURNAL_WITHDRAW,
            )
            return result

    async def _post_document(self, request: VaultUploadRequest) -> httpx.Response:
        """Hand one document to the uploads collection, normalizing any transport failure.

        The ceiling and the body's ``tier`` are both resolved *before* the try,
        and before any request object exists. Both go through
        :func:`~domain.creek_vault.wire_ceiling_for`, which raises rather than
        narrowing, so a document whose tier has no wire spelling is refused while
        its bytes are still a field on a frozen dataclass -- and that refusal is a
        contract fault of adepthood's own rather than one of the transport
        failures normalized below. Two calls rather than one because the two
        values answer different questions (what this caller is admitted at, and
        what depth to file the document at); they carry the same value on this
        path, and a single call would quietly make that an assumption.

        Every transport failure (connection refused, a socket error, a URL httpx
        will not build a request for) becomes the :class:`VaultCallDroppedError`
        subclass of :class:`CreekVaultUnavailableError`, with ``from None``: the
        original exception's text can carry the URL or the document itself, and
        neither its message nor its traceback context may ride along. A call that
        ran out of time raises the :class:`VaultCallTimedOutError` subclass,
        carrying the same static message. Every caller still catches both as the
        wide type, and telemetry can still tell a slow vault from an absent one.
        The upload service reads the two subclasses as silence rather than an
        answer, so it answers a wait instead of a degrade (#3852). The timeout
        clause is ordered first for the reason :meth:`_put_journal_entry` gives.

        It departs on its own budget (:data:`_UPLOAD_CALL`, #3858). Without
        it, the pooled client's ten-second ``read`` phase cut the call before a
        throttled vault finished ingesting the part. It also cut the call
        before the vault's late ``503`` busy answer arrived, so both read as
        silence.
        """
        ceiling = wire_ceiling_for(request.tier_ceiling)
        body = with_if_exists(
            _upload_document_body(request, wire_ceiling_for(request.tier)), request.if_exists
        )
        guard_managed_upload_body(body, managed=self._managed)
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{_UPLOADS_PATH}",
                body,
                ceiling=ceiling,
                departures=_upload_departures(self._last_handshake, request),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_UPLOAD_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise VaultCallDroppedError(_UPLOAD_FAILED_MESSAGE) from None

    async def upload(self, request: VaultUploadRequest, /) -> VaultUploadResult | VaultStagedUpload:
        """Hand ``request`` to the vault, requiring the UPLOAD capability.

        A thin wrapper over :meth:`_upload` so the attempt is counted exactly
        once, exactly as :meth:`ingest` is.

        This method refused unconditionally until contract 0.8.0, and the refusal
        was right for as long as it stood: through 0.7 the ratified ``/v1``
        vocabulary was a closed set of four capability names answered identically
        to every caller, so no conformant vault could advertise or serve an upload
        and any request built here would have been an improvised wire format.
        0.8.0 publishes ``upload`` as a fifth name, ``POST /v1/uploads`` as its
        route, and ``UploadRequest`` / ``UploadResponse`` as its shapes -- so the
        premise changed, not the discipline.
        """
        with _CountingOutcome(CreekCapability.UPLOAD):
            return await self._upload(request)

    async def _upload(self, request: VaultUploadRequest) -> VaultUploadResult | VaultStagedUpload:
        """Perform the document upload and report how it ended.

        The same four-way shape :meth:`_ingest` has, for the same reasons. Gated
        on the cached handshake first, so a vault that did not advertise UPLOAD
        never sees a document. A 2xx is projected by
        :func:`_parse_http_upload_result`, which reports not-stored rather than
        inventing a ref. A 2xx whose body will not decode at all is an unavailable
        vault rather than a failed write -- we cannot tell what happened, and a
        proxy error page served as 200 is the usual cause. A non-2xx is classified
        by :func:`_upload_failure`. Every raise uses ``from None`` so no
        vault-supplied text reaches a traceback.

        The advertisement is now keyed on the caller's own declared minor, which
        makes the gate below a statement about *this* negotiation rather than
        about the vault in general: a 0.8 vault answering a pre-0.8 caller does
        not list ``upload``, and refuses ``POST /v1/uploads`` with
        ``incompatible_version`` if one is attempted anyway. Both ends of that are
        honoured -- the gate here, and the code carried out of
        :func:`_upload_failure` for the vault that refuses at the route.
        """
        if not self.supports(CreekCapability.UPLOAD):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.UPLOAD))
        require_if_exists_served(self._last_handshake, request.if_exists)
        response = await self._post_document(request)
        if not response.is_success:
            raise upload_failure_for(response, request.if_exists, _upload_failure) from None
        try:
            payload = response.json()
        except ValueError:
            raise CreekVaultUnavailableError(_UPLOAD_FAILED_MESSAGE) from None
        return upload_answer_from(payload, request)

    async def upload_job(self, job_id: UUID, /) -> VaultUploadJob:
        """Read a staged upload's job (0.59, #4006); see the staged wire module.

        Gated on the last answered handshake, so a vault that does not stage is
        never polled.
        """
        send = partial(self._authorized_request, departures=_UPLOAD_JOB_POLL)
        served = serves_staged_uploads(self._last_answered)
        with _CountingOutcome(CreekCapability.UPLOAD):
            return await read_upload_job(
                send, self._url, job_id, served=served, read_failure=_read_failure
            )

    async def upload_bundle(self, request: VaultUploadBundleRequest, /) -> VaultUploadBundleResult:
        """File one bundle member by member (0.58, #3884); see the bundle wire module.

        Gated on the cached handshake, so a vault that did not offer
        ``upload-bundle`` at 0.58 never sees a byte of the bundle.
        """
        send = partial(self._authorized_request, departures=_UPLOAD_BUNDLE_CALL)
        route = UploadBundleRoute(
            base_url=self._url,
            supported=upload_bundle_offered(self._last_handshake),
            managed=self._managed,
        )
        with _CountingOutcome(CreekCapability.UPLOAD_BUNDLE):
            return await send_upload_bundle(
                send, route, request, write_failure=_upload_bundle_failure
            )

    def _voice_draft_url(self, external_id: str) -> str:
        """Return the published resource URL for one inert external id."""
        segment = _voice_draft_path_segment(external_id)
        return f"{self._url}{_VOICE_DRAFTS_PATH}{segment}"

    async def _request_voice_draft(
        self,
        method: str,
        external_id: str,
        tier_ceiling: VaultTierCeiling,
        body: Mapping[str, object] | None = None,
    ) -> httpx.Response:
        """Send one Voice Draft request, normalizing transport failures.

        The ceiling is resolved before the request exists, so an intimate value
        is refused while generated prose remains only inside its frozen domain
        request. PUT and DELETE share this transport boundary because they share
        the route, headers, timeout, and failure vocabulary; DELETE passes no
        body and therefore cannot resend the prose it retracts.
        """
        ceiling = wire_ceiling_for(tier_ceiling)
        try:
            return await self._authorized_request(
                method,
                self._voice_draft_url(external_id),
                body,
                ceiling=ceiling,
                departures=_LOCK_PARTICIPANT_CALL,
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_VOICE_DRAFT_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_VOICE_DRAFT_FAILED_MESSAGE) from None

    async def upsert_voice_draft(self, request: VaultVoiceDraftRequest, /) -> VaultVoiceDraftResult:
        """Create or update one AI-attributed Voice Draft.

        The capability gate precedes request construction, and the request body
        is the dedicated two-field Voice Draft shape -- never an upload. A 2xx
        is trusted only when its identity, tiers, fragment, action, and fixed
        zero-weight AI attribution all verify.
        """
        with _CountingOutcome(CreekCapability.VOICE_DRAFTS):
            if not self.supports(CreekCapability.VOICE_DRAFTS):
                raise CreekCapabilityUnsupportedError(
                    _unsupported_message(CreekCapability.VOICE_DRAFTS)
                )
            tier = wire_ceiling_for(request.tier)
            response = await self._request_voice_draft(
                "PUT",
                request.external_id,
                request.tier_ceiling,
                _voice_draft_body(request, tier),
            )
            if not response.is_success:
                raise _voice_draft_failure(response) from None
            try:
                payload = response.json()
            except ValueError:
                raise CreekVaultUnavailableError(_VOICE_DRAFT_FAILED_MESSAGE) from None
            result = _parse_http_voice_draft_result(payload, request)
            record_vault_outcome(
                VaultTelemetryOutcome.SUCCESS
                if result.stored
                else VaultTelemetryOutcome.SCHEMA_FAILURE,
                CreekCapability.VOICE_DRAFTS,
            )
            return result

    async def delete_voice_draft(
        self, external_id: str, tier_ceiling: VaultTierCeiling, /
    ) -> VaultVoiceDraftDeleteResult:
        """Delete one Voice Draft by id without putting prose on the request."""
        with _CountingOutcome(CreekCapability.VOICE_DRAFTS):
            if not self.supports(CreekCapability.VOICE_DRAFTS):
                raise CreekCapabilityUnsupportedError(
                    _unsupported_message(CreekCapability.VOICE_DRAFTS)
                )
            response = await self._request_voice_draft(
                "DELETE",
                external_id,
                tier_ceiling,
            )
            if not response.is_success:
                raise _voice_draft_failure(response) from None
            try:
                payload = response.json()
            except ValueError:
                raise CreekVaultUnavailableError(_VOICE_DRAFT_FAILED_MESSAGE) from None
            result = _parse_http_voice_draft_delete_result(
                payload,
                external_id=external_id,
                tier_ceiling=tier_ceiling,
            )
            record_vault_outcome(
                VaultTelemetryOutcome.SUCCESS
                if result.deleted
                else VaultTelemetryOutcome.SCHEMA_FAILURE,
                CreekCapability.VOICE_DRAFTS,
            )
            return result

    async def _post_letter(self, request: VaultLetterRequest) -> httpx.Response:
        """Ask the vault for one letter, normalizing any transport failure.

        The tier is resolved before the body is built, so an intimate entry is
        refused while its text is still a field on a frozen request. It is both
        the stored draft's tier and the admission ceiling, as on the Voice
        Draft PUT.

        It departs on its budget as well as its key (:data:`_LETTER_CALL`), for
        the reason :meth:`_post_reflection` does and with the same values: a
        letter waits on a model rather than on a lookup, so the ``read`` phase
        has to reach the deadline instead of capping the call ten seconds in.
        """
        tier = wire_ceiling_for(request.tier)
        segment = _voice_draft_path_segment(request.external_id)
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{_LETTERS_PATH}{segment}",
                _letter_body(request, tier),
                ceiling=tier,
                departures=replace(
                    _LETTER_CALL,
                    contract_minor=keyed_generation_minor(self._last_handshake, CONTRACT_MINOR),
                ),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_LETTER_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_LETTER_FAILED_MESSAGE) from None

    async def write_letter(self, request: VaultLetterRequest, /) -> VaultLetter:
        """Have the vault write and store one margin note's letter (contract 0.17).

        Gated on the cached handshake first, so a vault that did not advertise
        ``letters`` never sees the entry. A non-2xx is classified by
        :func:`_letter_failure`; a 2xx that will not decode, or whose identity,
        tier or attribution does not verify, is a
        :class:`CreekVaultPayloadError`; Creek's 200 care handoff leaves as
        :class:`~domain.creek_vault.CreekVaultCareEscalationError`. Counted
        once through :class:`_CountingOutcome`, escalation included.
        """
        with _CountingOutcome(CreekCapability.LETTERS):
            if not self.supports(CreekCapability.LETTERS):
                raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.LETTERS))
            response = await self._post_letter(request)
            if not response.is_success:
                raise key_rejected_or(CreekCapability.LETTERS, response, _letter_failure) from None
            payload = _decoded_object(response)
            if payload is None:
                raise CreekVaultPayloadError(_LETTER_UNREADABLE_MESSAGE)
            letter = _parse_http_letter_result(payload, request)
            record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.LETTERS)
            return letter

    async def classify(self, _body: str, _tier_ceiling: VaultTierCeiling, /) -> VaultClassification:
        """Refuse classification: no *per-entry* ``/v1`` request shape is ratified.

        Creek does publish classification at the pinned contract 0.16.0, as
        ``pipeline``: a whole-vault pass whose schema says it carries no
        fragment selector and never will, so it cannot answer one entry's
        question. What is absent is a shape, not a capability. Counted through
        :class:`_CountingOutcome` because a refusal is otherwise invisible --
        the caller degrades onto its local classifier and nothing surfaces.
        """
        with _CountingOutcome(CreekCapability.CLASSIFY):
            return await self._classify()

    async def _classify(self) -> VaultClassification:
        """Refuse classification, naming the capability and nothing else."""
        _refuse_unratified(CreekCapability.CLASSIFY)

    async def _post_reflection(self, body: str, ceiling: WireTierCeiling) -> httpx.Response:
        """Ask the collection for a reflection, normalizing any transport failure.

        One ``POST`` of the ratified two-field request and nothing else: no
        ``entry_ref``, since adepthood reflects on an ad-hoc body rather than on a
        fragment the vault already stores, and no tier-ceiling *field* under any
        spelling, since the published request is ``additionalProperties: false``
        and names none -- inventing one would be guessing at a contract. The
        ceiling is declared in :data:`_CEILING_HEADER` instead, which is where
        Creek reads it, and the echo is still verified on the way back
        (:func:`_admissible_ceiling`): a ceiling declared and a ceiling honoured
        are two different claims.

        It departs on its budget as well as its key (:data:`_REFLECTION_CALL`):
        the deadline is the standing one, but declaring it carries it into
        :func:`_widened_phase_budgets` so the transport's ``read`` phase reaches
        it instead of capping the call at :data:`_VAULT_TIMEOUT_SECONDS`. A
        reflection is the one read-shaped call that waits on a model rather than
        on a lookup, which is why it needs what the cold embedding write already
        has; a reflection cut off before the deadline it is measured against is a
        timeout degrade the vault did nothing to earn.

        Every transport failure (connection refused, a socket error, a URL httpx
        will not build a request for) becomes
        :class:`CreekVaultUnavailableError` with ``from None``, and a call that
        ran out of time becomes the :class:`VaultCallTimedOutError` subclass of
        it -- same static message, same degrade for every caller, one more thing
        telemetry can tell apart. Its clause is ordered first for the reason
        :meth:`_put_journal_entry` gives.
        """
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{_REFLECTIONS_PATH}",
                _reflection_request_body(body),
                ceiling=ceiling,
                departures=replace(
                    _REFLECTION_CALL,
                    contract_minor=keyed_generation_minor(self._last_handshake, CONTRACT_MINOR),
                ),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_REFLECT_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_REFLECT_FAILED_MESSAGE) from None

    async def reflect(self, body: str, tier_ceiling: VaultTierCeiling, /) -> VaultReflection:
        """Ask the vault to reflect on ``body``, requiring the REFLECT capability.

        A thin wrapper over :meth:`_reflect`, counted exactly once the way
        :meth:`ingest` is -- and the escalation path is why that matters here:
        Creek's care handoff leaves this method as an exception, so without the
        wrapper the one outcome nobody may miss would be the one outcome nobody
        counted.
        """
        with _CountingOutcome(CreekCapability.REFLECT):
            return await self._reflect(body, tier_ceiling)

    async def _reflect(self, body: str, tier_ceiling: VaultTierCeiling) -> VaultReflection:
        """Ask the vault for a reflection and report how the exchange ended.

        Gated on the cached handshake first, exactly as :meth:`_ingest` and
        :meth:`_wheel` are, and here that gate carries the most: a vault that did
        not advertise REFLECT is refused *locally*, so a whole journal entry is
        never put on a wire toward a capability nobody claimed to serve.

        The answer splits four ways. A transport failure is an absent vault. A
        non-2xx is a refused writer key (contract 0.28,
        :func:`~services.creek_vault_key_rejected.key_rejected_or`), else
        classified by :func:`_read_failure`, which reads the vault's
        own code before the status class. A 2xx that will not decode as a JSON
        object, or that :func:`_parse_reflection_result` cannot read as the
        published shape, is a :class:`CreekVaultPayloadError` -- a vault that
        answered, unreadably, which is a different fault from a vault that was
        not there. Only the remainder is a reflection, and that same parse turns
        Creek's 200 care handoff into
        :class:`~domain.creek_vault.CreekVaultCareEscalationError`, which is
        outside the degrade hierarchy on purpose.

        The ceiling is resolved before the body is handed anywhere, so a tier
        Creek's wire cannot express refuses here rather than travelling.
        """
        if not self.supports(CreekCapability.REFLECT):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.REFLECT))
        response = await self._post_reflection(body, wire_ceiling_for(tier_ceiling))
        if not response.is_success:
            raise key_rejected_or(
                CreekCapability.REFLECT, response, partial(_read_failure, CreekCapability.REFLECT)
            ) from None
        payload = _decoded_object(response)
        if payload is None:
            raise CreekVaultPayloadError(_REFLECT_UNREADABLE_MESSAGE)
        reflection = _parse_reflection_result(payload, tier_ceiling)
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.REFLECT)
        return reflection

    async def recommend_reading(self, request: ReadingRequest) -> ReadingRecommendation | None:
        """Use the advertised keyless model for a bounded grounded offer."""
        send = partial(
            self._authorized_request,
            "POST",
            f"{self._url}/v1/reading-recommendations",
            departures=_READING_CALL,
        )
        with _CountingOutcome(CreekCapability.READING_RECOMMENDATIONS):
            return await recommend_from_vault(request, self._last_handshake, send, _read_failure)

    async def _post_pipeline(
        self,
        path: str,
        body: Mapping[str, object],
        deadline: float | None,
        *,
        forwards_provider_key: bool = False,
        contract_minor: str = CONTRACT_MINOR,
    ) -> httpx.Response:
        """Ask for one pipeline pass, normalizing any transport failure.

        One sender for both routes rather than one each: the two differ only in
        their URL and their body, and the failure normalization below is a
        property of the seam rather than of either capability, so a second copy
        would only be a second place for it to drift.

        Every transport failure becomes :class:`CreekVaultUnavailableError` with
        ``from None``, and a call that ran out of time the
        :class:`VaultCallTimedOutError` subclass carrying the same static
        message, for the reasons :meth:`_put_journal_entry` gives. A timed-out
        embedding stage is the expected shape of a first pass over a cold vault
        rather than a fault: the work it performed lands in Creek's cache
        regardless, so the next pass resumes from it.

        Every pipeline route waits on the vault's content lock, so every pass
        departs as a lock participant (#3860): a ``None`` deadline widens the
        ``read`` phase to the standing whole-request one rather than racing
        Creek's lock wait, and a stage's longer budget is kept.

        ``forwards_provider_key`` is the classification pass's alone: it is the
        one pipeline route that calls a model, so the only one that may carry a
        writer's key (#3437). ``contract_minor`` departs from the pin only for
        the scoped classification (#3859), whose body field 0.40 published.
        """
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{path}",
                body,
                ceiling=_PIPELINE_WIRE_CEILING,
                departures=_CallDepartures(
                    contract_minor=contract_minor,
                    deadline=deadline,
                    forwards_provider_key=forwards_provider_key,
                    waits_on_content_lock=True,
                ),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_PIPELINE_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_PIPELINE_FAILED_MESSAGE) from None

    def _job_poll_gate(self) -> HandshakeResult:
        """The answered handshake a job poll reads from, refusing locally without the pipeline."""
        if CreekCapability.PIPELINE not in self._last_answered.capabilities:
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))
        return self._last_answered

    def _pipeline_gate(self) -> None:
        """Refuse locally unless the cached handshake advertised the pipeline."""
        if not self.supports(CreekCapability.PIPELINE):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))

    async def classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Run one whole-vault classification pass, requiring the PIPELINE capability.

        A thin wrapper over :meth:`_classify_corpus` so the attempt is counted
        exactly once, exactly as :meth:`ingest` is.

        This is not a batched :meth:`classify`, and the two stay apart on
        purpose. :meth:`classify` is adepthood's own per-entry concept whose
        request shape Creek never ratified, and it still refuses; nothing here
        reopens it. What changed is that Creek published a *different* thing --
        a whole-vault pass that names no fragment -- under its own capability
        name, so this is a new seam rather than a relaxation of an old refusal.
        """
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await self._classify_corpus()

    async def _classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Run the classification pass and report how the exchange ended.

        The same four-way shape :meth:`_wheel` has, for the same reasons, and
        gated on the cached handshake first so no request leaves this process
        toward a capability nobody claimed to serve.

        ``privacy_tiers_assigned`` of zero is nowhere branched on, and its
        absence is deliberate: it is the *expected* answer for a corpus seeded
        over the network, because every fragment adepthood uploads already
        carries the tier adepthood declared, so a pass that derived none derived
        none correctly. Reading it as a degrade would report healthy work as a
        failure on every vault this app fills.

        A semantic pass is always requested. Creek therefore answers ``202``
        with a durable handle under contract 0.14; the synchronous result branch
        stays parser-safe for a compatible server that already has the counts.
        """
        self._pipeline_gate()
        response = await self._post_pipeline(
            _CLASSIFICATIONS_PATH,
            _classification_request_body(),
            None,
            forwards_provider_key=True,
        )
        answer = _classification_answer(response)
        if isinstance(answer, VaultClassificationPass):
            return vouch_praxis_count(answer, self._last_handshake)
        return answer

    async def classify_journal_entries(
        self, entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Classify only these journal entries, requiring the 0.40 scope (#3859).

        Creek 0.40 published ``journal_external_ids`` on the same route
        :meth:`classify_corpus` calls: the pass visits only the fragments those
        entries became and never walks the corpus. Each id is the entry id the
        journal write used as its ``external_id``, so it names this writer's own
        entries and nothing else. Counted exactly once, as every capability is.

        A vault whose handshake did not list 0.40 raises
        :class:`CreekCapabilityUnsupportedError` before any request is built,
        exactly as the pipeline gate does, so the caller can tell "this vault
        cannot scope" from a pass that failed -- and never falls back to a
        whole-corpus pass on its own.
        """
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await self._classify_journal_entries(entry_ids)

    async def _classify_journal_entries(
        self, entry_ids: Sequence[int]
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Ask for the scoped pass and read it as :meth:`_classify_corpus` does.

        A status-only Finish reaches here on a request that never wrote to the
        vault, so this client may not have handshaken yet; it probes first in
        that case rather than refusing a vault it has not asked.
        """
        if not self._last_handshake.available:
            await self.handshake()
        self._pipeline_gate()
        if not self._last_handshake.serves_minor(CLASSIFICATION_SCOPE_SINCE_MINOR):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))
        response = await self._post_pipeline(
            _CLASSIFICATIONS_PATH,
            {
                **_classification_request_body(),
                "journal_external_ids": [_journal_external_id(entry_id) for entry_id in entry_ids],
            },
            None,
            forwards_provider_key=True,
            contract_minor=CLASSIFICATION_SCOPE_SINCE_MINOR,
        )
        return _classification_answer(response)

    async def link_corpus(self, stage: VaultLinkStage, /) -> VaultLinkPass | VaultPipelineJob:
        """Run one linker stage over the whole vault, requiring the PIPELINE capability.

        A thin wrapper over :meth:`_link_corpus`, counted exactly once the way
        :meth:`ingest` is. Counted under the same capability name as the
        classification pass because it is the same advertised capability: Creek
        publishes one ``pipeline`` name over both routes, and splitting the
        telemetry would report two capabilities a vault never separately offered.
        """
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await self._link_corpus(stage)

    async def _link_corpus(self, stage: VaultLinkStage) -> VaultLinkPass | VaultPipelineJob:
        """Run one linker stage and report how the exchange ended.

        The deadline is chosen from the stage rather than passed in, because how
        long a stage needs is a fact about Creek's implementation of it and not
        about why a caller wants it: the two clustering stages fill a local
        vector cache on their first pass and are given
        :data:`_COLD_EMBEDDING_DEADLINE_SECONDS` for it, while the explicit
        ``embeddings`` member answers with a durable job handle -- as the
        clustering stages do too, under the standing deadline, to a vault
        listing 0.55 (#3995).
        """
        self._pipeline_gate()
        inline = (_LINK_STAGE_DEADLINE_SECONDS.get(stage), CONTRACT_MINOR)
        deadline, minor = link_departures(self._last_handshake, stage, inline)
        response = await self._post_pipeline(
            _LINKS_PATH, _link_request_body(stage), deadline, contract_minor=minor
        )
        if not response.is_success:
            raise _read_failure(CreekCapability.PIPELINE, response) from None
        payload = _pipeline_payload(response)
        if response.status_code == HTTPStatus.ACCEPTED:
            record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
            return _accepted_pipeline_job(payload, VaultPipelineStage(stage.value))
        result = _link_pipeline_result(payload, stage)
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
        return result

    def admits_link_jobs(self) -> bool:
        """Whether the handshake :meth:`_link_corpus` declares against admits link jobs (#3995)."""
        return self._last_handshake.serves_minor(LINK_JOBS_SINCE_MINOR)

    async def pipeline_job(
        self, job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
        """Poll one durable job, counting this status request exactly once."""
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await self._pipeline_job(job)

    async def _pipeline_job(
        self, job: VaultPipelineJob
    ) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
        """Return one correlated status or counts-only result from the wire.

        Gated on the last handshake the vault answered, not the last one tried
        (#3865): after a timed-out probe the job is still the vault's to report
        on, and reading the empty degraded set as "no pipeline" turned a slow
        vault into a lost job and a second whole-corpus pass.
        """
        answered = self._job_poll_gate()
        try:
            response = await self._authorized_request(
                "GET",
                f"{self._url}{_JOBS_PATH}/{job.job_id}",
                ceiling=_PIPELINE_WIRE_CEILING,
                departures=_job_status_departures(answered),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_PIPELINE_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_PIPELINE_FAILED_MESSAGE) from None
        if not response.is_success:
            raise _read_failure(CreekCapability.PIPELINE, response) from None
        result = _durable_pipeline_result(_pipeline_payload(response), job)
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.PIPELINE)
        if isinstance(result, VaultClassificationPass):
            return vouch_praxis_count(result, answered)
        return result

    async def _get_wheel(self) -> httpx.Response:
        """Read the whole-corpus wheel, normalizing any transport failure.

        A bare ``GET`` of one collection URL: no query parameters and no body,
        because the ratified surface publishes neither for this capability, and
        sending an undocumented one would be guessing at a contract. The ceiling
        it counts over is declared in :data:`_CEILING_HEADER`, which is the
        surface that *is* published for one -- without it Creek would default to
        ``open`` and answer a wheel over open-tier material alone.

        Every transport failure (connection refused, a socket error, a URL httpx
        will not build a request for) becomes
        :class:`CreekVaultUnavailableError` with ``from None``, so the original
        exception's text neither rides along nor is chained; a call that ran out
        of time becomes the :class:`VaultCallTimedOutError` subclass of it, whose
        clause is ordered first for the reason :meth:`_put_journal_entry` gives.
        """
        try:
            return await self._authorized_request(
                "GET", f"{self._url}{_WHEEL_PATH}", ceiling=_WHEEL_WIRE_CEILING
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_WHEEL_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_WHEEL_FAILED_MESSAGE) from None

    async def wheel(self) -> VaultWheelBalance:
        """Read a Wheel-of-Wholeness balance from the vault, requiring the WHEEL capability.

        A thin wrapper over :meth:`_wheel`, counted exactly once the way
        :meth:`ingest` is.
        """
        with _CountingOutcome(CreekCapability.WHEEL):
            return await self._wheel()

    async def _wheel(self) -> VaultWheelBalance:
        """Read the whole-corpus wheel and report how the exchange ended.

        Gated on the cached handshake first, exactly as :meth:`_ingest` is: a
        vault that did not advertise WHEEL is refused *locally*, so no request
        leaves this process toward a capability nobody claimed to serve.

        The answer splits four ways. A transport failure is an absent vault. A
        non-2xx is classified by :func:`_read_failure`, which reads the vault's
        own code before the status class. A 2xx that will not decode, is missing
        a published required field, echoes a tier ceiling wider than the one
        adepthood was willing to accept, or carries a Frequency
        :func:`_parse_wheel` cannot read is a :class:`CreekVaultPayloadError` --
        a vault that answered, unreadably, which is a different fault from a
        vault that was not there. Only the remainder is a balance.

        **An all-zero wheel is a legitimate answer, not a malformed one.**
        ``/v1`` accepts no declared ceiling, so the server applies its published
        ``open`` default, and ``open`` excludes every not-yet-classified
        fragment -- which means a young corpus reads back as ten zeros while
        being perfectly healthy. That case is decided in exactly one place,
        ``_carries_signal`` in :mod:`services.creek_vault_wheel`, which falls
        back to the locally-computed balance without recording a failure.
        Nothing here branches on ``total_classified``: it is validated as a
        published required field and then left alone, because two
        implementations of one rule is how they come to disagree.
        """
        if not self.supports(CreekCapability.WHEEL):
            raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.WHEEL))
        response = await self._get_wheel()
        if not response.is_success:
            raise _read_failure(CreekCapability.WHEEL, response) from None
        balance = _wheel_balance_from(_decoded_object(response))
        if balance is None:
            raise CreekVaultPayloadError(_WHEEL_UNREADABLE_MESSAGE)
        record_vault_outcome(VaultTelemetryOutcome.SUCCESS, CreekCapability.WHEEL)
        return balance

    async def agent_activity(self, limit: int, /) -> VaultAgentActivity:
        """Read the vault's most recent calls, requiring the AGENT_ACTIVITY capability.

        Counted exactly once, as :meth:`wheel` is. Everything particular to the
        read -- the bounds on ``limit``, the gate on the cached handshake, the
        one ``GET`` with ``limit`` its sole parameter at the content-free
        ceiling, and the strict parse of the answer -- is
        :func:`~services.creek_vault_activity_wire.read_agent_activity`. This
        adapter lends it the two things only it has: the authorized, deadlined
        transport (:meth:`_authorized_request`) and the one read classifier,
        code first and status second (:func:`_read_failure`).
        """
        with _CountingOutcome(CreekCapability.AGENT_ACTIVITY):
            return await read_agent_activity(
                self._authorized_request,
                self._url,
                limit,
                supported=self.supports(CreekCapability.AGENT_ACTIVITY),
                read_failure=_read_failure,
            )

    async def export_page(self, cursor: str | None, /) -> VaultExportPage:
        """Read one owner-export page (0.27, #3579); see :mod:`services.creek_vault_export_wire`."""
        send = partial(self._authorized_request, departures=_EXPORT_CALL)
        supported = export_offered(self._last_handshake)
        with _CountingOutcome(CreekCapability.EXPORT):
            return await read_export_page(
                send, self._url, cursor, supported=supported, read_failure=_read_failure
            )

    async def pipeline_status(self, limit: int, /) -> VaultPipelineStatus:
        """Read the vault's folders, uploads, jobs and (0.37) totals; see the status wire module.

        Declares the newest minor of the read the handshake listed. A vault that
        listed none is refused inside the read before ``send`` is ever used, so
        the standing departures stand in for a call that is never made.
        """
        minor = pipeline_status_minor(self._last_handshake)
        departures = _STANDING_CALL if minor is None else _PIPELINE_STATUS_CALLS[minor]
        send = partial(self._authorized_request, departures=departures)
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await read_pipeline_status(
                send, self._url, limit, minor=minor, read_failure=_read_failure
            )

    async def list_praxis(self) -> VaultPraxisList:
        """List the admitted Praxis pages (0.49, #3908); see the praxis wire module."""
        send = partial(self._authorized_request, departures=_PRAXIS_CALL)
        supported = praxis_offered(self._last_handshake)
        with _CountingOutcome(CreekCapability.PRAXIS):
            return await read_praxis_list(
                send, self._url, supported=supported, read_failure=_read_failure
            )

    async def get_praxis(self, praxis_id: str, /) -> VaultPraxisRead:
        """Open one admitted Praxis page by its id (0.49, #3908); see the praxis wire module."""
        send = partial(self._authorized_request, departures=_PRAXIS_CALL)
        supported = praxis_offered(self._last_handshake)
        with _CountingOutcome(CreekCapability.PRAXIS):
            return await read_praxis_page(
                send, self._url, praxis_id, supported=supported, read_failure=_read_failure
            )

    async def access_log(self, after: int, limit: int, /) -> VaultAccessPage:
        """Read one page of the vault's access log (0.53/0.54, #3886); see its wire module."""
        minor = access_log_minor(self._last_handshake)

        async def send(
            method: str, url: str, /, *, ceiling: WireTierCeiling, minor: str
        ) -> httpx.Response:
            return await self._authorized_request(
                method, url, ceiling=ceiling, departures=_ACCESS_LOG_CALLS[minor]
            )

        with _CountingOutcome(CreekCapability.ACCESS_LOG):
            return await read_access_log(
                send, self._url, (after, limit), minor=minor, read_failure=_read_failure
            )


class LocalFallbackCreekVaultClient:
    """The no-vault :class:`CreekVaultClient`: local pipeline stays authoritative.

    Used whenever no vault is configured. It reports unavailable and supports
    nothing, so callers uniformly fall back to local behavior. Ingest is a
    silent no-op (``stored=False``) because the operator's Postgres remains the
    sole system of record; the read/compute capabilities raise
    :class:`CreekCapabilityUnsupportedError` since there is nothing to serve
    them. Unused parameters are underscore-prefixed to match the protocol
    positionally without pretending to consume them.

    Every capability records an outcome under its own name before answering,
    defaulting to :attr:`~VaultTelemetryOutcome.FALLBACK_UNCONFIGURED`. That is
    not a fault -- it is a deployment exercising its choice not to have a vault,
    which is why it is one of the outcomes logged at DEBUG -- but it is still
    worth counting per capability, because a single unlabelled tally would say a
    deployment has no vault without saying what it kept asking one for.
    :meth:`is_available` and :meth:`supports` record nothing: they are cache
    reads rather than attempts, and counting them would inflate the tallies with
    questions no vault was ever asked.

    The outcome is a constructor argument because "no vault here" is true of more
    than one situation, and they are not the same news. A deployment with a vault
    bound to one user serves this same client to everybody else
    (:mod:`dependencies.creek_vault` passes
    :attr:`~VaultTelemetryOutcome.FALLBACK_NOT_OWNER` for them), and counting
    those under the unconfigured name would report a choice nobody made. The
    behaviour is identical either way -- there is nothing behind this client in
    any case -- so what varies is only the name the degrade is counted under.
    The default keeps every existing construction, and every counter read off
    one, meaning exactly what it did before.
    """

    def __init__(
        self, outcome: VaultTelemetryOutcome = VaultTelemetryOutcome.FALLBACK_UNCONFIGURED
    ) -> None:
        """Bind the outcome every capability of this client will be counted under."""
        self._outcome = outcome

    async def handshake(self) -> HandshakeResult:
        """Report no usable vault."""
        record_vault_outcome(self._outcome, CreekCapability.HANDSHAKE)
        return HandshakeResult.unavailable()

    def is_available(self) -> bool:
        """Report unavailable -- there is no vault behind this client."""
        return False

    def supports(self, _capability: CreekCapability, /) -> bool:
        """Report every capability as unsupported."""
        return False

    async def ingest(self, _request: VaultIngestRequest, /) -> VaultIngestResult:
        """No-op ingest: report not stored without raising (Postgres is authoritative)."""
        record_vault_outcome(self._outcome, CreekCapability.JOURNAL)
        return VaultIngestResult(stored=False, vault_ref=None)

    async def withdraw_journal_entry(
        self, _entry_id: int, _revision: int, /
    ) -> VaultJournalWithdrawResult:
        """Report an unconfirmed no-op when there is no vault to withdraw from."""
        record_vault_outcome(self._outcome, CreekCapability.JOURNAL_WITHDRAW)
        return VaultJournalWithdrawResult(withdrawn=False)

    async def upload(self, _request: VaultUploadRequest, /) -> VaultUploadResult:
        """No-op upload: report not stored without raising, exactly as ingest does.

        Not a raise, because an absent vault is not an error the uploader caused
        -- the write service turns this into an honest "no vault to keep it in"
        outcome, and a document nobody could store is the same non-event a
        journal entry's unreplicated copy is.
        """
        record_vault_outcome(self._outcome, CreekCapability.UPLOAD)
        return VaultUploadResult(stored=False, vault_ref=None, action=None, tags=())

    async def upsert_voice_draft(
        self, _request: VaultVoiceDraftRequest, /
    ) -> VaultVoiceDraftResult:
        """No-op Voice Draft mirror when no vault is configured."""
        record_vault_outcome(self._outcome, CreekCapability.VOICE_DRAFTS)
        return VaultVoiceDraftResult(stored=False, vault_ref=None, action=None)

    async def delete_voice_draft(
        self, _external_id: str, _tier_ceiling: VaultTierCeiling, /
    ) -> VaultVoiceDraftDeleteResult:
        """No-op Voice Draft retraction when no vault is configured."""
        record_vault_outcome(self._outcome, CreekCapability.VOICE_DRAFTS)
        return VaultVoiceDraftDeleteResult(deleted=False)

    async def write_letter(self, _request: VaultLetterRequest, /) -> VaultLetter:
        """Raise: a letter has no local vault to write it."""
        record_vault_outcome(self._outcome, CreekCapability.LETTERS)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.LETTERS))

    async def classify(self, _body: str, _tier_ceiling: VaultTierCeiling, /) -> VaultClassification:
        """Raise: classification has no local vault to serve it."""
        record_vault_outcome(self._outcome, CreekCapability.CLASSIFY)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.CLASSIFY))

    async def reflect(self, _body: str, _tier_ceiling: VaultTierCeiling, /) -> VaultReflection:
        """Raise: reflection has no local vault to serve it."""
        record_vault_outcome(self._outcome, CreekCapability.REFLECT)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.REFLECT))

    async def wheel(self) -> VaultWheelBalance:
        """Raise: a vault wheel read has no local vault to serve it."""
        record_vault_outcome(self._outcome, CreekCapability.WHEEL)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.WHEEL))

    async def agent_activity(self, _limit: int, /) -> VaultAgentActivity:
        """Raise: there is no vault whose audit chain could be read."""
        record_vault_outcome(self._outcome, CreekCapability.AGENT_ACTIVITY)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.AGENT_ACTIVITY))

    async def export_page(self, _cursor: str | None, /) -> VaultExportPage:
        """Raise: there is no vault whose content could be exported."""
        record_vault_outcome(self._outcome, CreekCapability.EXPORT)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.EXPORT))

    async def pipeline_status(self, _limit: int, /) -> VaultPipelineStatus:
        """Raise: there is no vault whose folders and uploads could be read."""
        record_vault_outcome(self._outcome, CreekCapability.PIPELINE)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))

    async def list_praxis(self) -> VaultPraxisList:
        """Raise: there is no vault whose Praxis pages could be listed (#3908)."""
        record_vault_outcome(self._outcome, CreekCapability.PRAXIS)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PRAXIS))

    async def get_praxis(self, _praxis_id: str, /) -> VaultPraxisRead:
        """Raise: there is no vault whose Praxis page could be opened (#3908)."""
        record_vault_outcome(self._outcome, CreekCapability.PRAXIS)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PRAXIS))

    async def access_log(self, _after: int, _limit: int, /) -> VaultAccessPage:
        """Raise: there is no vault whose access log could be read (#3886)."""
        record_vault_outcome(self._outcome, CreekCapability.ACCESS_LOG)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.ACCESS_LOG))

    async def classify_journal_entries(
        self, _entry_ids: Sequence[int], /
    ) -> VaultClassificationPass | VaultPipelineJob:
        """Raise: there is no vault holding these entries to classify (#3859)."""
        record_vault_outcome(self._outcome, CreekCapability.PIPELINE)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))

    async def classify_corpus(self) -> VaultClassificationPass | VaultPipelineJob:
        """Raise: there is no vault whose corpus could be classified.

        A raise rather than a no-op result, unlike :meth:`ingest` and
        :meth:`upload`. Those two report "not stored" because a journal entry and
        an uploaded document both have somewhere else to be -- Postgres, the
        account's own corpus -- so an unreplicated copy is a non-event. A pass
        over a vault that does not exist has no such fallback: adepthood's own
        corpus is classified by its own pipeline entirely, so answering with a
        zero-count pass would report work nobody did.
        """
        record_vault_outcome(self._outcome, CreekCapability.PIPELINE)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))

    async def link_corpus(self, _stage: VaultLinkStage, /) -> VaultLinkPass | VaultPipelineJob:
        """Raise: there is no vault whose fragments could be linked."""
        record_vault_outcome(self._outcome, CreekCapability.PIPELINE)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))

    async def pipeline_job(
        self, _job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultLinkPass | VaultPipelineJob:
        """Raise: there is no vault whose durable job could be polled."""
        record_vault_outcome(self._outcome, CreekCapability.PIPELINE)
        raise CreekCapabilityUnsupportedError(_unsupported_message(CreekCapability.PIPELINE))


def build_creek_vault_client() -> CreekVaultPipelineClient:
    """Return the vault client appropriate for the current configuration.

    **Tenancy-unaware by construction, and reached only through
    :func:`dependencies.creek_vault.get_creek_vault_client`.** This factory
    answers one question -- what transport, if any, this deployment's
    configuration describes -- and knows nothing about who is asking. It cannot:
    adepthood presents a single deployment-wide identity to a vault, and the
    contract carries no tenant field, so a client built here is a handle on one
    shared corpus rather than on any user's. Which user may hold that handle is
    the dependency's decision, and wiring this function into a request path
    directly would hand the same corpus to everybody -- so if a route needs a
    vault client, it depends on the dependency, never on this.

    When ``CREEK_VAULT_URL`` is unset or empty, no vault is configured and a
    :class:`LocalFallbackCreekVaultClient` is returned so the app runs fully on
    its local pipeline. That check comes **first**, before the protocol selector
    is so much as read, and the ordering is deliberate: a deployment that never
    had a vault must keep working even if a stale ``CREEK_VAULT_PROTOCOL`` is
    still sitting in its environment, since turning "no vault" into a startup
    failure would break the one configuration this seam exists to support.

    With a URL configured, :data:`_PROTOCOL_ENV_VAR` still gates the choice even
    though ``http`` is now the only transport, and defaults to it. Neither stale
    selector is reinterpreted as HTTP -- that would send an operator's vault
    traffic over a transport they did not choose, which is the guess this seam
    exists to refuse -- but the two are answered differently, because adepthood
    knows different things about them.

    :data:`_PROTOCOL_RETIRED_MCP` is the one value adepthood *did* honour and then
    retired, so its intent is not in doubt: the operator asked for the optional
    replication over a transport that no longer exists. The safe answer to "I can
    no longer do the optional thing you asked for" is to skip the optional thing,
    so it degrades to :class:`LocalFallbackCreekVaultClient` and warns. This
    factory runs inside a per-request dependency, where raising means the handler
    body never runs at all: a stale selector would turn every journal save into a
    500 and lose the writer's entry, which is precisely the loss the whole seam
    promises can never happen for a vault's sake.

    Any other unrecognized value degrades the same way, for the same reason.
    Adepthood knows less about it -- a value nobody ever supported is as likely a
    typo for ``http`` as a transport nobody implemented -- but knowing less is an
    argument for *more* caution, not for a harsher failure: whatever the operator
    meant, they did not mean "lose every journal entry until someone reads a
    traceback". So the honest answer is the same as for the retired value, skip
    the optional half and say so loudly, and the difference between the two shows
    up where it belongs, in what the WARNING says. What neither does is
    reinterpret an uninterpretable selector as ``http``: that would send a
    deployment's vault traffic over a transport nobody chose, which is the one
    guess this seam exists to refuse. Both records name the offending value and
    the supported one and nothing else -- they reach logs, so neither the URL nor
    the bearer credential may travel with them.

    Only with a selector this deployment will actually honour is the URL itself
    judged, by :func:`~services.creek_vault_url.classify_vault_url`, and a
    defective one degrades the same way for the same reason. The ordering
    carries two decisions. A deployment
    that will not use the URL at all has no business complaining about it, so a
    selector that already refused the transport short-circuits first and one
    misconfiguration stays one record. And the URL is judged *before*
    ``CREEK_VAULT_API_KEY`` is so much as read, because there is no reason to
    fetch a credential for an endpoint that is about to be refused.

    The refusal itself lives in :func:`_require_secure_vault_url`, which
    :class:`HttpCreekVaultClient` still calls, and the constructor below is
    therefore unreachable with a URL that would trip it. That is deliberately an
    *ordering* guarantee rather than a ``try``: catching the constructor's
    ``ValueError`` here would turn a genuine bug in it into a silent degrade, and
    a vault that quietly stopped replicating is the failure this seam is least
    able to notice.
    """
    # ``CREEK_VAULT_URL`` being unset or blank is the signal that no vault is
    # configured; the bearer credential is read only to build the adapter's
    # auth header and is never logged or placed in any exception message.
    # ``strip`` is asked only whether anything was configured at all, and the
    # answer is thrown away -- ``url`` travels on exactly as the operator wrote
    # it, since normalizing it here is the one thing this seam refuses to do.
    # Blank has to mean the same thing here as it does to
    # :func:`unusable_creek_vault_url`, or a stray space in an otherwise empty
    # variable would go unmentioned at boot and then warn on every request --
    # silence in the one place an operator is looking, noise in the one place
    # it costs.
    url = os.getenv(CREEK_VAULT_URL_ENV_VAR, "")
    if not url.strip():
        return LocalFallbackCreekVaultClient()
    protocol = os.getenv(_PROTOCOL_ENV_VAR, _PROTOCOL_HTTP).strip().lower()
    if protocol == _PROTOCOL_RETIRED_MCP:
        _LOGGER.warning(_RETIRED_PROTOCOL_EVENT, extra=_protocol_fields(_PROTOCOL_RETIRED_MCP))
        return LocalFallbackCreekVaultClient()
    if protocol != _PROTOCOL_HTTP:
        _LOGGER.warning(_UNKNOWN_PROTOCOL_EVENT, extra=_protocol_fields(protocol))
        return LocalFallbackCreekVaultClient()
    finding = classify_vault_url(url)
    if finding is not None:
        _LOGGER.warning(_UNUSABLE_URL_EVENT, extra=_url_defect_fields(finding))
        return LocalFallbackCreekVaultClient()
    # Reached only for a URL every check above approved, which is why the
    # constructor's own refusal is unreachable from here rather than caught: a
    # ``try`` around it would swallow a genuine bug in it as if it were a
    # misconfiguration.
    #
    # ``pin_destination=False`` is this seam's one opt-out, named where its reason
    # is true: ``http://localhost:8000`` is the documented local-vault setup, and
    # it is a *name* resolving to loopback, which the user rules refuse.
    return HttpCreekVaultClient(url, os.getenv("CREEK_VAULT_API_KEY", ""), pin_destination=False)


def build_connected_vault_client(
    url: str, api_key: str, *, managed: bool = False
) -> CreekVaultPipelineClient:
    """Return the adapter for a vault one user connected for themselves.

    The per-user twin of :func:`build_creek_vault_client`, and the differences
    between them are exactly the differences between the two configurations.

    There is no protocol selector. That variable survives on the deployment-wide
    path so a stale ``CREEK_VAULT_PROTOCOL=mcp`` left in an environment is never
    silently reinterpreted as the transport it is not; nothing analogous exists
    here, because nobody ever stored a transport choice against an account. MCP
    is Creek Vault's *agent* surface and was never an application transport, so
    application traffic on this path is HTTP ``/v1`` and only that.

    There is no "unset means no vault" branch either. A row exists or it does
    not, and the caller that has none never reaches this function -- whereas an
    unset environment variable is a state the deployment-wide factory has to be
    able to read.

    What is shared is the judgement: :func:`~services.creek_vault_url.classify_vault_url`,
    the same four rules in the same order, so a URL cannot be usable for a
    deployment and unusable for a user. A defective one degrades **this caller
    only** to the local fallback rather than raising, for the reason every
    degrade in this seam exists: this runs inside a per-request dependency,
    where a raise means the handler body never executes and the writer loses the
    entry they were saving. Their vault being misconfigured must cost them the
    optional capability, never the writing.

    The write path already refuses every URL this can, so reaching the degrade
    means a row got here some other way -- a restored backup, a rule tightened
    after the row was written. It is still checked, because the alternative is
    trusting a stored string to have been validated by a version of the code
    that may not have existed when it was stored. That is not hypothetical here:
    the destination rules in :mod:`services.creek_vault_url_user` are newer than
    some of the rows they now judge, and a stored ``https://10.0.0.7`` is exactly
    the row this second check exists for.

    Only the *pure* half of those rules runs here. This function is synchronous,
    and a name lookup is not; the resolving half runs one layer up, in
    :func:`dependencies.creek_vault.get_creek_vault_client`, which is already a
    coroutine. Splitting it that way keeps this factory callable from anywhere
    without dragging an event loop and a DNS round trip in behind it, and loses
    nothing: an address literal is the case a stored row is most likely to hold,
    and it is decided here for free.

    The degrade is counted under
    :attr:`~VaultTelemetryOutcome.FALLBACK_UNCONFIGURED` rather than under a
    thirteenth outcome of its own. That is true of the request -- there was no
    usable vault behind it -- and a new member would be one the write path
    ordinarily makes unreachable, which is the same objection
    :class:`~services.creek_vault_url.VaultUrlDefect` states against a member no
    rule can produce. What distinguishes this degrade from a user who simply
    connected nothing is the WARNING, which the other path does not emit.

    What cannot run here is the pin: httpx resolves the name again between this
    judgement and the socket, so this adapter keeps the strict default and
    borrows the pinning pool (:mod:`services.creek_vault_pinned_transport`).
    """
    finding = classify_vault_url(url)
    if finding is not None:
        _LOGGER.warning(_UNUSABLE_STORED_URL_EVENT, extra=_stored_url_defect_fields(finding))
        return LocalFallbackCreekVaultClient()
    destination = classify_user_vault_url_host(vault_url_host(url))
    if destination is not None:
        _LOGGER.warning(
            _FORBIDDEN_STORED_DESTINATION_EVENT, extra=_stored_destination_fields(destination)
        )
        return LocalFallbackCreekVaultClient()
    return HttpCreekVaultClient(url, api_key, managed=managed)
