"""The budgets a vault call runs under, and how one call may depart from them.

Split out of :mod:`services.creek_vault_client` (#3513), whose
:meth:`~services.creek_vault_client.HttpCreekVaultClient._authorized_request`
is the one reader: it takes a :class:`_CallDepartures` and sends the request
accordingly. Each capability's departures are a named constant here, with the
reason for its deadline and its declared contract minor beside it.

The client still reads :data:`_VAULT_TOTAL_DEADLINE_SECONDS` from its own
namespace at call time, so that is where a test moves the standing deadline.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

import httpx

from domain.creek_vault import (
    CONTRACT_VERSION,
    JOB_FAILURE_CODE_SINCE_MINOR,
    HandshakeResult,
    VaultUploadRequest,
)
from domain.vault_access_log import ACCESS_LOG_SINCE_MINOR, OPERATOR_GRANT_SINCE_MINOR
from domain.vault_completions import COMPLETION_CHECKS_SINCE_MINOR
from domain.vault_export import VAULT_EXPORT_SINCE_MINOR
from domain.vault_inference_route import SPLIT_ROUTE_SINCE_MINOR
from domain.vault_job_failure import (
    BUSY_FAILURE_CODE_SINCE_MINOR,
    INFERENCE_UNAVAILABLE_SINCE_MINOR,
    INTERRUPTED_SINCE_MINOR,
)
from domain.vault_journal_revision import JOURNAL_REVISIONS_SINCE_MINOR
from domain.vault_praxis import PRAXIS_PAGES_SINCE_MINOR
from domain.vault_upload_bundle import UPLOAD_BUNDLE_SINCE_MINOR
from domain.vault_upload_conflict import UPLOAD_IF_EXISTS_SINCE_MINOR
from domain.vault_upload_staged import UPLOAD_STAGED_SINCE_MINOR, serves_staged_uploads
from services.creek_vault_export_wire import EXPORT_DEADLINE_SECONDS
from services.creek_vault_pipeline_status_wire import PIPELINE_STATUS_MINORS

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

# The header carries ``major.minor`` wherever the contract sits relative to 1.0,
# so this is its own width rather than a reuse of the pre-1.0 match width above,
# which shares the value but not the meaning.
_CONTRACT_MINOR_COMPONENTS = 2
CONTRACT_MINOR = ".".join(CONTRACT_VERSION.split(".")[:_CONTRACT_MINOR_COMPONENTS])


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
        owes_access_copy: Whether this call owes the vault's access log a copy
            (:mod:`services.vault_access_due`, #4151). ``True`` by default, so a
            capability added later is copied without anyone remembering. The
            handshake and the log read opt out: they are all a copy sends, and
            a copy that owed the next one would keep an idle vault awake.
    """

    contract_minor: str = CONTRACT_MINOR
    contract_versioned: bool = True
    deadline: float | None = None
    forwards_provider_key: bool = False
    waits_on_content_lock: bool = False
    owes_access_copy: bool = True


#: The departures of a call that departs from nothing, and of the one call that
#: opts out of the contract header. Module constants rather than constructions at
#: each site, so the common case allocates nothing and reads as the default it is.
_STANDING_CALL = _CallDepartures()
_UNVERSIONED_CALL = _CallDepartures(contract_versioned=False, owes_access_copy=False)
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

# The two praxis reads (#3908): 0.49, on those calls alone. Like the status read
# below, they grow with the corpus, and a managed vault's share of a core is
# small: a large one outlasts the ten-second phase budget every time, so the
# deadline is named to make it reachable (#4209, #4210). The frontend waits past
# it as ``VAULT_READ_DEADLINE_MS``.
_PRAXIS_CALL = _CallDepartures(
    contract_minor=PRAXIS_PAGES_SINCE_MINOR, deadline=_VAULT_TOTAL_DEADLINE_SECONDS
)

# The access-log read (#3886), by the minor it declares: 0.54, whose grant rows
# carry their reason, to a vault listing it, else 0.53.
_ACCESS_LOG_CALLS: Final = {
    minor: _CallDepartures(contract_minor=minor, owes_access_copy=False)
    for minor in (OPERATOR_GRANT_SINCE_MINOR, ACCESS_LOG_SINCE_MINOR)
}


def _revisioned(revision: int | None) -> _CallDepartures:
    """A journal call's departures: 0.52 when it carries a revision, else the pin.

    Both wait on the content lock (#3860); the minor is the only thing a
    revision changes.
    """
    return _LOCK_PARTICIPANT_CALL if revision is None else _REVISIONED_CALL


# The pipeline status read (#3775, #3795), by the minor it declares: 0.37, whose
# answer carries whole-corpus totals, to a vault listing it, else 0.34. Its
# deadline is named for the reason ``_PRAXIS_CALL``'s is.
_PIPELINE_STATUS_CALLS: Final = {
    minor: _CallDepartures(contract_minor=minor, deadline=_VAULT_TOTAL_DEADLINE_SECONDS)
    for minor in PIPELINE_STATUS_MINORS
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
    (SPLIT_ROUTE_SINCE_MINOR, _CallDepartures(contract_minor=SPLIT_ROUTE_SINCE_MINOR)),
    (INTERRUPTED_SINCE_MINOR, _CallDepartures(contract_minor=INTERRUPTED_SINCE_MINOR)),
    (INFERENCE_UNAVAILABLE_SINCE_MINOR, _INFERENCE_CODE_POLL),
    (BUSY_FAILURE_CODE_SINCE_MINOR, _BUSY_CODE_POLL),
    (JOB_FAILURE_CODE_SINCE_MINOR, _FAILURE_CODE_POLL),
)


def _job_status_departures(handshake: HandshakeResult) -> _CallDepartures:
    """Declare the newest job-status minor a vault listed on a job poll, else the pin.

    Creek refuses any minor its ``supported_contract_minors`` does not name, and
    the deployed managed vaults run older images, so an older vault keeps
    hearing a minor it serves and answers its own body, whose failed job carries
    fewer codes or none and whose finished classification may not say whether it
    split its route (0.61, Creek-Vault#1921). Read on every poll from the last
    handshake the vault answered (#3865), so a probe that timed out does not
    narrow the declaration.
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


def _completion_check_departures(remaining: float | None) -> _CallDepartures:
    """A completion check waits on the model a letter does, for no longer than its pass has left.

    ``remaining`` is ``None`` for a check asked for on its own (#4159).
    """
    whole = _VAULT_TOTAL_DEADLINE_SECONDS
    return _CallDepartures(
        contract_minor=COMPLETION_CHECKS_SINCE_MINOR,
        deadline=whole if remaining is None else min(whole, remaining),
        forwards_provider_key=True,
    )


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
