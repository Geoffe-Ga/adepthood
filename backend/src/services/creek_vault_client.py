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

This module holds the two adapters, the shared pool and the factories. What a
call needs around it was split out (#3513): :mod:`services.creek_vault_departures`
(budgets and declared minors), :mod:`services.creek_vault_failures` (what a
non-success answer means), :mod:`services.creek_vault_configured_url` (URLs this
server refuses) and :mod:`services.creek_vault_pipeline_answers`. If the
maintainability gate fails here, removing code or prose from this file fixes it
and adding comments does not: see ``docs/maintainability-index.md``.

Cross-references ``docs/creek-vault-mcp-contract.md`` for the shipped
per-capability fallback rules; Creek's published contract owns the wire shapes.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractContextManager, nullcontext
from dataclasses import replace
from functools import partial
from http import HTTPStatus
from types import TracebackType
from typing import Final, NoReturn
from urllib.parse import quote
from uuid import UUID

import httpx

from domain.creek_vault import (
    CreekCapability,
    CreekCapabilityUnsupportedError,
    CreekVaultCareEscalationError,
    CreekVaultError,
    CreekVaultPayloadError,
    CreekVaultPipelineClient,
    CreekVaultUnavailableError,
    HandshakeResult,
    VaultAgentActivity,
    VaultClassification,
    VaultClassificationPass,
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
    VaultVoicePass,
    VaultWheelBalance,
    WireTierCeiling,
    wire_ceiling_for,
)
from domain.reading_recommendations import ReadingRecommendation, ReadingRequest
from domain.vault_access_log import VaultAccessPage
from domain.vault_classification_scope import CLASSIFICATION_SCOPE_SINCE_MINOR
from domain.vault_completions import VaultCompletionCheck, VaultCompletionCheckRequest
from domain.vault_export import VaultExportPage
from domain.vault_letter_beside import LETTER_BESIDE_SINCE_MINOR
from domain.vault_link_jobs import LINK_JOBS_SINCE_MINOR, link_departures
from domain.vault_model_only import vouch_praxis_count
from domain.vault_past_notes import PAST_NOTES_SINCE_MINOR
from domain.vault_pipeline_status import VaultPipelineStatus
from domain.vault_praxis import VaultPraxisList, VaultPraxisRead
from domain.vault_upload_bundle import (
    VaultUploadBundleRequest,
    VaultUploadBundleResult,
    upload_bundle_offered,
)
from domain.vault_upload_staged import VaultUploadJob, serves_staged_uploads
from domain.vault_voice_profiles import VOICE_PROFILES_SINCE_MINOR
from services.creek_vault_access_log_wire import access_log_minor, read_access_log
from services.creek_vault_activity_wire import read_agent_activity
from services.creek_vault_call_errors import HTTP_CALL_FAILED_ERRORS as _HTTP_CALL_FAILED_ERRORS
from services.creek_vault_call_errors import (
    HTTP_CALL_TIMED_OUT_ERRORS as _HTTP_CALL_TIMED_OUT_ERRORS,
)
from services.creek_vault_completions_wire import (
    COMPLETION_CHECKS_PATH,
    OffersCompletionChecks,
    check_through_vault,
)
from services.creek_vault_configured_url import (
    _FORBIDDEN_STORED_DESTINATION_EVENT,
    _PROTOCOL_ENV_VAR,
    _PROTOCOL_HTTP,
    _PROTOCOL_RETIRED_MCP,
    _RETIRED_PROTOCOL_EVENT,
    _UNKNOWN_PROTOCOL_EVENT,
    _UNUSABLE_STORED_URL_EVENT,
    _UNUSABLE_URL_EVENT,
    CREEK_VAULT_URL_ENV_VAR,
    _protocol_fields,
    _require_secure_vault_url,
    _stored_destination_fields,
    _stored_url_defect_fields,
    _url_defect_fields,
    unusable_creek_vault_url,
)
from services.creek_vault_departures import (
    _ACCESS_LOG_CALLS,
    _CONTRACT_MINOR_COMPONENTS,
    _EXPORT_CALL,
    _LETTER_CALL,
    _LOCK_PARTICIPANT_CALL,
    _PIPELINE_STATUS_CALLS,
    _PRAXIS_CALL,
    _READING_CALL,
    _REFLECTION_CALL,
    _STANDING_CALL,
    _UNVERSIONED_CALL,
    _UPLOAD_BUNDLE_CALL,
    _UPLOAD_DEADLINE_SECONDS,
    _UPLOAD_JOB_POLL,
    _VAULT_HTTP_TIMEOUT,
    _VAULT_TIMEOUT_SECONDS,
    _VAULT_TOTAL_DEADLINE_SECONDS,
    CONTRACT_MINOR,
    _CallDepartures,
    _completion_check_departures,
    _job_status_departures,
    _revisioned,
    _upload_departures,
    _widened_phase_budgets,
)
from services.creek_vault_export_wire import export_offered, read_export_page
from services.creek_vault_failures import (
    _INGEST_FAILED_MESSAGE,
    _JOURNAL_WITHDRAW_FAILED_MESSAGE,
    _JOURNAL_WITHDRAW_REJECTED_MESSAGE,
    _LETTER_FAILED_MESSAGE,
    _PIPELINE_FAILED_MESSAGE,
    _REFLECT_FAILED_MESSAGE,
    _UPLOAD_FAILED_MESSAGE,
    _VOICE_DRAFT_FAILED_MESSAGE,
    _WHEEL_FAILED_MESSAGE,
    HandshakeDegradeReason,
    _failure_degrade_reason,
    _ingest_failure,
    _journal_withdraw_failure,
    _letter_failure,
    _read_failure,
    _upload_bundle_failure,
    _upload_failure,
    _voice_draft_failure,
)
from services.creek_vault_handshake_parse import IncompatibleContractVersionError, parse_handshake
from services.creek_vault_journal_revision import (
    ingest_failure_for,
    sent_revision,
    with_revision,
    withdraw_failure_for,
    withdraw_url,
)
from services.creek_vault_key_rejected import (
    key_rejected_or,
    letter_minor,
    reflection_minor,
)
from services.creek_vault_lock_wait import call_budget
from services.creek_vault_on_behalf_of import on_behalf_of_headers
from services.creek_vault_payload import (
    _LETTER_UNREADABLE_MESSAGE,
    _REFLECT_UNREADABLE_MESSAGE,
    _WHEEL_UNREADABLE_MESSAGE,
    _WHEEL_WIRE_CEILING,
    _classification_request_body,
    _journal_entry_body,
    _letter_body,
    _link_request_body,
    _parse_http_ingest_result,
    _parse_http_journal_withdraw_result,
    _parse_http_letter_result,
    _parse_http_voice_draft_delete_result,
    _parse_http_voice_draft_result,
    _parse_reflection_result,
    _reflection_request_body,
    _upload_document_body,
    _voice_draft_body,
    _wheel_balance_from,
)
from services.creek_vault_pinned_transport import build_pinned_destination_transport
from services.creek_vault_pipeline_answers import (
    _PIPELINE_WIRE_CEILING,
    _accepted_pipeline_job,
    _admitted_voice_job,
    _classification_answer,
    _decoded_object,
    _durable_pipeline_result,
    _link_pipeline_result,
    _pipeline_payload,
)
from services.creek_vault_pipeline_status_wire import pipeline_status_minor, read_pipeline_status
from services.creek_vault_praxis_wire import praxis_offered, read_praxis_list, read_praxis_page
from services.creek_vault_readings import recommend_from_vault
from services.creek_vault_relay import relay_headers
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
from services.creek_vault_url_user import classify_user_vault_url_host, vault_url_host
from services.creek_vault_voice_profiles_wire import (
    VOICE_PROFILES_PATH,
    OffersVoiceProfiles,
    submit_voice_pass,
)
from services.privacy_suspension import vault_send_suspended

# Every name another module or a test imports from this one. Listing the names
# the split moved out is what keeps those importers unchanged.
__all__ = [
    "CONTRACT_MINOR",
    "CREEK_VAULT_URL_ENV_VAR",
    "_CEILING_HEADER",
    "_COLD_EMBEDDING_DEADLINE_SECONDS",
    "_CONTRACT_MINOR_COMPONENTS",
    "_CONTRACT_VERSION_HEADER",
    "_HANDSHAKE_OUTCOME_BY_DEGRADE_REASON",
    "_HTTP_CALL_FAILED_ERRORS",
    "_LETTER_CALL",
    "_REFLECTION_CALL",
    "_RETIRED_PROTOCOL_EVENT",
    "_UNKNOWN_PROTOCOL_EVENT",
    "_UPLOAD_DEADLINE_SECONDS",
    "_VAULT_HTTP_TIMEOUT",
    "_VAULT_TIMEOUT_SECONDS",
    "_VAULT_TOTAL_DEADLINE_SECONDS",
    "HandshakeDegradeReason",
    "HttpCreekVaultClient",
    "LocalFallbackCreekVaultClient",
    "VaultUrlDefect",
    "VaultUrlFinding",
    "_VaultHttpPool",
    "_build_pinned_vault_client",
    "_build_pooled_vault_client",
    "_entry_path_segment",
    "build_connected_vault_client",
    "build_creek_vault_client",
    "carries_content",
    "close_creek_vault_http_pool",
    "unusable_creek_vault_url",
]

_LOGGER = logging.getLogger(__name__)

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


class HttpCreekVaultClient(OffersVoiceProfiles, OffersCompletionChecks):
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
        self._calling: Callable[[], AbstractContextManager[None]] = nullcontext

    def observe_calls(self, calling: Callable[[], AbstractContextManager[None]], /) -> None:
        """Hold ``calling()`` open over every request that owes an access-log copy (#4151)."""
        self._calling = calling

    def _observed(self, departures: _CallDepartures) -> AbstractContextManager[None]:
        """What this request is made inside: the observer, or nothing when it owes no copy."""
        return self._calling() if departures.owes_access_copy else nullcontext()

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
        with self._observed(departures):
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
        minor = letter_minor(self._last_handshake, CONTRACT_MINOR)
        body = _letter_body(request, tier)
        if request.beside is not None and minor == LETTER_BESIDE_SINCE_MINOR:
            entry_id = _journal_external_id(request.beside.entry_id)
            body = {**body, **request.beside.wire(entry_id)}
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{_LETTERS_PATH}{segment}",
                body,
                ceiling=tier,
                departures=replace(_LETTER_CALL, contract_minor=minor),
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

    async def _post_reflection(
        self, body: str, ceiling: WireTierCeiling, entry_id: int | None
    ) -> httpx.Response:
        """Ask the collection for a reflection, normalizing any transport failure.

        One ``POST`` of the ratified request and nothing else: the entry's own
        id beside its text only where the vault lists 0.63, no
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
        minor = reflection_minor(self._last_handshake, CONTRACT_MINOR)
        external_id = (
            None
            if entry_id is None or minor != PAST_NOTES_SINCE_MINOR
            else _journal_external_id(entry_id)
        )
        try:
            return await self._authorized_request(
                "POST",
                f"{self._url}{_REFLECTIONS_PATH}",
                _reflection_request_body(body, external_id),
                ceiling=ceiling,
                departures=replace(_REFLECTION_CALL, contract_minor=minor),
            )
        except _HTTP_CALL_TIMED_OUT_ERRORS:
            raise VaultCallTimedOutError(_REFLECT_FAILED_MESSAGE) from None
        except _HTTP_CALL_FAILED_ERRORS:
            raise CreekVaultUnavailableError(_REFLECT_FAILED_MESSAGE) from None

    async def reflect(
        self, body: str, tier_ceiling: VaultTierCeiling, /, *, entry_id: int | None = None
    ) -> VaultReflection:
        """Ask the vault to reflect on ``body``, requiring the REFLECT capability.

        A thin wrapper over :meth:`_reflect`, counted exactly once the way
        :meth:`ingest` is -- and the escalation path is why that matters here:
        Creek's care handoff leaves this method as an exception, so without the
        wrapper the one outcome nobody may miss would be the one outcome nobody
        counted.
        """
        with _CountingOutcome(CreekCapability.REFLECT):
            return await self._reflect(body, tier_ceiling, entry_id)

    async def _reflect(
        self, body: str, tier_ceiling: VaultTierCeiling, entry_id: int | None
    ) -> VaultReflection:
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
        response = await self._post_reflection(body, wire_ceiling_for(tier_ceiling), entry_id)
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

    async def check_completions(
        self, request: VaultCompletionCheckRequest, /
    ) -> VaultCompletionCheck:
        """Ask the vault which tracked habits an entry says were done (contract 0.66, #4159)."""
        send = partial(
            self._authorized_request,
            "POST",
            f"{self._url}{COMPLETION_CHECKS_PATH}",
            departures=_completion_check_departures(request.deadline_seconds),
        )
        with _CountingOutcome(CreekCapability.COMPLETION_CHECKS):
            return await check_through_vault(
                send,
                request,
                offered=self.offers_completion_checks(),
                read_failure=partial(_read_failure, CreekCapability.COMPLETION_CHECKS),
            )

    async def _post_pipeline(
        self,
        path: str,
        body: Mapping[str, object] | None,
        deadline: float | None,
        *,
        forwards_provider_key: bool = False,
        contract_minor: str = CONTRACT_MINOR,
    ) -> httpx.Response:
        """Ask for one pipeline pass, normalizing any transport failure.

        ``body`` is ``None`` for the voice pass, whose route publishes none.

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

        ``forwards_provider_key`` is the classification and voice passes' alone:
        they are the pipeline routes that spend a writer's key (#3437; the voice
        pass from Creek 0.50, ADR 0009 amendment 2026-12-22). ``contract_minor``
        departs from the pin for the scoped classification (#3859), whose body
        field 0.40 published, and for the voice pass, declared at 0.50.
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

    async def voice_corpus(self) -> VaultPipelineJob:
        """Ask for one voice pass, declared at 0.50 with no body (#3816).

        It may carry the writer's own key, as the classification pass does (ADR
        0009, amendment 2026-12-22): Creek honours a relayed key on this route
        from 0.50, the minor declared here.
        """

        async def post() -> httpx.Response:
            return await self._post_pipeline(
                VOICE_PROFILES_PATH,
                None,
                None,
                forwards_provider_key=True,
                contract_minor=VOICE_PROFILES_SINCE_MINOR,
            )

        with _CountingOutcome(CreekCapability.PIPELINE):
            return await submit_voice_pass(
                post,
                offered=self.offers_voice_profiles(),
                read_failure=_read_failure,
                admit=_admitted_voice_job,
            )

    async def pipeline_job(
        self, job: VaultPipelineJob, /
    ) -> VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob:
        """Poll one durable job, counting this status request exactly once."""
        with _CountingOutcome(CreekCapability.PIPELINE):
            return await self._pipeline_job(job)

    async def _pipeline_job(
        self, job: VaultPipelineJob
    ) -> VaultClassificationPass | VaultLinkPass | VaultVoicePass | VaultPipelineJob:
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

    async def reflect(
        self, _body: str, _tier_ceiling: VaultTierCeiling, /, *, entry_id: int | None = None
    ) -> VaultReflection:
        """Raise: reflection has no local vault to serve it."""
        del entry_id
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
