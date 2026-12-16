"""Endpoints for deciding what may enter one account's ontologized corpus.

Two verbs against a resource that exists for every account whether or not it
has ever been answered: ``GET`` lists every source and what the caller has
currently decided about each, ``PUT`` records a decision about one of them. The
caller is resolved from their JWT, so no account identifier is accepted from a
path or a body and no request can name a corpus that is not the caller's own.

The source is a path parameter typed as
:class:`models.corpus_fragment.CorpusSource`, so a value outside the ontology's
own vocabulary is refused by the framework before this module runs. That
matters more here than it looks: a free-text source would be a permission for
something no fragment could ever carry, stored indefinitely and readable as
consent by whatever was built next.

``PUT`` rather than ``POST`` because the operation is idempotent in the way
that word actually means here — sending the same decision twice leaves one
decision on the record, not two. The audit log holds decisions, not requests;
:func:`services.corpus_consent.set_consent` is where that is enforced.

Neither decision is only a change of state, and they reach the corpus in
opposite directions. A revocation deletes the fragments that source put there.
A grant ontologizes the writing the account already had, so that saying yes
after weeks of journalling is not an agreement about the future only. Only the
revocation happens in the same transaction as the event that records it, so a
purge and its receipt land together or not at all --
:func:`services.corpus_consent.set_consent` owns that. A grant cannot: its
sweep ends the transaction before every classification so that no pooled
connection is held across a provider call, which makes the decision durable at
the first entry and each fragment durable where it is produced -- see
:mod:`services.corpus_backfill`. So a request abandoned halfway leaves the
permission recorded and the writing the sweep reached already ontologized, but
not the sweep's own receipt, which is appended last and dies with the caller's
transaction.

``POST /import`` is the third verb. It takes one document a person chose --
exported journal history, a blog post, notes, an AI conversation saved as
Markdown -- and takes it to their vault. A corpus lives in a vault (owner
ruling on #3015), so since #3016 an account that reaches no vault is answered
``vault_required`` and nothing is read, consulted, classified or stored; the
consent decisions above gate nothing on this route.
:mod:`services.corpus_import` owns the routing rule and the reasons for it. The
endpoint itself only checks the payload, calls, commits, and picks the sentence.

``GET /voice-readiness`` is the fourth verb and the only read here that is
about the corpus rather than about permission to have one. It reports whether
this account's reflections are drawn from its own sorted writing yet, and
carries the server's own sentence for each way the answer can be "not yet" --
see :mod:`services.voice_readiness` for why that is three states rather than a
boolean, and :mod:`schemas.voice_readiness` for why the copy is the server's.

It lives here, on its own route, deliberately. It is **not** computed inside
``POST /journal/`` or ``PATCH /journal/{id}``: those handlers already commit,
fan out to the vault and call a classifier, and a signal that only tells
somebody where their reflections come from has no business lengthening a write.
Nor is it folded onto ``JournalMessageResponse``, which both of those return.
It is also unrated and uncommitted -- two indexed reads, no provider call, no
transaction -- so it needs neither :data:`schemas.corpus.CONSENT_RATE_LIMIT`,
which exists because a grant fans out, nor the import route's.

``GET`` and ``PUT /invitation`` are the fifth and sixth verbs, and they are
about being *asked* rather than about the corpus. The owner ruling on #2407
surfaces the consent decision after the first completed Resonance pass, offers
it again on a plain "not now" only after a cooldown, and never again on "do not
ask again" or once consent is decided either way. ``GET`` answers whether to
show that note right now; ``PUT`` records the decline. Neither touches the
consent log -- :mod:`domain.corpus_invitation` says why a decline about being
asked is not a third :class:`models.corpus_consent.ConsentDecision` -- and the
count the cooldown runs on never crosses this boundary. ``GET`` reads two rows
and commits nothing; ``PUT`` is one upsert and one commit, fans out to nothing,
and so is unrated like ``GET /voice-readiness``.

``GET`` and ``POST /sweep`` are the backlog: how much of the account's own
writing is still without a fragment, and one more bounded pass over it. The
pass is the grant's own sweep run under the decision already standing, so it
is the resume a repeated ``PUT /consent/journal`` used to be, with a door of its
own and the same rate limit.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import Depends, Path, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from database import get_session
from dependencies.creek_vault import (
    OnboardingVault,
    PressVault,
    get_creek_vault_client,
    get_onboarding_vault,
    get_press_vault,
    resolve_reflection_boundary,
)
from dependencies.document_payload import guard_document_payload
from domain.corpus_import import ImportDestination
from domain.creek_vault import CreekVaultPipelineClient, VaultUploadStatus
from domain.dates import ensure_aware
from domain.vault_upload_conflict import UploadOnConflict
from error_responses import build_router
from errors import payload_too_large
from models.corpus_fragment import CorpusSource
from models.corpus_sort_run import CorpusSortRun, SortLane, SortRunState, SortStopReason
from models.vault_bulk_import_run import (
    BulkImportRunState,
    BulkImportStopReason,
    VaultBulkImportRun,
)
from rate_limit import limiter
from rate_limit_keys import per_user_rate_limit_key
from routers.auth import get_current_user
from schemas.corpus import (
    CONSENT_RATE_LIMIT,
    CorpusConsentListResponse,
    CorpusConsentResponse,
    CorpusConsentUpdate,
    CorpusInvitationResponse,
    CorpusInvitationUpdate,
    CorpusSortRunResponse,
    CorpusSweepEstimateResponse,
    CorpusSweepResponse,
)
from schemas.corpus_import import CORPUS_IMPORT_MESSAGES, DocumentImportResponse
from schemas.corpus_import_bundle import (
    BUNDLE_ANSWERED_MESSAGE,
    UploadBundleMemberResponse,
    UploadBundleRequest,
    UploadBundleResponse,
)
from schemas.corpus_import_complete import (
    BulkImportCompleteRequest,
    BulkImportCompleteResponse,
    BulkImportNoticeDismissRequest,
    BulkImportNoticeListResponse,
    BulkImportNoticeResponse,
    BulkImportRunResponse,
)
from schemas.journal_upload import (
    MAX_UPLOAD_RUN_LENGTH,
    MIN_UPLOAD_RUN_LENGTH,
    UPLOAD_MESSAGES,
    UPLOAD_RATE_LIMIT,
    UPLOAD_RUN_PATTERN,
    UploadDocumentRequest,
)
from schemas.voice_readiness import VOICE_READINESS_MESSAGES, VoiceReadinessResponse
from services.account_egress_barrier import ensure_account_live, hold_account
from services.bulk_import_notice import dismiss_notices, waiting_notices
from services.corpus_backfill import backfill_after_consent
from services.corpus_consent import (
    ConsentState,
    load_every_consent,
    set_consent,
)
from services.corpus_import import (
    CorpusImportResult,
    DocumentImportResult,
    VaultImportResult,
    import_document,
)
from services.corpus_import_bundle import (
    BundledDocuments,
    BundleImportResult,
    VaultBundleImportResult,
    import_bundle,
)
from services.corpus_invitation import InvitationOffer, dismiss_invitation, load_invitation
from services.corpus_sort_run import count_unsorted, latest_run, start_or_join
from services.creek_vault_pipeline import VaultPipelineTrigger, pipeline_pass_in_flight
from services.creek_vault_relay import forwarding_provider_key
from services.creek_vault_upload import FolderSource, UploadedDocument
from services.creek_vault_upload_limits import ManagedUploadTooLargeError
from services.staged_uploads import record_staged_upload
from services.upload_receipts import record_bundle_receipts, record_upload_receipt
from services.vault_bulk_import_run import BulkImportPress
from services.vault_bulk_import_run import find_run as find_bulk_import_run
from services.vault_bulk_import_run import start_or_join as start_or_join_bulk_import
from services.vault_pass_start import drive_vault_pipeline
from services.voice_readiness import VoiceReadiness, load_voice_readiness

router = build_router(
    prefix="/corpus",
    tags=["corpus"],
    # ``guard_document_payload`` refuses an oversized import before it is decoded.
    # 503 is the account egress barrier's: ``POST /import`` and
    # ``PUT /consent/{source}`` both hand this account's stored writing outward,
    # so both refuse rather than transmit unordered when the cross-worker lock
    # connection cannot be opened. The refusal is raised inside
    # ``services.account_egress_barrier``, not here, which is precisely why it
    # went undeclared until a gate learned to read the service call.
    extra_statuses=(
        status.HTTP_413_CONTENT_TOO_LARGE,
        status.HTTP_503_SERVICE_UNAVAILABLE,
    ),
)


def _to_response(state: ConsentState) -> CorpusConsentResponse:
    """Project one consent state onto its response DTO."""
    return CorpusConsentResponse(
        source=state.source, granted=state.granted, decided_at=state.decided_at
    )


@router.get("/consent", response_model=CorpusConsentListResponse)
async def list_corpus_consent(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CorpusConsentListResponse:
    """Report what this account has decided about each source, decided or not.

    Never a 404 for an account that has answered nothing: "you have not been
    asked yet" is an answer about a resource every account has, not a missing
    resource, and answering it plainly is what lets a client render the
    question without first handling an error.
    """
    states = await load_every_consent(session, user_id=user_id)
    return CorpusConsentListResponse(sources=[_to_response(state) for state in states])


@router.put("/consent/{source}", response_model=CorpusConsentResponse)
@limiter.limit(CONSENT_RATE_LIMIT)
async def put_corpus_consent(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    source: CorpusSource,
    payload: CorpusConsentUpdate,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CorpusConsentResponse:
    """Record this account's decision about one source and report the result.

    Committed here rather than left to a caller, because a decision is never
    only the event: on a revocation it is the purge, and on a grant it is the
    sweep back over the writing the account already had, bounded and reported by
    :mod:`services.corpus_backfill`. Leaving any of it uncommitted would be a
    permission changed on screen and not in the database.

    A grant is no longer *one* transaction, and the commit here is the last of
    several rather than the only one. The sweep ends its transaction before
    every classification so that no pooled connection is held across a provider
    call -- see :func:`services.corpus_ingest._classify_and_record` -- which
    makes the decision itself durable at the first entry. So a grant whose sweep
    is cut short by a client that stopped waiting leaves the permission recorded
    and whatever it reached ontologized, and the remainder waits for the next
    yes. That is a change of promise and the better half of the trade: the
    alternative was a permission the account had given, paid for at a provider,
    and thrown away.

    **The account barrier is held for the decision, never across the sweep.**
    This route serves the revocation as well as the grant, and
    ``DELETE /users/me`` takes the same exclusive hold: a hold spanning a sweep
    bounded only by :data:`services.corpus_backfill.BACKFILL_ENTRY_CEILING`
    provider calls would not merely delay those two, it would reorder them to
    after every dial the sweep had left -- the two requests that mean *stop
    sending my writing* made to wait out the sending, and the writing sent in
    the meantime withheld by the code that predates the barrier. So the hold
    here covers the liveness read and the decision, which dial nothing, and the
    sweep takes it per entry in
    :func:`services.corpus_backfill._offer_one`, re-reading this decision inside
    each one. A stop then waits for the dial in flight and for nothing else.

    Rate-limited more tightly than ``POST /import`` despite carrying the
    smallest body in the API: a grant is the most expensive request here, since
    the sweep it authorises costs a provider call per entry it reaches, where
    an import costs one in total. See :data:`schemas.corpus.CONSENT_RATE_LIMIT`.

    The response is still the *state*. What the grant's sweep reached is a fact
    about the sweep rather than about the decision -- a bounded sweep resumes
    under a decision already standing -- so it goes where sweeps are kept, the
    append-only :class:`models.corpus_sweep.CorpusSweep` log and the log line,
    rather than onto a shape that also answers ``GET``.

    The sweep runs under the account's AI-operation boundary, resolved here from
    server state: a writer who connected a vault has nothing classified by the
    app provider, so their grant is recorded and the sweep stops before its
    first offer (#3156).
    """
    async with hold_account(session, user_id):
        await ensure_account_live(session, user_id)
        change = await set_consent(session, user_id=user_id, source=source, granted=payload.granted)
        await session.commit()
    boundary = await resolve_reflection_boundary(session, user_id)
    await backfill_after_consent(session, user_id=user_id, change=change, boundary=boundary)
    await session.commit()
    return _to_response(change.state)


def _voice_readiness_response(readiness: VoiceReadiness) -> VoiceReadinessResponse:
    """Project one readiness onto its response DTO.

    ``ready`` is carried straight through from the derivation rather than
    recomputed against the state here: the projection lives in exactly one
    place (:func:`services.voice_readiness.derive_voice_readiness`), so a rule
    about which states count as ready cannot come to mean two things.

    Nothing about the fragments themselves crosses this boundary -- no
    content, no ids, no titles. A readiness signal is a fact *about* a corpus,
    and there is no version of this answer that quotes somebody's writing back
    at them.
    """
    return VoiceReadinessResponse(
        ready=readiness.ready,
        state=readiness.state,
        message=VOICE_READINESS_MESSAGES[readiness.state],
        grounding_source=readiness.grounding_source,
        classified_fragment_count=readiness.classified_fragment_count,
    )


@router.get("/voice-readiness", response_model=VoiceReadinessResponse)
async def get_voice_readiness(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> VoiceReadinessResponse:
    """Report whether this account's reflections come from its own corpus yet.

    Never a 404 and never an error state: every account has an answer to this,
    including the one that has decided nothing and stored nothing. That is the
    most common answer, not a missing resource.

    The account comes from the token, so no request can ask about a corpus that
    is not the caller's own. Two indexed reads, no commit, no provider call,
    and no session held across a remote await -- the pooled connection is
    released on the same schedule as every other read on this router.
    """
    readiness = await load_voice_readiness(session, user_id=user_id)
    return _voice_readiness_response(readiness)


def _run_response(run: CorpusSortRun | None) -> CorpusSortRunResponse | None:
    """Project a run row onto its DTO: counts, the closed vocabulary, instants."""
    if run is None or run.id is None:
        return None
    return CorpusSortRunResponse(
        id=run.id,
        lane=SortLane(run.lane),
        state=SortRunState(run.state),
        stop_reason=None if run.stop_reason is None else SortStopReason(run.stop_reason),
        entries_total=run.entries_total,
        entries_offered=run.entries_offered,
        entries_sorted=run.entries_sorted,
        started_at=ensure_aware(run.started_at),
        finished_at=None if run.finished_at is None else ensure_aware(run.finished_at),
    )


@router.get("/sweep", response_model=CorpusSweepEstimateResponse)
async def get_corpus_sweep_estimate(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CorpusSweepEstimateResponse:
    """Report how much of this account's writing is still unsorted, and its latest sort.

    The read the Settings row and the sort screen are built on: the row hides
    at zero, and the screen polls this while a run is going to show how far it
    has got. ``run`` is the account's newest run in any state, or ``null`` when
    it has never pressed Sort.

    Never a 404 and never an error state, the contract
    :func:`get_voice_readiness` keeps: an account that has written nothing is
    told zero, which is the most common answer rather than a missing resource.
    Consent is deliberately *not* required -- granting it runs a sweep, so this
    number is exactly what a prospective yes would reach, and withholding it
    until after the yes would put the disclosure after the decision. A
    vault-bound writer's count is what their vault does not have yet
    (:mod:`services.corpus_vault_sort`), since their vault is what sorts it.

    The account comes from the token, so no request can read anyone else's
    backlog or run. Indexed reads, no commit, and no provider call.
    """
    return CorpusSweepEstimateResponse(
        entries_pending=await count_unsorted(session, user_id),
        run=_run_response(await latest_run(session, user_id)),
    )


@router.post("/sweep", response_model=CorpusSweepResponse, status_code=status.HTTP_202_ACCEPTED)
@limiter.limit(CONSENT_RATE_LIMIT, key_func=per_user_rate_limit_key)
async def run_corpus_sweep(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault_client: Annotated[CreekVaultPipelineClient, Depends(get_creek_vault_client)],
) -> CorpusSweepResponse:
    """Sort everything this account has waiting, in the background -- or join the sort going.

    One press, the whole backlog: the run walks every pending entry once and the
    request returns as soon as it is recorded, with a 202 and the run to follow
    (:mod:`services.corpus_sort_run`). Pressing again while it runs joins it --
    the same run comes back and nothing new starts -- so the press is
    idempotent, and at most one run per account is ever going, across workers.

    Every gate the bounded pass kept is kept per entry: the account barrier, a
    re-read of consent, the account and the row inside it, and the Intimate
    tier never loaded. The account's boundary is re-resolved before each entry,
    so a vault-bound writer's writing goes to their vault, never the app's
    model (#3156), even if the vault is connected mid-run. Without a standing
    yes nothing is offered: the press records a ``stopped`` run saying so, a
    202 rather than a refusal, because the request was understood and the
    answer is a run the screen can render.

    Keyless: a relayed provider key never rides into the background run
    (#3437), so this route reads none.

    Free, like every path that ontologizes an entry: nothing here is charged or
    priced. Rate-limited per account at :data:`schemas.corpus.CONSENT_RATE_LIMIT`.

    ``entries_sorted`` and ``entries_remaining`` keep the shape the bounded pass
    answered with, so an older client still renders a count: what the run has
    sorted so far, and what is pending now.
    """
    run = await start_or_join(session, user_id=user_id, client=vault_client)
    pending = await count_unsorted(session, user_id)
    return CorpusSweepResponse(
        entries_pending=pending,
        entries_sorted=run.entries_sorted,
        entries_remaining=pending,
        run=_run_response(run),
    )


def _invitation_response(offer: InvitationOffer) -> CorpusInvitationResponse:
    """Project one offer onto its response DTO: three fields, nothing counted."""
    return CorpusInvitationResponse(
        offer=offer.offer,
        dismissed_at=offer.dismissed_at,
        do_not_ask_again=offer.do_not_ask_again,
    )


@router.get("/invitation", response_model=CorpusInvitationResponse)
async def get_corpus_invitation(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CorpusInvitationResponse:
    """Report whether to offer this account the corpus decision right now.

    Never a 404 and never a write: an account that has completed no pass has
    no row, is told ``offer: false``, and gains no row for having asked. The
    account comes from the token, so no request can ask about anyone else's
    standing. Two indexed reads, no commit, no provider call.
    """
    return _invitation_response(await load_invitation(session, user_id=user_id))


@router.put("/invitation", response_model=CorpusInvitationResponse)
async def put_corpus_invitation(
    payload: CorpusInvitationUpdate,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CorpusInvitationResponse:
    """Record that this account set the invitation aside, and report its standing.

    ``do_not_ask_again: false`` is a "not now" -- the instant and the pass count
    are stamped so the cooldown in :mod:`domain.corpus_invitation` can be
    measured from one moment. ``true`` is final and monotonic: a later "not
    now" from the same account leaves it set. Committed here because a decline
    left uncommitted would be a person told they will not be asked and then
    asked. Fans out to nothing, so unrated.
    """
    offer = await dismiss_invitation(
        session, user_id=user_id, do_not_ask_again=payload.do_not_ask_again
    )
    await session.commit()
    return _invitation_response(offer)


def _vault_response(
    result: VaultImportResult, *, pass_running: bool = False
) -> DocumentImportResponse:
    """Render a vault answer, in the vault path's own shipped copy.

    The sentence is not rewritten for this surface: it is the vault's own
    account of what it did, and telling somebody two different things about one
    outcome would be worse than telling them nothing.
    """
    return DocumentImportResponse(
        destination=ImportDestination.VAULT,
        stored=result.stored,
        vault_status=result.status,
        vault_ref=result.vault_ref,
        tags=list(result.tags),
        retry_after_seconds=result.retry_after_seconds,
        stored_as=result.stored_as,
        vault_pass_running=pass_running,
        message=UPLOAD_MESSAGES[result.status],
    )


def _corpus_response(result: CorpusImportResult) -> DocumentImportResponse:
    """Render a local-corpus answer, leaving the vault fields unset.

    ``null`` rather than absent, and that is the stronger statement: it says
    the vault vocabulary did not apply to this document, rather than that
    nobody filled it in.
    """
    return DocumentImportResponse(
        destination=ImportDestination.CORPUS,
        stored=result.stored,
        corpus_status=result.status,
        fragment_id=result.fragment_id,
        message=CORPUS_IMPORT_MESSAGES[result.status],
    )


def _to_import_response(
    result: DocumentImportResult, *, pass_running: bool = False
) -> DocumentImportResponse:
    """Render whichever of the two answers this import produced.

    Dispatched on the result's own type rather than on a nullable field, so the
    two vocabularies cannot be mixed and there is no fourth case to leave
    unhandled.
    """
    if isinstance(result, VaultImportResult):
        return _vault_response(result, pass_running=pass_running)
    return _corpus_response(result)


def _folder_source(payload: UploadDocumentRequest) -> FolderSource | None:
    """Carry the request's validated folder identity into the service's vocabulary.

    The schema has already required both fields or neither (#3554), so a
    single absent field here means a single-file upload, exactly as before.
    """
    if payload.source_namespace is None or payload.source_relative_path is None:
        return None
    return FolderSource(
        namespace=payload.source_namespace, relative_path=payload.source_relative_path
    )


def _drives_inline(payload: UploadDocumentRequest, result: DocumentImportResult) -> bool:
    """Whether this import drives the vault pass itself, inside its own request.

    Only a stored document sent on its own: a document of an upload run leaves
    the pass to the run's one press of ``/import/complete`` (#3773).
    """
    return payload.upload_run is None and isinstance(result, VaultImportResult) and result.stored


@router.post(
    "/import",
    response_model=DocumentImportResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@limiter.limit(UPLOAD_RATE_LIMIT)
async def import_corpus_document(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    payload: UploadDocumentRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[OnboardingVault, Depends(get_onboarding_vault)],
) -> DocumentImportResponse:
    """Take one document to this account's vault, or answer that it needs one.

    202 for every outcome, including the ones that stored nothing: adepthood
    accepted the request and acted on it, and what became of the document is in
    the body where a client can render a specific sentence rather than infer one
    from a status code. A vault that is missing, unreachable or unable to take
    files is a normal condition of an optional integration. An account with no
    vault at all is answered ``vault_required`` (#3015): a corpus lives in a
    vault, so there is nowhere to keep the document.

    The payload guard runs first, for every caller, so an oversized or
    undecodable document is refused as such whether or not the account has a
    vault. It is the only thing done with the document on the no-vault answer.
    A managed upload whose encoded request exceeds the replay body limit is
    refused with 413 and managed_document_too_large before transmission --
    the one non-202 answer the vault branch gives -- unless the operator has
    suspended vault sends, in which case the suspension wins and the document
    degrades like any other unsent upload (#3618).

    The commit is here rather than in the service because the service commits
    nothing and the caller owns the transaction. The vault ontologization pass
    is driven from here, after that commit, for the same reason: the service
    would have to break that promise to schedule anything. The router is also
    the layer that can tell the two answers apart without asking anything twice:
    the import's result *type* already says whether a vault was reached, so a
    ``vault_required`` answer never consults a vault the account does not have.
    The route starts the pass and does not wait on it (#3994): it submits the
    first rung the import made due and returns, and the vault pass tick carries
    the rest. It stands down inside each stage's own interval and never raises.

    The optional ``X-LLM-API-Key`` is relayed to the vault only for that pass's
    classification call, and only when the vault advertised the key's vendor
    (#3437); the upload itself never carries it.

    A document sent as part of an upload run (``upload_run`` set) drives no pass
    here at all (#3773): it costs one handshake for the run and one upload, and
    the run's single pass is pressed once the run drains, at
    ``POST /import/complete``.
    """
    guard_document_payload(payload.content_base64)
    document = UploadedDocument(
        owner_user_id=user_id,
        filename=payload.filename,
        content_base64=payload.content_base64,
        classification=payload.classification,
        created_at=datetime.now(UTC),
        source=_folder_source(payload),
        run_id=payload.upload_run,
        on_conflict=payload.on_conflict or UploadOnConflict.REPLACE,
    )
    async with hold_account(session, user_id):
        await ensure_account_live(session, user_id)
        try:
            result = await import_document(vault.client, document)
        except ManagedUploadTooLargeError:
            raise payload_too_large("managed_document_too_large") from None
        record_upload_receipt(session, document, result)
        # A staged upload (#4006) is pending, not landed: its row is followed
        # to its job's end, and the receipt is written then.
        record_staged_upload(session, document, result)
        await session.commit()
        if _drives_inline(payload, result):
            with forwarding_provider_key(vault.relay_key):
                await drive_vault_pipeline(
                    session,
                    vault.client,
                    user_id=user_id,
                    trigger=VaultPipelineTrigger.DOCUMENT_IMPORT,
                )
        # Read after the commit and after the pass's first step, from this
        # account's own rows: a Seed run that learns a pass is going slows down
        # rather than fighting it (#3855), and a pass this import started is
        # going when the reply says so (#3994).
        pass_running = isinstance(result, VaultImportResult) and await pipeline_pass_in_flight(
            session, user_id
        )
    return _to_import_response(result, pass_running=pass_running)


def _bundle_response(
    result: BundleImportResult, *, pass_running: bool = False
) -> UploadBundleResponse:
    """Render a bundle's answer: the bundle-level fields, then one row per member.

    A bundle-level status other than ``accepted`` reuses the lone upload's
    sentence for it, and each member's row then carries no status of its own.
    """
    if not isinstance(result, VaultBundleImportResult):
        return UploadBundleResponse(
            destination=ImportDestination.CORPUS,
            corpus_status=result.status,
            message=CORPUS_IMPORT_MESSAGES[result.status],
            members=[],
        )
    answered = result.status is VaultUploadStatus.ACCEPTED
    return UploadBundleResponse(
        destination=ImportDestination.VAULT,
        vault_status=result.status,
        retry_after_seconds=result.retry_after_seconds,
        vault_pass_running=pass_running,
        message=BUNDLE_ANSWERED_MESSAGE if answered else UPLOAD_MESSAGES[result.status],
        members=[
            UploadBundleMemberResponse(
                relative_path=member.relative_path,
                stored=member.stored,
                vault_status=member.status,
                vault_ref=member.vault_ref,
            )
            for member in result.members
        ],
    )


@router.post(
    "/import/bundle",
    response_model=UploadBundleResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@limiter.limit(UPLOAD_RATE_LIMIT)
async def import_corpus_bundle(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    payload: UploadBundleRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[OnboardingVault, Depends(get_onboarding_vault)],
) -> UploadBundleResponse:
    """Take one ZIP of a folder's documents to this account's vault, member by member (#3884).

    Everything ``POST /import`` does around the vault call, it does here, in the
    same order: the payload guard first for every caller, then the account
    barrier, then the call, then one receipt per member the vault settled, all
    in one commit. A managed bundle over the replay ceiling is refused ``413
    managed_document_too_large`` before transmission, unless the operator has
    suspended vault sends, in which case the suspension wins. An account with no
    vault is answered ``vault_required``.

    The backend never opens the ZIP. Each member is addressed by the id a lone
    upload of it would carry, so the vault files it exactly as one, and a
    vault that cannot take bundles is sent nothing and answered
    ``capability_unsupported``, so the device falls back to one file per
    request.

    A bundle is always part of an upload run, so this route drives no pass: the
    run's one pass is pressed at ``POST /import/complete``.
    """
    guard_document_payload(payload.content_base64)
    bundle = BundledDocuments(
        owner_user_id=user_id,
        content_base64=payload.content_base64,
        classification=payload.classification,
        created_at=datetime.now(UTC),
        namespace=payload.source_namespace,
        relative_paths=tuple(payload.members),
        run_id=payload.upload_run,
    )
    async with hold_account(session, user_id):
        await ensure_account_live(session, user_id)
        try:
            result = await import_bundle(vault.client, bundle)
        except ManagedUploadTooLargeError:
            raise payload_too_large("managed_document_too_large") from None
        record_bundle_receipts(session, bundle, result)
        await session.commit()
        pass_running = isinstance(
            result, VaultBundleImportResult
        ) and await pipeline_pass_in_flight(session, user_id)
    return _bundle_response(result, pass_running=pass_running)


def _bulk_run_response(run: VaultBulkImportRun | None) -> BulkImportRunResponse | None:
    """Project a bulk run row onto its DTO: the batch, the closed vocabulary, instants."""
    if run is None:
        return None
    return BulkImportRunResponse(
        batch_id=run.batch_id,
        state=BulkImportRunState(run.state),
        stop_reason=None if run.stop_reason is None else BulkImportStopReason(run.stop_reason),
        landed=run.landed,
        pass_settled=run.pass_settled,
        started_at=ensure_aware(run.started_at),
        finished_at=None if run.finished_at is None else ensure_aware(run.finished_at),
    )


@router.post(
    "/import/complete",
    response_model=BulkImportCompleteResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@limiter.limit(CONSENT_RATE_LIMIT, key_func=per_user_rate_limit_key)
async def complete_corpus_import(
    request: Request,  # noqa: ARG001 — consumed by @limiter.limit decorator
    payload: BulkImportCompleteRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    vault: Annotated[PressVault, Depends(get_press_vault)],
) -> BulkImportCompleteResponse:
    """Weave a drained bulk upload into the vault's ontology, once, in the background.

    The client presses this when its upload queue drains with at least one
    document landed, naming the run's ``upload_run`` id as ``batch_id``. The run
    is recorded and the request returns a 202 with it; a background driver
    (:mod:`services.vault_bulk_import_run`) hands one full ``bulk_import`` pass
    to the durable pipeline -- classification (with Creek's Praxis pages), then
    embeddings, eddies and threads, past every stage's window -- and
    then starts or joins the corpus sweep.

    Pressing again joins the batch's run, so the press is idempotent; a
    different batch pressed while one runs is queued behind it, so at most one
    runs per account, across workers. ``batch_id`` names no row: the lookup is
    scoped to the caller's own account, so there is no other account's run to
    reach. A vault that cannot be reached is a ``stopped`` run, not an error.

    The optional ``X-LLM-API-Key`` is the owner's own key, sent only when they
    agreed to it for this upload (#3815). A press that starts the run spends it
    here, inside this request: the classification job is admitted with it and
    only the job's id is recorded. It never rides into the background (#3437),
    is never retained, and is never on the run's row or in a log; the driver
    that follows only polls. Creek takes a key on classification only today --
    the linkers join once it advertises keyed links
    (Geoffe-Ga/Creek-Vault#2154). An over-long header is a 422, as on the
    reading routes. Rate-limited per account at
    :data:`schemas.corpus.CONSENT_RATE_LIMIT`, because each press may cost a
    whole clustering pass.
    """
    press = BulkImportPress(
        user_id=user_id,
        batch_id=payload.batch_id,
        landed=payload.landed,
        relay_key=vault.relay_key,
    )
    run = await start_or_join_bulk_import(session, press, vault.client)
    return BulkImportCompleteResponse(run=_bulk_run_response(run))


@router.get("/import/complete/{batch_id}", response_model=BulkImportCompleteResponse)
async def get_corpus_import_completion(
    batch_id: Annotated[
        str,
        Path(
            min_length=MIN_UPLOAD_RUN_LENGTH,
            max_length=MAX_UPLOAD_RUN_LENGTH,
            pattern=UPLOAD_RUN_PATTERN,
        ),
    ],
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> BulkImportCompleteResponse:
    """Report one batch's vault pass, as the client polls it while it settles.

    Never a 404: a batch this account never pressed -- including one another
    account minted -- answers ``run: null``, the most common answer before the
    press lands rather than a missing resource. One indexed read, no commit, no
    provider call, so unrated like ``GET /sweep``.
    """
    run = await find_bulk_import_run(session, user_id, batch_id)
    await session.commit()
    return BulkImportCompleteResponse(run=_bulk_run_response(run))


@router.get("/import/notices", response_model=BulkImportNoticeListResponse)
async def list_corpus_import_notices(
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> BulkImportNoticeListResponse:
    """The notices finished upload runs left for this account, not yet set aside (#3878).

    A run leaves one when it ends, whether or not any app was open, so the
    writer who closed the app after uploading learns here that the Corpus has
    worked through what they sent, or stopped short. Counts and dates only.
    One indexed read, no commit, no provider call, so unrated like the poll.
    """
    notices = await waiting_notices(session, user_id)
    await session.commit()
    return BulkImportNoticeListResponse(
        notices=[
            BulkImportNoticeResponse(
                batch_id=notice.batch_id,
                outcome=notice.outcome,
                landed=notice.landed,
                sent_at=notice.sent_at,
                finished_at=notice.finished_at,
            )
            for notice in notices
        ]
    )


@router.post("/import/notices/dismiss", status_code=status.HTTP_204_NO_CONTENT)
async def dismiss_corpus_import_notices(
    payload: BulkImportNoticeDismissRequest,
    user_id: Annotated[int, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> None:
    """Set aside this account's import notices left at or before ``through`` (#3878).

    The writer sets aside what Prompts showed them, so a run that ended after
    the screen read its list keeps its notice. Scoped to the caller's account
    alone and naming no notice by id, so it cannot reach another account's. A
    repeat, or a dismissal with nothing waiting, is the same ``204``.
    """
    await dismiss_notices(session, user_id, payload.through)
    await session.commit()
