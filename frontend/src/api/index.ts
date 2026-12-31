import { z } from 'zod';

import { DirectVendorError, readImageDirect } from './byokDirect';
import { flattenGoalCompletions } from './flattenGoalCompletions';
import { habitStorySchema, type ApiHabitStory } from './habitStorySchema';
import { isDeviceKnownOffline, setNetworkOnlineGetter } from './networkSignal';
import { progressOverviewSchema, type ApiProgressOverview } from './progressOverviewSchema';
import {
  apiGoalGroupSchema,
  accountDeletionReceiptSchema,
  journalErasureReceiptSchema,
  dataExportArchiveSchema,
  authResponseSchema,
  contentItemSchema,
  corpusConsentListSchema,
  corpusConsentSchema,
  corpusInvitationSchema,
  bulkImportCompleteSchema,
  bulkImportNoticeListSchema,
  corpusSweepEstimateSchema,
  corpusSweepSchema,
  acceptSuggestionResultSchema,
  completionSuggestionListResponseSchema,
  completionDetectionResponseSchema,
  completionSuggestionSchema,
  checkInResultSchema,
  depthPreferencesSchema,
  frequencyResponseSchema,
  habitWithGoalsSchema,
  invitationSchema,
  isTier,
  journalListResponseSchema,
  mettaReturnStateSchema,
  releasedHabitSchema,
  returnArcSchema,
  loginAuthResponseSchema,
  pageSchema,
  passwordResetAcceptedSchema,
  practiceItemSchema,
  practiceRecipeSchema,
  practiceSessionResponseSchema,
  practiceTagSchema,
  programCalendarSchema,
  stageCorrespondenceSchema,
  promotedQuoteListResponseSchema,
  promotedQuoteSchema,
  promptListResponseSchema,
  reflectionCurrentResponseSchema,
  reflectionDueResponseSchema,
  reflectionSourcesResponseSchema,
  resonanceResponseSchema,
  essayResponseSchema,
  botmasonUsageSchema,
  vaultKeyVendorsSchema,
  stageIntroSchema,
  nextUnreadSchema,
  userPracticeSchema,
  stageProgressRecordSchema,
  stagePromptsResponseSchema,
  stageSchema,
  timezoneReadSchema,
  transcribePageSchema,
  uiFlagsSchema,
  vaultConnectionResponseSchema,
  vaultReachabilityResponseSchema,
  vaultPipelineSchema,
  vaultPraxisDetailSchema,
  vaultPraxisListSchema,
  vaultPipelineRunResponseSchema,
  vaultPipelineStageRunResponseSchema,
  connectedAgentSchema,
  vaultActivationResponseSchema,
  documentImportSchema,
  uploadBundleSchema,
  voiceDraftListSchema,
  voiceReadinessSchema,
  wheelBalanceSchema,
  feedbackReceiptSchema,
  type AccountDeletionReceiptT,
  type CopyLocationT,
  type NextUnreadT,
  type JournalErasureReceiptT,
  type DataExportArchiveT,
  type AcceptSuggestionResultT,
  type CareKindT,
  type BotmasonUsageT,
  type VaultKeyVendorsT,
  type CareResourceT,
  type CareResponseT,
  type CompletionSuggestionT,
  type ContractionReflectionT,
  type ContractionVariantT,
  type CorpusConsentListT,
  type CorpusConsentT,
  type CorpusInvitationT,
  type BulkImportCompleteT,
  type BulkImportNoticeListT,
  type BulkImportNoticeT,
  type CorpusSortRunT,
  type CorpusSweepEstimateT,
  type CorpusSweepT,
  type VoiceDraftT,
  type MarginaliaSourceT,
  type PassProvenanceT,
  type PastNoteT,
  type VoiceDraftListT,
  type VoiceReadinessT,
  type CompletionTargetTypeT,
  type DepthPreferencesT,
  type UiFlagsT,
  type InvitationT,
  type journalTagSchema,
  type MettaReturnStateT,
  type Page,
  type ReleasedHabitT,
  type ReturnArcT,
  type ReturnWeekT,
  type PasswordResetAcceptedT,
  type ProgramCalendarT,
  type StageCorrespondenceT,
  type StagePromptsResponseT,
  type PromotedQuoteListItemT,
  type PromotedQuoteListResponseT,
  type PromotedQuoteSourceKindT,
  type PromotedQuoteT,
  type PromotionStatusFilterT,
  type PromotedQuoteSummaryT,
  type ReflectionAnchorStatusT,
  type ReflectionCurrentScopeT,
  type ReflectionDueT,
  type ReflectionLevelT,
  type ReflectionSourceItemT,
  type ReadingQuoteItemT,
  type RelatedEddyT,
  type RelatedThreadT,
  type LetterRelatedT,
  type RelatedPraxisKindT,
  type RelatedPraxisStatusT,
  type RelatedPraxisT,
  type StageProgressRecordT,
  type SuggestionStatusT,
  type Tier,
  type TimezoneReadT,
  type TranscribePageT,
  type VaultConnectionT,
  type VaultReachabilityT,
  type VaultPipelineT,
  type VaultPraxisDetailT,
  type VaultPraxisListT,
  type VaultPraxisPageT,
  type VaultPipelineRunT,
  type VaultPipelineStageRunT,
  type UploadReceiptT,
  type StageRunT,
  type VaultFolderT,
  type VaultDocumentT,
  type ConnectedAgentT,
  accessLogResponseSchema,
  type AccessLogT,
  operatorGrantSchema,
  type OperatorGrantT,
  agentActivityResponseSchema,
  type AgentActivityT,
  type VaultActivationT,
  type DocumentImportT,
  type UploadBundleT,
  type WheelBalanceT,
  adminCapabilitiesSchema,
  feedbackIssueDraftSchema,
  feedbackTriageDetailSchema,
  feedbackTriageSummarySchema,
  type AdminCapabilitiesT,
  type FeedbackIssueDraftT,
  type FeedbackStatusT,
  type FeedbackTriageDetailT,
  type FeedbackTriageSummaryT,
  workshopLinkStatusSchema,
  type WorkshopLinkStatusT,
  workshopSignInStatusSchema,
  type WorkshopSignInStatusT,
} from './schemas';
import {
  beginAuthSession,
  captureAuthScope,
  captureAnonymousScope,
  captureSessionToken,
  installSessionTokenGetter,
  isAuthScopeCurrent,
} from './sessionToken';
import { createTokenRotation, type RecoveryMode } from './tokenRotation';
import { classifyTranscription } from './transcriptionContract';

import { API_BASE_URL, KEYLESS_PAGE_READ_REACHES_SERVER } from '@/config';
import type { Habit as LocalHabit, HabitGoalSetup } from '@/features/Habits/Habits.types';
import { aiAccessRevoked } from '@/features/Journal/aiAccessRevoked';
import { type VaultKeyVendor, vaultKeyVendorFor } from '@/features/Journal/vaultKeyCopy';
import type { ModeConfig } from '@/features/Practice/engine/types';
import {
  diagnosticRoute,
  reportDiagnostic,
  safeDiagnosticRequestId,
} from '@/observability/diagnostics';
import { DEFAULT_TIMEZONE, dayKeyToInstant } from '@/utils/dateUtils';

export type { Page } from './schemas';

// ---------------------------------------------------------------------------
// Timeouts, retries, and transient-error classification
// (BUG-FRONTEND-INFRA-001 + BUG-FRONTEND-INFRA-007)
// ---------------------------------------------------------------------------

/** Default per-request timeout. Tuned long enough to cover slow 3G + warm-up. */
export const FETCH_TIMEOUT_MS = 30_000;

/** Maximum retry attempts **after** the initial request. */
const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 2_000;

/** HTTP statuses worth retrying — every transient class except 401. */
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Methods safe to retry without a caller-supplied idempotency key. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);

/**
 * Every request header this client puts on the wire, stated once.
 *
 * A cross-origin browser may only send a header the server named in its CORS
 * `allow_headers`; one it did not name is refused at the preflight, before the
 * request exists — no status, no server log, and a bare `TypeError` here. So
 * this list and the backend's `ALLOWED_HEADERS` are two halves of one
 * agreement, and `requestHeaderVocabularyDrift` reads the Python to hold them
 * together: a header added here alone fails that guard instead of failing in
 * someone's browser.
 *
 * Everything below derives its header name from this object rather than
 * repeating a string, so an entry cannot be dropped without breaking the code
 * that uses it.
 */
export const REQUEST_HEADER_VOCABULARY = {
  /** Bearer JWT, on every authenticated call. */
  authorization: 'Authorization',
  /** Set whenever a request carries a JSON body. */
  contentType: 'Content-Type',
  /** Bring-your-own-key for the LLM endpoints. */
  llmApiKey: 'X-LLM-API-Key', // pragma: allowlist secret
  /** Idempotency key, IETF draft spelling — what every call site here sends. */
  idempotencyKey: 'Idempotency-Key',
  /** The same key under the spelling the energy plan endpoint declares. */
  energyIdempotencyKey: 'X-Idempotency-Key',
} as const;

/**
 * The header names that make a mutation retry-eligible, lower-cased for the
 * case-insensitive comparison a caller's arbitrary spelling requires.
 */
const IDEMPOTENCY_HEADERS = new Set(
  [REQUEST_HEADER_VOCABULARY.idempotencyKey, REQUEST_HEADER_VOCABULARY.energyIdempotencyKey].map(
    (header) => header.toLowerCase(),
  ),
);

export class ApiError extends Error {
  status: number;
  detail: string;
  /**
   * The server's correlation id for this failure, when it sent one.
   *
   * A sanitised 500 deliberately says nothing about what broke — the body is
   * `{error, request_id}` and the traceback stays in the server log. The id is
   * the only thing that links the two, so a user who reports "it broke" can be
   * asked for a reference instead of a screenshot. `null` for a failure that
   * carried no id, which includes every request that never reached the server.
   */
  requestId: string | null;
  /**
   * The whole seconds a 429's ``Retry-After`` asked the client to wait, when it
   * sent a readable one; ``null`` otherwise, including for every other status.
   * The backend sends it on every rate-limit refusal and exposes it to
   * cross-origin browsers, so a caller that waits can wait exactly this long.
   */
  retryAfterSeconds: number | null;

  constructor(
    status: number,
    detail: string,
    requestId: string | null = null,
    retryAfterSeconds: number | null = null,
  ) {
    super(`Request failed with status ${status}: ${detail}`);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Raised when the HTTP response JSON does not conform to its Zod schema
 * (BUG-FRONTEND-INFRA-024). The caller sees a typed error they can surface
 * as "Something changed on the server — please update the app"; the console
 * logs the full Zod issue list so we can triage the mismatch.
 */
export class ApiValidationError extends Error {
  status: number;
  issues: z.ZodIssue[];
  path: string;

  constructor(path: string, status: number, issues: z.ZodIssue[]) {
    super(`Response validation failed for ${path}: ${issues.length} issue(s)`);
    this.name = 'ApiValidationError';
    this.status = status;
    this.issues = issues;
    this.path = path;
  }
}

/** Raised when a fetch times out before any response is received. */
export class ApiTimeoutError extends Error {
  constructor(path: string, timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms: ${path}`);
    this.name = 'ApiTimeoutError';
  }
}

/** Transcribed-text result envelope, re-exported for callers of `journal.transcribePage`. */
export type { TranscribePageT } from './schemas';

/** Document-import outcome, re-exported for callers of `corpus.importDocument`. */
export type {
  VaultBundleMemberStatusT,
  CorpusImportStatusT,
  DocumentImportT,
  ImportDestinationT,
  UploadBundleMemberT,
  UploadBundleT,
  VaultUploadStatusT,
} from './schemas';

/** Image encodings the transcription endpoint accepts (mirrors the backend allowlist). */
export type MediaType = 'image/jpeg' | 'image/png' | 'image/webp';

/** One page to read, and the declared tier of the entry it belongs to (#3059 AC15). */
export interface TranscribePageInput {
  imageBase64: string;
  mediaType: MediaType;
  /** Judged by the server before anything else: only `personal` and `public` are read. */
  classification: JournalClassification;
}

/**
 * The stable, UI-facing failure taxonomy for photographed-text transcription. Every
 * server / transport error is collapsed into one of these so callers branch on
 * a small closed set instead of raw HTTP status + detail strings.
 */
export type TranscriptionErrorKind =
  | 'ai_access_revoked'
  | 'invalid_image'
  | 'image_too_large'
  // The server read the image but got nothing usable back: no text in it, or
  // the model declined. Neither is billed, and a fresh shot is the next move.
  | 'no_text_found'
  | 'transcription_refused'
  // The server will not read a page of the tier it was told (#3059 AC15): any
  // tier but `personal` or `public`. Defence in depth behind the capture
  // screen's own Intimate gate (#1882), and terminal -- the same page declared
  // the same way is refused the same way, so typing it is the way forward.
  | 'tier_refused'
  | 'wallet_exhausted'
  // No personal key, on a server with nothing credits could buy (#3096): only a
  // key of the writer's own can read the page, so it is terminal until one is added.
  | 'key_required'
  // A spent *provider* balance on the writer's own key, which `wallet_exhausted`
  // (our own monthly metering) is not: its remedy is topping up that key's
  // account, not the next monthly reset. The server's own key never pays for a
  // page (ADR 0009 phase (a), #3067), so there is no server-balance sibling.
  | 'credit_exhausted'
  | 'rate_limited'
  | 'provider_error'
  | 'network'
  | 'timeout'
  | 'unknown';

/**
 * How long the server lets the app provider take over one page, every retry and
 * backoff included: the backend's `TRANSCRIPTION_PROVIDER_DEADLINE_SECONDS` in
 * `routers/transcription.py` (#3920). Mirrored here so
 * {@link TRANSCRIBE_TIMEOUT_MS} can be held above it; a backend test pins the
 * mirror.
 */
export const TRANSCRIBE_PROVIDER_DEADLINE_MS = 45_000;

/**
 * The server's own work around the provider call on a page: auth, the rate
 * limits, decoding and checking the image, and the charge and its settlement.
 */
export const TRANSCRIBE_SERVER_MARGIN_MS = 15_000;

/**
 * Transcription timeout: 60s, double {@link FETCH_TIMEOUT_MS}. Vision models
 * are markedly slower than text completions, and the server may spend its whole
 * provider budget on one page, so the phone waits past that budget plus its
 * margin and sees the server's answer or its refusal, never a bare timeout
 * while the server is still reading (#3920).
 */
export const TRANSCRIBE_TIMEOUT_MS = TRANSCRIBE_PROVIDER_DEADLINE_MS + TRANSCRIBE_SERVER_MARGIN_MS;

/**
 * How long a journal save lets the app provider classify the entry, every retry
 * included: the backend's `PROVIDER_CLASSIFICATION_DEADLINE_SECONDS` in
 * `services/frequency_classification.py` (#3920). Mirrored here so
 * {@link JOURNAL_SAVE_TIMEOUT_MS} can be held above it; a backend test pins the
 * mirror.
 */
export const PROVIDER_CLASSIFICATION_DEADLINE_MS = 15_000;

/**
 * The save's own work around its classification: auth, the write, the account
 * barrier and the vault's short foreground replication.
 */
export const JOURNAL_SAVE_SERVER_MARGIN_MS = 15_000;

/**
 * Journal save (create, edit) timeout: the classification budget plus the
 * margin, so the phone never gives up on a save the server is still
 * classifying (#3920).
 */
export const JOURNAL_SAVE_TIMEOUT_MS =
  PROVIDER_CLASSIFICATION_DEADLINE_MS + JOURNAL_SAVE_SERVER_MARGIN_MS;

/**
 * How long the server lets the vault take over one reflection or one letter:
 * the backend's `_VAULT_TOTAL_DEADLINE_SECONDS`, which `_REFLECTION_CALL` and
 * `_LETTER_CALL` in `services/creek_vault_client.py` both name (#3493).
 * Mirrored here so {@link REFLECTION_TIMEOUT_MS} can be held above it. A
 * backend test pins the mirror to both calls' deadline (#3871).
 */
export const VAULT_REFLECTION_DEADLINE_MS = 30_000;

/**
 * How long the server lets the vault take over Your Corpus's status and praxis
 * reads: the deadline `_PIPELINE_STATUS_CALLS` and `_PRAXIS_CALL` in
 * `services/creek_vault_departures.py` name (#4209). Mirrored so
 * {@link VAULT_READ_TIMEOUT_MS} can be held above it; a backend test pins it.
 */
export const VAULT_READ_DEADLINE_MS = 30_000;

/**
 * How long the server lets the app provider take over one reflection or one
 * letter when the writer has no vault: the backend's
 * `PROVIDER_PASS_DEADLINE_SECONDS` in `services/marginalia.py`, one budget for
 * every dial and retry of the pass (#3916). Mirrored here so
 * {@link REFLECTION_TIMEOUT_MS} can be held above it; a backend test pins the
 * mirror.
 */
export const PROVIDER_REFLECTION_DEADLINE_MS = 30_000;

/**
 * The server's own work around the vault or provider call on a reflection or a letter:
 * auth, the account barrier, the capability handshake before it, and the
 * persistence and charge after it.
 */
export const REFLECTION_SERVER_MARGIN_MS = 15_000;

/**
 * Reflection and letter timeout: 45 s. At the 30 s default the phone gave up
 * at the same moment the server's vault deadline fell, so a slow reading on a
 * cold vault ended in "took too long" while the server could still deliver it
 * (#3871). Waiting past the server's whole budget means the answer, or the
 * server's own refusal, is what the writer sees. The phone does not know which
 * path a writer is on, so it waits past the longer of the two (#3916).
 */
export const REFLECTION_TIMEOUT_MS =
  Math.max(VAULT_REFLECTION_DEADLINE_MS, PROVIDER_REFLECTION_DEADLINE_MS) +
  REFLECTION_SERVER_MARGIN_MS;

/**
 * Your Corpus's read timeout: past the server's own deadline for the vault, by
 * the same margin a reflection keeps, so what the page hears is the server's
 * answer and not its own impatience (#4209).
 */
export const VAULT_READ_TIMEOUT_MS = VAULT_READ_DEADLINE_MS + REFLECTION_SERVER_MARGIN_MS;

/**
 * Completion-check timeout. `POST /journal/{id}/suggestions/detect` asks the
 * app provider through the same pass budget as a reflection
 * ({@link PROVIDER_REFLECTION_DEADLINE_MS}), or the writer's own vault for as
 * long as a letter ({@link VAULT_REFLECTION_DEADLINE_MS}, #4159). The phone
 * does not know which, so it waits past the longer plus the same margin rather
 * than the 30 s default, which the server could outlast (#3920).
 */
export const DETECTION_TIMEOUT_MS =
  Math.max(VAULT_REFLECTION_DEADLINE_MS, PROVIDER_REFLECTION_DEADLINE_MS) +
  REFLECTION_SERVER_MARGIN_MS;

/**
 * Typed failure for {@link journal.transcribePage}. PRIVACY: the message is a
 * static per-`kind` string and never interpolates the base64 image payload or
 * the request body, so it is safe to log or surface. The originating error is
 * preserved on `cause` for diagnostics.
 */
export class TranscriptionError extends Error {
  kind: TranscriptionErrorKind;
  status: number | null;

  constructor(kind: TranscriptionErrorKind, status: number | null, cause?: unknown) {
    // Only forward `cause` when present: passing `{ cause: undefined }` would
    // stamp an explicit `undefined` cause instead of leaving it unset.
    super(`transcription failed: ${kind}`, cause === undefined ? undefined : { cause });
    this.name = 'TranscriptionError';
    this.kind = kind;
    this.status = status;
  }
}

/**
 * The stable, UI-facing failure taxonomy for handing over a document. A vault
 * that is missing, out of date or degraded is NOT in here, and neither is a
 * corpus that declined the document: those are 202 outcomes the caller renders
 * from {@link DocumentImportT}. Only a request that never produced an outcome
 * lands here.
 */
export type DocumentUploadErrorKind =
  | 'too_large'
  | 'managed_too_large'
  | 'invalid_document'
  | 'rate_limited'
  | 'network'
  | 'timeout'
  | 'unknown';

/**
 * How long the server waits for the vault to ingest one upload: the backend's
 * `_UPLOAD_DEADLINE_SECONDS` in `services/creek_vault_client.py` (#3858). A
 * split export part on a throttled vault takes minutes. Mirrored here so the
 * request timeout below can be held above it. A backend test pins the two to
 * the same value.
 */
export const VAULT_UPLOAD_DEADLINE_MS = 300_000;

/**
 * Upload timeout: six minutes. It sits above {@link VAULT_UPLOAD_DEADLINE_MS}
 * with a minute to spare for the server's own work: the capability probe
 * before the upload (at most 30 s) and the receipt it writes after. A timeout
 * below the server's wait would abandon an upload the vault is still ingesting.
 * That was the case at 120 s. The run would then settle the part as
 * `unconfirmed`, even though the server was about to hear that it landed.
 */
export const UPLOAD_DOCUMENT_TIMEOUT_MS = 360_000;

/**
 * Typed failure for {@link corpus.importDocument}. PRIVACY: the message is a
 * static per-`kind` string and never interpolates the base64 document or the
 * filename, so it is safe to log or surface. The originating error is preserved
 * on `cause` for diagnostics.
 */
export class DocumentUploadError extends Error {
  kind: DocumentUploadErrorKind;
  status: number | null;
  /** For a `rate_limited` refusal, the server's `Retry-After` in seconds when it named one. */
  retryAfterSeconds: number | null;

  constructor(
    kind: DocumentUploadErrorKind,
    status: number | null,
    cause?: unknown,
    retryAfterSeconds: number | null = null,
  ) {
    super(`document upload failed: ${kind}`, cause === undefined ? undefined : { cause });
    this.name = 'DocumentUploadError';
    this.kind = kind;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// The device connectivity signal lives in ``./networkSignal`` so the error-copy
// layer can read it without importing this client (#2661); re-exported here
// because ``@/api`` is where the app has always registered it.
export { isDeviceKnownOffline, setNetworkOnlineGetter };

export { captureSessionToken };

/**
 * Reason a 401 surfaced.  Threaded through the unauthorized callback so
 * the AuthContext can distinguish:
 *
 *  - ``'session_expired'`` — the request carried a session token that the
 *    server rejected (token expired or invalidated).  Re-auth required.
 *  - ``'invalid_token'`` — the request carried a token that the server
 *    deems malformed/forged (``Bearer`` prefix issue, signature failure).
 *    Treat as a hard logout — the stored token is unusable.
 *  - ``'not_authenticated'`` — the request carried no token but hit a
 *    protected endpoint.  This is NOT a session expiration; it just means
 *    an anonymous caller poked an authed surface.  The auth context
 *    should NOT show a "session expired" banner — there was no session.
 *
 * BUG-API-018: previously every 401 collapsed into the single
 * "session expired" path, so an anonymous request that hit a protected
 * endpoint, or a login attempt with the wrong password, both displayed
 * the misleading "Your session has expired" banner.  The reason is now
 * forwarded so the UI can branch.
 */
export type UnauthorizedReason = 'session_expired' | 'invalid_token' | 'not_authenticated';

let onUnauthorizedCallback: ((reason: UnauthorizedReason) => void) | null = null;
/**
 * Callback invoked when the API layer refreshes the JWT.
 *
 * Receives the new token, the server's record of `User.timezone`, and the
 * token the refresh was issued FOR (the third arg). The auth context uses
 * the timezone to keep `userTimezone` in sync without a follow-up
 * `GET /users/me`, and the prior token to identity-guard the write so a
 * stale refresh cannot clobber a fresher session. The timezone is
 * `string | undefined` because legacy API builds may omit it; consumers
 * should fall back to `'UTC'`.
 */
let onTokenRefreshedCallback:
  ((token: string, timezone: string | undefined, expectedPriorToken: string) => void) | null = null;
let llmApiKeyGetter: (() => string | null) | null = null;
let llmApiKeyReset: (() => void) | null = null;

/** Header used to forward a user-provided LLM API key (BYOK, issue #185). */
export const LLM_API_KEY_HEADER = REQUEST_HEADER_VOCABULARY.llmApiKey;

/**
 * Canonical header name for client-supplied idempotency keys (BUG-API-008),
 * matching the IETF draft (``draft-ietf-httpapi-idempotency-key-header``).
 *
 * There is no dedupe middleware behind it: the header is honoured per-route by
 * the routes that opted in (``POST /practice-sessions/``, ``POST
 * /goal_completions/``, ``POST /feedback/``, ``POST /journal/`` and ``POST
 * /prompts/{week}/respond``, plus the energy router's ``X-Idempotency-Key``),
 * so sending it elsewhere is inert server-side. Client-side its effect is
 * universal — ``hasIdempotencyHeader`` reads it to make a mutation
 * retry-eligible, so a keyed POST is repeated on a transient failure. Send it
 * only to a route that honours it: a keyed POST to one that does not would be
 * retried into a duplicate.
 */
export const IDEMPOTENCY_KEY_HEADER = REQUEST_HEADER_VOCABULARY.idempotencyKey;

/**
 * Build a deterministic idempotency key for a mutation (BUG-API-008).
 *
 * The shape ``intent[:part]*`` is intentional: a key derived from the
 * user's INTENT (e.g. ``accept-suggestion:42``) is stable across the built-in
 * retry loop and across replay. A repeatable state transition can derive its
 * parts from domain identity; an accumulating action must instead mint one UUID
 * when the act begins and persist that SAME value through every attempt. A UUID
 * regenerated inside the request call would defeat dedup and is forbidden.
 *
 * Callers pass the result via ``headers: { [IDEMPOTENCY_KEY_HEADER]: ... }``
 * on POST/PUT/PATCH; the existing ``hasIdempotencyHeader`` check then
 * promotes the request into the retry-eligible set automatically.
 */
export function idempotencyKey(intent: string, ...parts: (string | number)[]): string {
  if (!intent) {
    throw new Error('idempotencyKey: intent must be non-empty');
  }
  return parts.length === 0 ? intent : `${intent}:${parts.join(':')}`;
}

/**
 * Install (or clear) the session token getter. Installing one means a new
 * session owner, so every remembered rotation is forgotten first: a rotation
 * learned under one owner must never forward another owner's requests (#3034).
 */
export function setTokenGetter(getter: (() => string | null) | null) {
  rotation.reset();
  installSessionTokenGetter(getter);
}

export function setOnUnauthorized(callback: ((reason: UnauthorizedReason) => void) | null) {
  onUnauthorizedCallback = callback;
}

export function setOnTokenRefreshed(
  callback:
    ((token: string, timezone: string | undefined, expectedPriorToken: string) => void) | null,
) {
  onTokenRefreshedCallback = callback;
}

/**
 * Register a getter for the user-owned LLM API key. When registered and
 * non-null, the key is attached to supported model-powered requests via the
 * ``X-LLM-API-Key`` header. The getter is polled per-request so rotations
 * take effect without reconfiguring the HTTP client.
 */
export function setLlmApiKeyGetter(getter: (() => string | null) | null) {
  llmApiKeyGetter = getter;
}

/**
 * Register the reset hook that ApiKeyProvider uses to drop its in-memory LLM
 * key. Session teardown calls {@link resetLlmApiKey}, which invokes this hook
 * so a logged-out user's key can never ride the ``X-LLM-API-Key`` header into
 * the next user's requests on a shared device.
 */
export function setLlmApiKeyReset(reset: (() => void) | null) {
  llmApiKeyReset = reset;
}

/**
 * Invoke the registered reset hook on session teardown, clearing the in-memory
 * LLM key so it cannot leak across users via the ``X-LLM-API-Key`` header. A
 * no-op when no provider has registered a reset.
 */
export function resetLlmApiKey(): void {
  forgetVaultKeyVendors();
  llmApiKeyReset?.();
}

/**
 * Forget the vault's last vendor answer, and any read still in flight, so the
 * next save asks the vault it now has (#3484). Called on session teardown and
 * whenever the account's vault binding changes -- a disconnect, a replacement,
 * a managed activation -- because the old vault's answer says nothing about
 * where the key should go now: after a disconnect it would keep sending a key
 * nobody writes with.
 */
function forgetVaultKeyVendors(): void {
  vaultKeyVendors = null;
  vaultKeyVendorsAt = 0;
  vaultKeyRead = null;
  vaultKeyEpoch += 1;
}

/**
 * Send a request that changes the account's vault binding, forgetting the
 * vendor answer once it settles -- also when its answer was lost, because the
 * server may have changed the binding all the same.
 */
function changingVaultBinding<T>(send: Promise<T>): Promise<T> {
  return send.finally(forgetVaultKeyVendors);
}

/**
 * The vendors whose writer key this account's vault said, on its last vendor
 * read, that it writes with (#3437); ``null`` until it has been asked. Cleared
 * with the key on session teardown, so one account's answer never decides
 * where another's key goes.
 */
let vaultKeyVendors: readonly VaultKeyVendor[] | null = null;
/** When {@link vaultKeyVendors} was answered (``Date.now()``), so a save can tell it is stale. */
let vaultKeyVendorsAt = 0;
/** The vendor read a save is waiting on, shared so concurrent saves ask once. */
let vaultKeyRead: Promise<readonly VaultKeyVendor[] | null> | null = null;
/** Bumped on teardown, so a read in flight across it cannot refill the cache. */
let vaultKeyEpoch = 0;

/**
 * How long a journal save waits for a vendor answer it does not have yet
 * before it goes without the key. Short, because the writing is what matters:
 * a slower answer still lands in the cache for the next save.
 */
export const SAVE_KEY_DISCOVERY_WAIT_MS = 1_500;
/**
 * How long journal saves trust a vendor answer. A Vault upgrade can start
 * accepting a vendor, and an answer kept for the whole session would hold every
 * later save keyless (#3550 follow-up).
 */
export const VAULT_KEY_VENDORS_TTL_MS = 5 * 60_000;

/**
 * Ask the server which vendors' writer keys this account's vault would write
 * with (#3437). Its own read, apart from the usage snapshot, because answering
 * it means the server asks the vault; an app-provider account is answered
 * empty without that.
 */
export const vaultRequestKeys = {
  async get(token?: string): Promise<readonly VaultKeyVendor[]> {
    const epoch = vaultKeyEpoch;
    const answer = await request<VaultKeyVendorsT>('/user/vault-key-vendors', {
      token,
      schema: vaultKeyVendorsSchema as unknown as z.ZodType<VaultKeyVendorsT>,
    });
    if (epoch === vaultKeyEpoch) {
      vaultKeyVendors = answer.vendors;
      vaultKeyVendorsAt = Date.now();
    }
    return answer.vendors;
  },
};

/**
 * The encrypted copy of the writer's key that Adepthood keeps so their managed
 * vault can sort new writing after the request that carried it (R1-1, ADR 0009
 * amendment 2026-11-01). The device never reads or sends it here: its one
 * operation is deletion, called the moment the writer removes or replaces the
 * key, so a key taken back is never spent again in the background.
 */
export const vaultClassificationKey = {
  /** Delete the caller's stored copy. Idempotent: a 204 whether one was kept or not. */
  forget(token?: string): Promise<void> {
    return request<void>('/user/vault-classification-key', { method: 'DELETE', token });
  },
};

/** A request's optional writer-key header. */
type KeyHeaders = Record<string, string> | undefined;

/**
 * The key header for a request that hands the vault new writing -- a journal
 * save or edit, or a document import -- whose onboarding classification a
 * managed vault runs with the writer's own key (#3437). Attached only when the
 * stored key's vendor is one of ``vendors``, the vault's own answer, so the key
 * travels only when a feature uses it; every other request carries no key at
 * all. Callers obtain ``vendors`` first: a journal save through
 * {@link journalKeyHeaders}, an upload through {@link documentKeyVendors}.
 */
function onboardingKeyHeaders(vendors: readonly VaultKeyVendor[]): KeyHeaders {
  const key = llmApiKeyGetter?.() ?? null;
  const vendor = vaultKeyVendorFor(key);
  if (key === null || vendor === null) return undefined;
  return vendors.includes(vendor) ? { [LLM_API_KEY_HEADER]: key } : undefined;
}

/** One shared vendor read; a failed read answers ``null`` so no older answer is reused. */
function readVaultKeyVendors(token?: string): Promise<readonly VaultKeyVendor[] | null> {
  if (vaultKeyRead === null) {
    const read = vaultRequestKeys.get(token).catch(() => null);
    vaultKeyRead = read;
    void read.finally(() => {
      if (vaultKeyRead === read) vaultKeyRead = null;
    });
  }
  return vaultKeyRead;
}

/** ``promise``'s answer, or ``null`` once ``ms`` have passed without one. */
function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

/** Why a save that waited for vendor discovery was not sent: its session ended meanwhile. */
export const SESSION_CHANGED_DETAIL = 'session_changed';

/**
 * The key header for a journal save. Answered synchronously -- so the save is
 * sent in the same tick, inside the auth scope it was made in -- when there is
 * no key or a fresh vendor answer. Otherwise (the first save of a session, or
 * an answer older than {@link VAULT_KEY_VENDORS_TTL_MS}) it waits up to
 * {@link SAVE_KEY_DISCOVERY_WAIT_MS} for a new answer, so the first page
 * finished after sign-in or a Vault upgrade is classified with the writer's
 * key: only the Finish classifies, and only that page (#3859). There is no
 * keyword fallback behind it: a Finish sent without the key, as a slow or
 * failed answer makes it, leaves the page waiting for AI until a later pass
 * has a model to run on.
 */
function journalKeyHeaders(token?: string): KeyHeaders | Promise<KeyHeaders> {
  if (vaultKeyVendorFor(llmApiKeyGetter?.() ?? null) === null) return undefined;
  const age = Date.now() - vaultKeyVendorsAt;
  if (vaultKeyVendors !== null && age < VAULT_KEY_VENDORS_TTL_MS) {
    return onboardingKeyHeaders(vaultKeyVendors);
  }
  return discoveredKeyHeaders(token);
}

/**
 * Wait for a vendor answer, then refuse to send at all if the session ended
 * meanwhile: the request would otherwise carry whichever account holds the
 * device by then, filing one account's writing under another.
 */
async function discoveredKeyHeaders(token?: string): Promise<KeyHeaders> {
  const scope = captureAuthScope();
  const epoch = vaultKeyEpoch;
  const vendors = await withinMs(readVaultKeyVendors(token), SAVE_KEY_DISCOVERY_WAIT_MS);
  if (epoch !== vaultKeyEpoch || !isAuthScopeCurrent(scope)) {
    throw new ApiError(0, SESSION_CHANGED_DETAIL);
  }
  return vendors === null ? undefined : onboardingKeyHeaders(vendors);
}

/** Run ``send`` with the save's key header, in the same tick when no wait is needed. */
function withJournalKey<T>(token: string | undefined, send: (_key: KeyHeaders) => Promise<T>) {
  const key = journalKeyHeaders(token);
  return key instanceof Promise ? key.then(send) : send(key);
}

/** Refresh key eligibility before an explicit upload, including after a Vault upgrade. */
function documentKeyVendors(token?: string): Promise<readonly VaultKeyVendor[] | null> {
  const vendor = vaultKeyVendorFor(llmApiKeyGetter?.() ?? null);
  if (vendor === null) return Promise.resolve(null);
  // Discovery has the ordinary HTTP timeout. An old empty answer can outlive
  // a Vault upgrade; a failed refresh must not reuse an old affirmative one.
  return vaultRequestKeys.get(token).catch(() => null);
}

/**
 * The saved key's vendor when this account's vault would spend it, else null
 * (#3815). What the upload consent dialog names, and the one condition under
 * which it is shown: a key is saved, and a fresh vendor read lists its vendor.
 * Asks nothing without a saved key; a failed read is null, so no older answer
 * decides that a key may go.
 */
export async function uploadKeyVendor(token?: string): Promise<VaultKeyVendor | null> {
  const vendor = vaultKeyVendorFor(llmApiKeyGetter?.() ?? null);
  if (vendor === null) return null;
  const vendors = await documentKeyVendors(token);
  return vendors?.includes(vendor) === true ? vendor : null;
}

/** Whether a press the owner said yes to may carry their key (#3815). */
export interface KeyConsent {
  /** The owner's answer to the consent dialog for this press; false when not asked. */
  useKey?: boolean;
}

/**
 * The key header for a press the owner agreed to (#3815): an upload run's
 * ``/corpus/import/complete`` or a classification row's Retry. Only after a
 * yes, from a fresh vendor read, and only within the session that read it, so
 * a sign-out meanwhile sends nothing.
 */
async function consentedKeyHeaders(useKey: boolean, token?: string): Promise<KeyHeaders> {
  if (!useKey) return undefined;
  const scope = captureAuthScope();
  const epoch = vaultKeyEpoch;
  const vendors = await documentKeyVendors(token);
  if (vendors === null || epoch !== vaultKeyEpoch || !isAuthScopeCurrent(scope)) return undefined;
  return onboardingKeyHeaders(vendors);
}

/** How a successful response body is read. */
type ResponseType = 'json' | 'text' | 'dataUrl';

interface RequestOptions<TResponse = unknown> {
  method?: string;
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
  /** Zod schema for BUG-024 runtime validation. Optional for incremental rollout. */
  schema?: z.ZodType<TResponse>;
  /** Per-request timeout override (used by BotMason streaming). */
  timeoutMs?: number;
  /** External abort signal; respected alongside the timeout. */
  signal?: AbortSignal;
  /**
   * Opt out of the automatic retry, whatever the method would otherwise
   * allow. ``DELETE`` counts as safe-to-retry because deleting a habit twice
   * is deleting it once — but an operation that is not merely idempotent but
   * *irreversible* (account deletion) must be attempted exactly once, so a
   * lost response is reported rather than turned into a second attempt that
   * lands on an account no longer there.
   */
  retry?: boolean;
  /**
   * How to read a successful body. Defaults to ``'json'``. ``'text'`` is for
   * routes that do not serve JSON at all — the Markdown journal export — where
   * ``res.json()`` would throw on a perfectly good response. ``'dataUrl'`` is
   * for a picture behind the session: an image element cannot send the bearer
   * token, so the bytes come through here and are handed on as an address.
   */
  responseType?: ResponseType;
}

/**
 * The bearer token a request carries. An explicit override is sent verbatim;
 * the session token is forwarded through every rotation the client already
 * knows about, so a request built before React re-renders with the refreshed
 * token never re-sends the one the server just revoked (#3034).
 */
function resolveToken(token?: string): string | null {
  if (token === undefined) return rotation.current();
  // Screens that pass the session token explicitly (read from the auth
  // context, which lags a rotation by a render) get the same forwarding; a
  // genuinely foreign override never reaches the session's chain.
  return isSessionLineage(token) ? rotation.current() : token;
}

/**
 * Whether ``token`` is the session's current token or one the session rotated
 * away from: its remembered chain reaches the token the session holds now.
 */
function isSessionLineage(token: string): boolean {
  const live = rotation.current();
  return live !== null && rotation.forward(token) === live;
}

function buildHeaders(
  resolvedToken: string | null,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(resolvedToken
      ? { [REQUEST_HEADER_VOCABULARY.authorization]: `Bearer ${resolvedToken}` }
      : {}),
    ...extraHeaders,
  };
  if (body !== undefined) {
    headers[REQUEST_HEADER_VOCABULARY.contentType] = 'application/json';
  }
  return headers;
}

function buildFetchInit(
  method: string,
  body: unknown,
  headers: Record<string, string>,
): RequestInit | undefined {
  const init: RequestInit = {};
  if (method !== 'GET') {
    init.method = method;
  }
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }
  return Object.keys(init).length > 0 ? init : undefined;
}

function hasIdempotencyHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((h) => IDEMPOTENCY_HEADERS.has(h.toLowerCase()));
}

function isRetryableMethod(method: string, headers?: Record<string, string>): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  return hasIdempotencyHeader(headers);
}

/** True for network-level or explicitly transient HTTP failures. */
function isTransientStatus(status: number): boolean {
  return TRANSIENT_STATUSES.has(status);
}

function isAbortError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const maybe = err as { name?: unknown };
  return maybe.name === 'AbortError';
}

function computeBackoffMs(attempt: number): number {
  // Exponential with 100% jitter so lots of clients reconnecting after an
  // outage don't align on the same millisecond.
  const exponential = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  return Math.floor(exponential * (0.5 + Math.random()));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wrap a ``fetch`` with an ``AbortController`` + timeout, honouring any
 * caller-supplied signal. Surfaces ``ApiTimeoutError`` when the clock wins
 * so callers can branch on it separately from "server replied with an error".
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  path: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', forwardAbort);
  }
  try {
    const merged: RequestInit = { ...(init ?? {}), signal: controller.signal };
    return await fetch(url, merged);
  } catch (err: unknown) {
    if (isAbortError(err) && !externalSignal?.aborted) {
      throw new ApiTimeoutError(path, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', forwardAbort);
  }
}

/** Last-resort ``detail`` when the body carries nothing we can safely show. */
const FALLBACK_ERROR_DETAIL = 'Request failed';

/** Joins several Pydantic complaints into one readable line. */
const ERROR_DETAIL_SEPARATOR = '; ';

/**
 * Read a FastAPI validation rejection, whose ``detail`` is an array of
 * ``{loc, msg, type, input?, ctx?}`` entries.
 *
 * Only ``msg`` is safe to surface. ``input`` echoes back whatever the user
 * submitted — on signup that is their license key — and ``loc`` / ``ctx`` leak
 * internal field names and constraints.
 */
function detailFromArray(entries: readonly unknown[]): string {
  const messages: string[] = [];
  for (const entry of entries) {
    const msg = entry == null ? undefined : (entry as { msg?: unknown }).msg;
    if (typeof msg === 'string' && msg.length > 0) {
      messages.push(msg);
    }
  }
  return messages.length > 0 ? messages.join(ERROR_DETAIL_SEPARATOR) : FALLBACK_ERROR_DETAIL;
}

/**
 * Header the backend echoes on every response, and the one entry in its CORS
 * ``expose_headers`` — so a cross-origin browser client can read it even when
 * the body is unreadable. Matches ``observability.TRACE_ID_HEADER``.
 */
const REQUEST_ID_HEADER = 'X-Request-ID';

/** The header a 429 names its wait in (``rate_limit.rate_limit_exceeded_response``). */
const RETRY_AFTER_HEADER = 'Retry-After';

/** The status whose ``Retry-After`` this client reads. */
const TOO_MANY_REQUESTS_STATUS = 429;

/** ``Retry-After`` in its delta-seconds form: a plain non-negative integer. */
const DELTA_SECONDS = /^\d+$/;

/**
 * Read a 429's ``Retry-After`` as whole seconds, or ``null`` when the response
 * is not a 429 or carries no delta-seconds value. The HTTP-date form is not
 * read: this backend never sends it, and a device clock is no basis for one.
 * Tolerates a header-less test double, as {@link requestIdHeader} does.
 */
function retryAfterSeconds(res: Response): number | null {
  if (res.status !== TOO_MANY_REQUESTS_STATUS) return null;
  const { headers } = res;
  if (!headers) return null;
  const value = headers.get(RETRY_AFTER_HEADER)?.trim() ?? '';
  return DELTA_SECONDS.test(value) ? Number(value) : null;
}

/** What a failed response tells us, after the single read of its body. */
interface ErrorEnvelope {
  detail: string;
  requestId: string | null;
}

/**
 * Read ``X-Request-ID`` off a response, tolerating a response object that has
 * no headers at all.
 *
 * The DOM type says ``headers`` is always there, and on a real ``fetch`` it is.
 * Test doubles across this suite hand `request` a bare ``{ok, status, json}``
 * literal, though, so the guard is about runtime reality rather than the type.
 */
function requestIdHeader(res: Response): string | null {
  const { headers } = res;
  if (!headers) return null;
  return headers.get(REQUEST_ID_HEADER);
}

/**
 * Pull the detail string out of an error body, whatever shape it arrived in.
 *
 * Three shapes are in play. A per-route rejection sends ``{detail: "..."}``;
 * a Pydantic rejection sends ``{detail: [...]}``; and the catch-all 500 sends
 * the sanitised ``{error, request_id}`` envelope, which carries no ``detail``
 * at all. Reading ``error`` as the detail is what stops a 500 from collapsing
 * into the placeholder — the code names the failure (``internal_error`` vs
 * ``decryption_failure``) where the placeholder named nothing.
 *
 * Note these codes are deliberately absent from ``USER_FACING_ERROR_MESSAGES``:
 * a screen that phrased its own 500 copy should keep winning over a generic
 * one, which is what the status-fallback ordering in ``formatApiError`` does.
 */
function detailFromBody(errBody: { detail?: unknown; error?: unknown }): string {
  if (typeof errBody.detail === 'string' && errBody.detail.length > 0) {
    return errBody.detail;
  }
  if (Array.isArray(errBody.detail)) {
    return detailFromArray(errBody.detail);
  }
  if (typeof errBody.error === 'string' && errBody.error.length > 0) {
    return errBody.error;
  }
  return FALLBACK_ERROR_DETAIL;
}

/**
 * Consume a failed response's body once and report everything it told us.
 *
 * The body can only be read once, so the detail and the request id have to come
 * out of the same read. The header is the fallback for the id precisely because
 * it survives a body that is not JSON — a proxy's 502 page, a truncated
 * response — which is when a correlation id is worth the most.
 */
async function readErrorEnvelope(res: Response): Promise<ErrorEnvelope> {
  const headerId = requestIdHeader(res);
  try {
    const errBody = await res.json();
    const bodyId = typeof errBody.request_id === 'string' ? errBody.request_id : null;
    return { detail: detailFromBody(errBody), requestId: bodyId ?? headerId };
  } catch {
    // response body wasn't JSON — the header is all we have left
    return { detail: FALLBACK_ERROR_DETAIL, requestId: headerId };
  }
}

async function extractErrorDetail(res: Response): Promise<string> {
  return (await readErrorEnvelope(res)).detail;
}

/**
 * Map a 401 detail string to a structured {@link UnauthorizedReason}.
 *
 * The backend already returns a small, stable vocabulary
 * (``invalid_credentials`` for login failures, ``unauthorized`` for
 * any token rejection, etc. — see ``backend/src/routers/auth.py``).
 * This function is the single place that translates those tokens into
 * the higher-level reason the AuthContext branches on, so a future
 * backend addition (``token_revoked``, ``mfa_required``) needs only
 * one map entry to wire end-to-end.
 *
 * BUG-API-018: returns ``null`` for ``invalid_credentials`` because the
 * caller (the login form) handles that 401 with its own UI -- it must
 * NOT surface as a session-expired logout.
 */
export function classifyUnauthorizedDetail(detail: string | null): UnauthorizedReason | null {
  switch (detail) {
    case 'unauthorized':
      // Backend's deliberately-generic "your token is bad" detail.
      // Cannot tell expired from forged from revoked from the wire (the
      // server hides that distinction on purpose, OWASP A07), so we
      // treat it as the most common case: a session that aged out.
      return 'session_expired';
    case 'invalid_token':
      return 'invalid_token';
    case 'invalid_credentials':
      // Wrong password / unknown email on /auth/login.  The login UI
      // owns this 401; the global unauthorized handler should NOT fire.
      return null;
    default:
      // Unknown detail (or no detail).  Returning ``null`` here means
      // "no opinion": ``reasonForUnauthorized`` makes the final call
      // based on whether a session token was actually attached to the
      // request, falling back to ``session_expired`` (had token) or
      // ``not_authenticated`` (anonymous).
      return null;
  }
}

/** Status at or above which the failure is the server's, not the caller's. */
const SERVER_ERROR_STATUS = 500;
const AUTH_REFRESH_ROUTE = '/auth/refresh';

/**
 * Build the ``ApiError`` for a failed response, noting server-side faults.
 *
 * Record a fixed route template and status for 5xx failures. Correlation IDs
 * are logged only in the UUID4 forms the backend generates; its wider accepted
 * inbound header alphabet can carry prose and is excluded. Error details and
 * raw paths remain available to the caller, never to diagnostics.
 */
async function apiErrorFromResponse(res: Response, path: string): Promise<ApiError> {
  const { detail, requestId } = await readErrorEnvelope(res);
  if (res.status >= SERVER_ERROR_STATUS) {
    reportDiagnostic('api_server_error', {
      route: diagnosticRoute(path),
      status: res.status,
      requestId: safeDiagnosticRequestId(requestId),
    });
  }
  return new ApiError(res.status, detail, requestId, retryAfterSeconds(res));
}

async function handleErrorResponse(res: Response, path: string): Promise<never> {
  throw await apiErrorFromResponse(res, path);
}

/**
 * Validate a response body with a Zod schema and raise
 * {@link ApiValidationError} if it does not conform. We intentionally log the
 * only a fixed route template, status and issue count; response bodies and
 * validation issue text can contain private prose and never enter diagnostics.
 */
function validateWithSchema<T>(
  path: string,
  status: number,
  schema: z.ZodType<T>,
  data: unknown,
): T {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  reportDiagnostic('api_response_invalid', {
    route: diagnosticRoute(path),
    status,
    issueCount: parsed.error.issues.length,
  });
  throw new ApiValidationError(path, status, parsed.error.issues);
}

/** The bytes as a ``data:`` address, which the web build's ``img-src`` allows. */
function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new ApiError(0, 'network_error'));
    reader.readAsDataURL(blob);
  });
}

async function parseResponse<T>(
  res: Response,
  path = '',
  schema?: z.ZodType<T>,
  responseType: ResponseType = 'json',
): Promise<T> {
  if (res.status === 204) return undefined as T;
  if (responseType === 'text') return (await res.text()) as T;
  if (responseType === 'dataUrl') return (await readAsDataUrl(await res.blob())) as T;
  const data: unknown = await res.json();
  if (schema) return validateWithSchema(path, res.status, schema, data);
  return data as T;
}

/**
 * One network refresh of ``currentToken``. Resolves the validated response, or
 * ``null`` on any failure — a non-ok status (including the limiter's 429), a
 * timeout, or a malformed body — so the caller decides what a failure means.
 * Publishing the new token is the rotation module's job, not this function's.
 */
async function performTokenRefresh(currentToken: string): Promise<AuthResponse | null> {
  try {
    // Route through ``fetchWithTimeout`` so a hung refresh aborts instead of
    // pinning the 401-retry loop; the ApiTimeoutError it throws on the clock
    // winning is caught below and surfaced as a refresh failure.
    const refreshRes = await fetchWithTimeout(
      `${API_BASE_URL}/auth/refresh`,
      { method: 'POST', headers: { Authorization: `Bearer ${currentToken}` } },
      FETCH_TIMEOUT_MS,
      undefined,
      AUTH_REFRESH_ROUTE,
    );
    if (!refreshRes.ok) return null;
    const raw: unknown = await refreshRes.json();
    // BUG-API-007 / BUG-API-017: the prior cast (``as AuthResponse``)
    // accepted any JSON shape -- a ``{}`` body would set ``data.token``
    // to ``undefined`` and the bearer header on the next request would
    // become ``Bearer undefined``, producing a zombie 401.  ``loginAuth
    // ResponseSchema`` enforces (i) the JWT three-segment shape and
    // (ii) ``user_id > 0`` (the ``user_id=0`` signup sentinel never
    // reaches /auth/refresh).  ``safeParse`` keeps us inside the
    // existing error path -- a malformed body becomes a refresh failure,
    // not an uncaught exception, so the 401 retry loop continues to
    // surface ``not_authenticated`` rather than crashing.
    const parsed = loginAuthResponseSchema.safeParse(raw);
    if (!parsed.success) {
      reportDiagnostic('auth_refresh_invalid', {
        route: AUTH_REFRESH_ROUTE,
        issueCount: parsed.error.issues.length,
      });
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * The session's single refresh path (audit-contracts-05, #3034). Every refresh
 * — a 401 retry, the proactive refresh, the resumed-session timezone backfill
 * — goes through it, keyed by the token being refreshed: concurrent callers
 * share one network call, a token already rotated is answered from memory,
 * and a token the session no longer holds is never sent to the server, which
 * revokes it on refresh and allows one refresh a minute.
 *
 * A rotation fires ``onTokenRefreshedCallback`` once, with the server's stored
 * timezone (so the AuthContext keeps ``userTimezone`` in sync after a
 * cold-start refresh) and the prior token (so it can identity-guard the write).
 */
const rotation = createTokenRotation<AuthResponse>({
  performRefresh: performTokenRefresh,
  currentToken: () => captureSessionToken() ?? null,
  onRotated: (response, from) => {
    onTokenRefreshedCallback?.(response.token, response.timezone, from);
  },
});

/** Status and detail of a {@link refreshSessionToken} that rotated nothing. */
const HTTP_UNAUTHORIZED = 401;
const REFRESH_FAILED_DETAIL = 'refresh_failed';

/**
 * Forget every remembered rotation. Session teardown and every fresh sign-in
 * call this so one session can never forward a request to another session's
 * token (#3034).
 */
export function resetTokenRotations(): void {
  rotation.reset();
  // The same boundary ends every captured mutation of the old session (#3326).
  beginAuthSession();
}

/**
 * Refresh the session token ``from`` through the shared coalescer (#3034).
 *
 * Resolves the server's response when this call — or the in-flight refresh of
 * the same token it joined — rotated the token. Rejects with a 401
 * ``ApiError`` otherwise: the refresh failed, ``from`` was already rotated (the
 * rotation was published when it happened), or ``from`` is not this session's
 * token at all, in which case nothing reached the network.
 */
export async function refreshSessionToken(from: string): Promise<AuthResponse> {
  const attempt = await rotation.refresh(from);
  if (attempt.kind === 'refreshed') return attempt.response;
  throw new ApiError(HTTP_UNAUTHORIZED, REFRESH_FAILED_DETAIL);
}

function doFetch(
  url: string,
  init: RequestInit | undefined,
  opts: { path: string; timeoutMs?: number; signal?: AbortSignal } = { path: '' },
): Promise<Response> {
  return fetchWithTimeout(
    url,
    init,
    opts.timeoutMs ?? FETCH_TIMEOUT_MS,
    opts.signal,
    opts.path || url,
  );
}

interface RefreshRetryContext<T> {
  path: string;
  url: string;
  method: string;
  body: unknown;
  extraHeaders: Record<string, string> | undefined;
  schema: z.ZodType<T> | undefined;
  timeoutMs: number | undefined;
  signal: AbortSignal | undefined;
  /**
   * How to read a successful body, or ``undefined`` for the default.
   * ``parseResponse`` owns that default so ``request`` stays one branch
   * simpler; see {@link RequestOptions.responseType}.
   */
  responseType: ResponseType | undefined;
  /**
   * Detail string of the original 401 response.  Threaded through so
   * the unauthorized callback fires with the correct
   * {@link UnauthorizedReason} (BUG-API-018) instead of a generic
   * "session expired".
   */
  initialDetail: string | null;
  /** Whether this request may be attempted more than once (see RequestOptions.retry). */
  canRetry: boolean;
  /**
   * The bearer token the latest attempt actually carried. A 401 is about
   * THAT token, not whatever the session holds by the time it lands, so the
   * refresh path keys on it (#3034).
   */
  sentToken: string | null;
  /**
   * Whether a 401 on the latest attempt, if it carried no token, may still
   * report "no session": false once the attempt was sent during an account
   * transition or the scope it was sent under has moved on (#3366).
   */
  anonymousScopeCurrent: () => boolean;
}

/**
 * Translate the 401 detail (and whether a token was present) to a
 * structured {@link UnauthorizedReason} for the global callback.
 *
 * BUG-API-018: collapses the prior single "session expired" path into
 * three distinct reasons so the AuthContext can show "Sign in to
 * continue" for anonymous callers and "Session expired" for users
 * whose token actually aged out.
 *
 * The ``hadToken`` flag wins over the detail string when the request
 * was anonymous — there is no "session" to expire if we never sent
 * one, so any 401 in that case means "this endpoint requires auth"
 * regardless of how the server phrased it.  When a token was sent,
 * the detail string takes priority (``invalid_token`` stays distinct
 * from the default ``session_expired``).
 */
function reasonForUnauthorized(detail: string | null, hadToken: boolean): UnauthorizedReason {
  if (!hadToken) return 'not_authenticated';
  return classifyUnauthorizedDetail(detail) ?? 'session_expired';
}

/**
 * Re-send the request once with ``token``. A 401 on this retry signs the
 * session out only while ``token`` is still the session's current one; a
 * session that moved on meanwhile is not this request's to end (#3034).
 */
async function retryOnce<T>(ctx: RefreshRetryContext<T>, token: string): Promise<T> {
  const retryHeaders = buildHeaders(token, ctx.body, ctx.extraHeaders);
  const retryInit = buildFetchInit(ctx.method, ctx.body, retryHeaders);
  const retryRes = await doFetch(ctx.url, retryInit, {
    path: ctx.path,
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  });
  if (!retryRes.ok) {
    if (retryRes.status === 401) {
      const retryDetail = await extractErrorDetail(retryRes);
      if (token === rotation.current()) {
        onUnauthorizedCallback?.(reasonForUnauthorized(retryDetail, true));
      }
      // Return the new ApiError below using the freshly-read detail so
      // the caller surfaces the post-retry server message rather than a
      // generic "Request failed".
      throw new ApiError(retryRes.status, retryDetail);
    }
    return handleErrorResponse(retryRes, ctx.path);
  }
  return parseResponse<T>(retryRes, ctx.path, ctx.schema, ctx.responseType);
}

/**
 * Recover from a 401 on the token the request carried, then retry it once.
 * Returns the parsed response on success, or null when there is nothing to
 * retry with — in which case the caller throws the original 401.
 *
 * Only a session whose CURRENT token cannot be refreshed is signed out. A 401
 * on a token the client already rotated is retried with the successor and no
 * second refresh; a failure for a token the session has moved past is not a
 * sign-out at all (#3034).
 */
async function retryWithRefresh<T>(
  ctx: RefreshRetryContext<T>,
  mode: RecoveryMode,
): Promise<T | null> {
  const recovery = await rotation.recover(ctx.sentToken, mode);
  switch (recovery.kind) {
    case 'rotated':
      return retryOnce(ctx, recovery.token);
    case 'no-session':
      // An anonymous caller hitting a protected endpoint is
      // ``not_authenticated``, not session-expired (BUG-API-018) — but only
      // when its anonymity was real: one a transition imposed must not tear
      // down the account adopted meanwhile (#3366).
      if (ctx.anonymousScopeCurrent()) {
        onUnauthorizedCallback?.(reasonForUnauthorized(ctx.initialDetail, false));
      }
      return null;
    case 'expired':
      onUnauthorizedCallback?.(reasonForUnauthorized(ctx.initialDetail, true));
      return null;
    case 'superseded':
      return null;
  }
}

async function handleUnauthorizedRetry<T>(
  token: string | undefined,
  ctx: RefreshRetryContext<T>,
): Promise<T | null> {
  const isAuthPath = ctx.path.startsWith('/auth/');
  // Login / signup own their own 401 UI -- never trigger the global
  // "session expired" callback from an auth endpoint.
  if (isAuthPath) return null;

  // BUG-API-018: ``invalid_credentials`` is a login-form failure, not a
  // session expiration.  Skip the unauthorized callback entirely so the
  // user does not get bounced to re-auth on top of the already-handled
  // form-level error.  Other unknown details fall through to the
  // refresh path below — they may still be a token issue we want to
  // surface as ``session_expired`` / ``not_authenticated``.
  if (ctx.initialDetail === 'invalid_credentials') return null;

  if (!token) return retryWithRefresh<T>(ctx, 'refresh');
  // A captured credential from this session keeps automatic renewal. Foreign
  // overrides never recover through the live session, and a changed session
  // no longer contains the initiating token in its remembered rotation chain.
  return isSessionLineage(token) ? retryWithRefresh<T>(ctx, 'refresh') : null;
}

/**
 * Execute a single HTTP attempt: dispatch fetch, route 401 through refresh,
 * parse the body. Returns a transient marker with the full ``ApiError`` so
 * callers can both retry and (if retries are exhausted) surface the real
 * server detail; throws a typed error otherwise.
 */
async function attemptRequest<T>(
  ctx: RefreshRetryContext<T>,
  token: string | undefined,
): Promise<{ kind: 'ok'; value: T } | { kind: 'transient'; error: ApiError }> {
  ctx.anonymousScopeCurrent = captureAnonymousScope();
  const resolved = resolveToken(token);
  ctx.sentToken = resolved;
  const headers = buildHeaders(resolved, ctx.body, ctx.extraHeaders);
  const init = buildFetchInit(ctx.method, ctx.body, headers);
  const res = await doFetch(ctx.url, init, {
    path: ctx.path,
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  });

  if (res.ok) {
    const value = await parseResponse<T>(res, ctx.path, ctx.schema, ctx.responseType);
    return { kind: 'ok', value };
  }
  if (res.status === 401) {
    // Read the body once and stash the detail on ctx so both the
    // unauthorized-retry path and the eventual ``ApiError`` throw use
    // the same value (BUG-API-018).  Without this we would either
    // re-read the body (it is consumed already) or throw a generic
    // "Request failed" string, both of which lose the reason needed
    // to distinguish ``not_authenticated`` from ``session_expired``.
    const detail = await extractErrorDetail(res);
    ctx.initialDetail = detail;
    const retried = await handleUnauthorizedRetry<T>(token, ctx);
    if (retried !== null) return { kind: 'ok', value: retried };
    throw new ApiError(res.status, detail);
  }
  if (isTransientStatus(res.status) && ctx.canRetry) {
    return { kind: 'transient', error: await apiErrorFromResponse(res, ctx.path) };
  }
  return handleErrorResponse(res, ctx.path);
}

function isRetryableException(err: unknown, canRetry: boolean): boolean {
  if (!canRetry) return false;
  if (err instanceof ApiTimeoutError) return true;
  if (err instanceof TypeError && err.message.toLowerCase().includes('network')) return true;
  if (!(err instanceof Error)) return false;
  return err.name !== 'ApiError' && err.name !== 'ApiValidationError' && err.name !== 'AbortError';
}

async function runAttempt<T>(
  ctx: RefreshRetryContext<T>,
  token: string | undefined,
  canRetry: boolean,
): Promise<{ kind: 'ok'; value: T } | { kind: 'retry'; error: Error }> {
  try {
    const outcome = await attemptRequest<T>(ctx, token);
    if (outcome.kind === 'ok') return outcome;
    // Transient response — retain the real server detail so the eventual
    // throw preserves the specific status instead of a generic placeholder.
    return { kind: 'retry', error: outcome.error };
  } catch (err: unknown) {
    if (!isRetryableException(err, canRetry)) throw err;
    return { kind: 'retry', error: err as Error };
  }
}

async function request<T>(
  path: string,
  {
    method = 'GET',
    body,
    token,
    headers: extraHeaders,
    schema,
    timeoutMs,
    signal,
    retry,
    responseType,
  }: RequestOptions<T> = {},
): Promise<T> {
  const canRetry = retry !== false && isRetryableMethod(method, extraHeaders);
  const ctx: RefreshRetryContext<T> = {
    path,
    url: `${API_BASE_URL}${path}`,
    method,
    body,
    extraHeaders,
    schema,
    timeoutMs,
    signal,
    responseType,
    initialDetail: null,
    canRetry,
    sentToken: null,
    anonymousScopeCurrent: () => true,
  };

  // Fast-fail when the network layer already knows we're offline: retrying
  // would just stall each attempt until the timeout. The caller can catch
  // the ApiError and queue the request to replay on reconnect.
  if (isDeviceKnownOffline() && method.toUpperCase() === 'GET') {
    throw new ApiError(0, 'network_error');
  }

  const totalAttempts = canRetry ? MAX_RETRIES + 1 : 1;
  let lastError: Error = new ApiError(0, 'network_error');
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const outcome = await runAttempt<T>(ctx, token, canRetry);
    if (outcome.kind === 'ok') return outcome.value;
    lastError = outcome.error;
    if (attempt < totalAttempts) await delay(computeBackoffMs(attempt));
  }
  throw lastError;
}

// Habit types and client
// These interfaces match the backend schemas (schemas/habit.py, schemas/goal.py).

export type NotificationFrequency = 'daily' | 'weekly' | 'custom' | 'off';

/** One row of a goal's logged completion history (BUG-FE-HABIT-301). */
export interface ApiGoalCompletion {
  id: number;
  timestamp: string;
  /** Canonical user-calendar identity; never re-derived from timestamp. */
  local_day: string;
  completed_units: number;
}

export interface ApiGoal {
  id: number;
  habit_id: number;
  title: string;
  description?: string | null;
  tier: string;
  target: number;
  target_unit: string;
  frequency: number;
  frequency_unit: string;
  is_additive: boolean;
  goal_group_id?: number | null;
  /** Weekly cadence ("Mon".."Sun"); null/absent means every day. */
  days_of_week?: string[] | null;
  /** Optional for back-compat with API builds that don't yet embed completions. */
  completions?: ApiGoalCompletion[];
}

export interface ApiGoalGroup {
  id: number;
  // ``user_id`` is intentionally absent — ``GoalGroupResponse`` omits it for
  // the same reason ``ApiHabit`` does, and declaring it here typed a field the
  // wire has never sent.
  name: string;
  icon?: string | null;
  description?: string | null;
  shared_template: boolean;
  source?: string | null;
  goals: ApiGoal[];
}

export interface ApiHabit {
  id: number;
  // ``user_id`` is intentionally absent — see ``habitSchema`` in ``schemas.ts``.
  name: string;
  icon: string;
  start_date: string;
  energy_cost: number;
  energy_return: number;
  notification_times?: string[] | null;
  notification_frequency?: NotificationFrequency | null;
  notification_days?: string[] | null;
  milestone_notifications: boolean;
  sort_order?: number | null;
  stage: string;
  streak: number;
  // Persisted unlock flag (revealed === unlocked), including one-shot calendar
  // reconciliation performed by the backend. Optional so fixtures/payloads
  // predating the column still typecheck; the live backend always sends it.
  revealed?: boolean;
  // Carryover flag (negative-lap habits). Optional for legacy fixtures/payloads.
  is_carryover?: boolean;
}

export interface ApiHabitWithGoals extends ApiHabit {
  goals: ApiGoal[];
}

export type { ApiHabitStory } from './habitStorySchema';

export interface HabitCreatePayload {
  /** Atomic initial ladder; omit on ordinary habit edits. */
  goals?: HabitGoalSetup;
  name: string;
  icon: string;
  start_date: string;
  energy_cost: number;
  energy_return: number;
  notification_times?: string[] | null;
  notification_frequency?: NotificationFrequency | null;
  notification_days?: string[] | null;
  milestone_notifications?: boolean;
  sort_order?: number | null;
  stage?: string;
  revealed?: boolean;
  // Carryover flag (negative-lap habits); sent on PUTs too so edits preserve it.
  is_carryover?: boolean;
  /**
   * Write-only, PUT only: let the program open this habit once more on its new
   * day, though it was unlocked before (#4079). Energy Scaffolding's to send;
   * a lock the person sets in habit settings leaves it out and stays a lock.
   */
  offer_again?: true;
}

/**
 * Convert an API habit response (with goals) to the local Habit type used
 * throughout the frontend. Dates are converted from ISO strings to Date
 * objects and notification fields are mapped from snake_case API names to
 * the camelCase local convention.
 */
const NOTIFICATION_FREQUENCIES: readonly NotificationFrequency[] = [
  'daily',
  'weekly',
  'custom',
  'off',
];

function isNotificationFrequency(value: unknown): value is NotificationFrequency {
  return (
    typeof value === 'string' && (NOTIFICATION_FREQUENCIES as readonly string[]).includes(value)
  );
}

/**
 * Narrow a free-form string from the API to the ``Tier`` enum
 * (BUG-FRONTEND-INFRA-010). Unknown values default to ``"clear"`` rather than
 * crashing — a backend that rolls out a new tier silently won't crater the
 * UI while the schema waits for a follow-up deploy.
 */
function narrowTier(value: unknown): Tier {
  return isTier(value) ? value : 'clear';
}

export function toLocalHabit(
  apiHabit: ApiHabitWithGoals,
  tz: string = DEFAULT_TIMEZONE,
): LocalHabit {
  return {
    id: apiHabit.id,
    name: apiHabit.name,
    icon: apiHabit.icon,
    stage: apiHabit.stage,
    streak: apiHabit.streak,
    energy_cost: apiHabit.energy_cost,
    energy_return: apiHabit.energy_return,
    start_date: dayKeyToInstant(apiHabit.start_date, tz),
    goals: apiHabit.goals.map((g) => ({
      id: g.id,
      title: g.title,
      tier: narrowTier(g.tier),
      target: g.target,
      target_unit: g.target_unit,
      frequency: g.frequency,
      frequency_unit: g.frequency_unit,
      is_additive: g.is_additive,
      goal_group_id: g.goal_group_id ?? null,
      days_of_week: g.days_of_week ?? undefined,
    })),
    completions: flattenGoalCompletions(apiHabit.goals),
    revealed: apiHabit.revealed,
    is_carryover: apiHabit.is_carryover,
    notificationTimes: apiHabit.notification_times ?? undefined,
    notificationFrequency: isNotificationFrequency(apiHabit.notification_frequency)
      ? apiHabit.notification_frequency
      : undefined,
    notificationDays: apiHabit.notification_days ?? undefined,
    milestoneNotifications: apiHabit.milestone_notifications,
  };
}

const habitWithGoalsArraySchema = z.array(habitWithGoalsSchema);
const habitPageSchema = pageSchema(habitWithGoalsSchema);

/**
 * The single ``offset`` knob ``fetchAllPages`` threads through each page fetch.
 * Defaults to the server's value (offset 0) when omitted.
 */
export interface PaginationParams {
  offset?: number;
}

/**
 * Build the query string shared by every ``listAll`` page fetch: always opt
 * into the ``Page`` envelope (``paginate=true``), append any endpoint-specific
 * filters (e.g. ``stage_number``), then ``offset`` only when the caller
 * supplies one.
 */
function pageQuery(extra: Record<string, string | number>, params: PaginationParams): string {
  const query = new URLSearchParams({ paginate: 'true' });
  for (const [key, value] of Object.entries(extra)) query.set(key, String(value));
  if (params.offset != null) query.set('offset', String(params.offset));
  return query.toString();
}

/**
 * Drain every page of a paginated endpoint into one flat array.
 *
 * The screen-adoption path for the ``Page`` envelope: every list in the app
 * is small today, so screens keep their whole-list render while the wire
 * contract moves to the envelope. The empty-page guard stops a buggy server
 * from looping forever on ``has_more: true``.
 */
export async function fetchAllPages<T>(
  fetchPage: (_params: PaginationParams) => Promise<Page<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let offset = 0;
  for (;;) {
    const result = await fetchPage({ offset });
    items.push(...result.items);
    if (!result.has_more || result.items.length === 0) return items;
    offset += result.items.length;
  }
}

// Collection-level habit URLs use a trailing slash to match the FastAPI route
// (`prefix="/habits"` + `@router.{get,post}("/")`). Without the slash, every
// request hit a 307 redirect — a wasted round-trip in the happy path and an
// outright failure mode on browsers that drop ``Authorization`` across the
// redirect (the symptom that surfaced as "logging units does nothing" on
// mobile web). Item-level URLs (`/habits/{id}`) are matched without the
// trailing slash because their FastAPI routes are declared that way.
export const habits = {
  /** No production screen callers — screens use ``listAll``; retained as the request-machinery test vehicle and bare-array wire-contract guard. */
  list(token?: string): Promise<ApiHabitWithGoals[]> {
    return request<ApiHabitWithGoals[]>('/habits/', {
      token,
      schema: habitWithGoalsArraySchema as unknown as z.ZodType<ApiHabitWithGoals[]>,
    });
  },
  /** Whole habits list via the ``Page`` envelope. */
  listAll(token?: string): Promise<ApiHabitWithGoals[]> {
    return fetchAllPages((params) =>
      request<Page<ApiHabitWithGoals>>(`/habits/?${pageQuery({}, params)}`, {
        token,
        schema: habitPageSchema as unknown as z.ZodType<Page<ApiHabitWithGoals>>,
      }),
    );
  },
  create(payload: HabitCreatePayload, token?: string): Promise<ApiHabit> {
    return request<ApiHabit>('/habits/', { method: 'POST', body: payload, token });
  },
  update(habitId: number, payload: HabitCreatePayload, token?: string): Promise<ApiHabit> {
    return request<ApiHabit>(`/habits/${habitId}`, { method: 'PUT', body: payload, token });
  },
  /**
   * Atomically update the shared unit fields on every goal of the habit
   * (issue #289). Replaces the per-tier ``goals.update`` fan-out whose
   * partial failure left tiers with mismatched units server-side.
   */
  updateGoalUnits(habitId: number, payload: GoalUnitsPayload, token?: string): Promise<ApiGoal[]> {
    return request<ApiGoal[]>(`/habits/${habitId}/goals/units`, {
      method: 'PUT',
      body: payload,
      token,
    });
  },
  delete(habitId: number, token?: string): Promise<void> {
    return request<void>(`/habits/${habitId}`, { method: 'DELETE', token });
  },
  getStory(habitId: number, token?: string): Promise<ApiHabitStory> {
    return request<unknown>(`/habits/${habitId}/story`, { token }).then((value) =>
      habitStorySchema.parse(value),
    );
  },
};

/** JSON object owned by Habit Goblin's versioned HTTP contract. */
export type HabitGoblinJson = Record<string, unknown>;

/**
 * Thin mobile-facing client for the Adepthood proxy.
 *
 * Owner identity comes only from Adepthood's bearer token. Every accumulating
 * write requires the operation id that the offline queue minted once and
 * persisted; passing it as ``Idempotency-Key`` also makes the generic request
 * transport safe to retry.
 */
export const habitGoblin = {
  listHabits(token?: string): Promise<HabitGoblinJson[]> {
    return request<HabitGoblinJson[]>('/habit-goblin/habits', { token });
  },
  transitionHabit(
    habitId: string,
    transition: 'pause' | 'resume' | 'archive',
    occurredAt: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/transitions/${transition}`, {
      method: 'POST',
      body: { occurred_at: occurredAt },
      token,
    });
  },
  createHabit(
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>('/habit-goblin/habits', {
      method: 'POST',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  createEvent(
    habitId: string,
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/events`, {
      method: 'POST',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  updateEvent(
    habitId: string,
    eventId: string,
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/events/${eventId}`, {
      method: 'PATCH',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  deleteEvent(
    habitId: string,
    eventId: string,
    expectedVersion: number,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/events/${eventId}`, {
      method: 'DELETE',
      body: { expected_version: expectedVersion },
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  createReview(
    habitId: string,
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/reviews`, {
      method: 'POST',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  createReminder(
    habitId: string,
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/reminders`, {
      method: 'POST',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  updateReminder(
    habitId: string,
    reminderId: string,
    payload: HabitGoblinJson,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/reminders/${reminderId}`, {
      method: 'PATCH',
      body: payload,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
  deleteReminder(
    habitId: string,
    reminderId: string,
    expectedVersion: number,
    operationId: string,
    token?: string,
  ): Promise<HabitGoblinJson> {
    return request<HabitGoblinJson>(`/habit-goblin/habits/${habitId}/reminders/${reminderId}`, {
      method: 'DELETE',
      body: { expected_version: expectedVersion },
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: operationId },
    });
  },
};

// Goal completion types and client
export type GoalLogSource = 'manual' | 'timer' | 'journal' | 'practice_link' | 'backfill';

export interface GoalCompletionPayload {
  /** The write path that originated this amount; timestamps remain server-owned. */
  source?: GoalLogSource;
  /** True only for units measured by a timer. */
  via_timer?: boolean;
  goal_id: number;
  did_complete?: boolean;
  /** Signed unit delta. Omit for the legacy full-target/idempotent behavior. */
  completed_units?: number;
  /**
   * Calendar day (``YYYY-MM-DD``, user's timezone) the check-in is for.
   * Omit to log today; supply a past day to backfill a missed one.
   */
  completed_on?: string;
}

/** A run threshold a check-in crossed (``schemas/milestone.py``). */
export interface CheckInMilestone {
  threshold: number;
  kind?: 'streak_started' | 'streak_milestone' | 'personal_best' | 'comeback';
  /** Server-written copy; shown verbatim when present. */
  label?: string | null;
  achieved_at?: string | null;
}

export interface CheckInResult {
  streak: number;
  milestones: CheckInMilestone[];
  reason_code: string;
  /** Authoritative sum across every tier row for the affected habit/day. */
  day_units: number;
}

export const goalCompletions = {
  // Trailing slash — see the rationale on the ``habits`` client above.
  //
  // ``options.idempotencyKey`` makes the mutation retryable in the generic
  // transport. Amount-less calls are naturally idempotent by goal/day; explicit
  // deltas are backed by the route's durable operation receipt, so the same key
  // can safely cross an in-flight retry and a later offline replay.
  create(
    payload: GoalCompletionPayload,
    options: { token?: string; idempotencyKey?: string } = {},
  ): Promise<CheckInResult> {
    return request<CheckInResult>('/goal_completions/', {
      method: 'POST',
      body: payload,
      token: options.token,
      schema: checkInResultSchema as z.ZodType<CheckInResult>,
      headers: options.idempotencyKey
        ? { [IDEMPOTENCY_KEY_HEADER]: options.idempotencyKey }
        : undefined,
    });
  },
};

// Goal write payload — fields the editor exposes. ``habit_id`` is omitted
// because a goal is bound to its parent habit for life and the server's
// ``GoalUpdate`` schema rejects any attempt to forge it.
/** Shared unit fields for the atomic all-tiers update (issue #289). */
export interface GoalUnitsPayload {
  target_unit: string;
  frequency: number;
  frequency_unit: string;
}

export interface GoalUpdatePayload {
  title: string;
  description?: string | null;
  tier: string;
  target: number;
  target_unit: string;
  frequency: number;
  frequency_unit: string;
  is_additive: boolean;
  goal_group_id?: number | null;
  days_of_week?: string[] | null;
}

export const goals = {
  update(goalId: number, payload: GoalUpdatePayload, token?: string): Promise<ApiGoal> {
    return request<ApiGoal>(`/goals/${goalId}`, { method: 'PUT', body: payload, token });
  },
};

// Goal group client
export const goalGroups = {
  list(token?: string): Promise<ApiGoalGroup[]> {
    return request<ApiGoalGroup[]>('/goal-groups/', {
      token,
      schema: z.array(apiGoalGroupSchema) as unknown as z.ZodType<ApiGoalGroup[]>,
    });
  },
  get(groupId: number, token?: string): Promise<ApiGoalGroup> {
    return request<ApiGoalGroup>(`/goal-groups/${groupId}`, {
      token,
      schema: apiGoalGroupSchema as unknown as z.ZodType<ApiGoalGroup>,
    });
  },
};

// Journal types and client
// Derived from the Zod schema so the TS union can't drift from the runtime
// validator (or the backend enum it mirrors) — includes ``weekly_prompt``.
export type JournalTag = z.infer<typeof journalTagSchema>;

/**
 * Privacy classification for a journal entry (mirrors the backend enum). An
 * ``intimate`` entry is never sent to AI: resonance is client-side gated off
 * for it. ``personal`` is the backend default; ``public`` is the most open.
 * This is the canonical privacy-tier type; UI aliases (``PrivacyTier``) point here.
 */
export type JournalClassification = 'public' | 'personal' | 'intimate';

export interface JournalMessageCreate {
  message: string;
  /** Optional page title, persisted atomically with the initial body. */
  title?: string | null;
  tag?: JournalTag;
  practice_session_id?: number | null;
  user_practice_id?: number | null;
  /** Privacy tier chosen at creation; the backend defaults to ``personal``. */
  classification?: JournalClassification;
  /** Primary chord Aspect (a stage 1..10); omitted when untagged. */
  primary_aspect?: number | null;
  /** Secondary chord Aspect (a stage 1..10); only meaningful with a primary. */
  secondary_aspect?: number | null;
  /** Reflection scope this entry closes (a 7th-day reflection); omitted otherwise. */
  reflection_level?: ReflectionLevel;
  /** The scope key the reflection covers (e.g. ``c1:w14``); pairs with ``reflection_level``. */
  reflection_scope_key?: string;
  /** Backdate the entry to this calendar day (YYYY-MM-DD); omitted for today, letting the server stamp now. */
  entry_date?: string;
}

export type EntryStatus = 'draft' | 'finished';

export interface JournalMessage {
  id: number;
  message: string;
  /**
   * Widened from ``'user' | 'bot'`` to match the backend, which types this as a
   * bare ``str``. Narrow with ``narrowSender`` before branching on it, rather
   * than assuming the union -- see the note on ``SENDER_VALUES`` in schemas.ts.
   */
  sender: string;
  timestamp: string;
  tag: JournalTag;
  practice_session_id: number | null;
  user_practice_id: number | null;
  /** Editorial document fields (journal-resonance). */
  title?: string | null;
  status?: EntryStatus;
  updated_at?: string;
  /** Privacy tier; absent on older responses (defaults to ``personal``). */
  classification?: JournalClassification;
  /** Primary chord Aspect (a stage 1..10); null/absent when untagged. */
  primary_aspect?: number | null;
  /** Secondary chord Aspect (a stage 1..10); only meaningful with a primary. */
  secondary_aspect?: number | null;
  /**
   * Hierarchical-journaling scope (``schemas/journal.py:137-138``). Absent on
   * responses predating the columns, null when the entry is not a reflection.
   */
  reflection_level?: string | null;
  reflection_scope_key?: string | null;
  /**
   * On a page opened by itself: where a vault copy of an Intimate page's words
   * may still be, unconfirmed (#3060). Null when none is owed; absent on lists.
   */
  pending_copy?: CopyLocation | null;
}

/**
 * PATCH body for editing an entry — only the provided fields are sent. Mirrors
 * the backend schema (message / title / status); ``tag`` is set at create time
 * and is not editable here.
 */
export interface JournalEntryUpdate {
  message?: string;
  title?: string | null;
  status?: EntryStatus;
  /** Re-classify an existing entry's privacy tier. */
  classification?: JournalClassification;
  /** Update the primary chord Aspect (a stage 1..10); null clears it. */
  primary_aspect?: number | null;
  /** Update the secondary chord Aspect (a stage 1..10); null clears it. */
  secondary_aspect?: number | null;
  /** Reflection scope this entry closes (a 7th-day reflection); omitted otherwise. */
  reflection_level?: ReflectionLevel;
  /** The scope key the reflection covers (e.g. ``c1:w14``); pairs with ``reflection_level``. */
  reflection_scope_key?: string;
}

export type MarginaliaKind = 'theme' | 'connection' | 'symbol';
export type MarginaliaStatus = 'active' | 'stale';

export interface Marginalia {
  id: number;
  journal_entry_id: number;
  kind: MarginaliaKind;
  /** Anchor start as a Unicode code-point offset into the body (end-exclusive pair). */
  anchor_start: number;
  /** Anchor end as a Unicode code-point offset into the body (end-exclusive). */
  anchor_end: number;
  anchor_text: string;
  note: string;
  essay: string | null;
  essay_generated_at: string | null;
  status: MarginaliaStatus;
  created_at: string;
  updated_at: string;
  /**
   * Which side answered the note and its letter, as the server recorded it
   * (#3062). Optional and nullable: a note written before receipts existed, or
   * served by an older server, has none -- render it as "Source not recorded"
   * and never infer it from the vault connection.
   */
  source?: MarginaliaSourceT | null;
  source_provider?: string | null;
  source_model?: string | null;
  essay_source?: MarginaliaSourceT | null;
  /**
   * The company whose key, the writer's own, their vault reported writing the
   * note and its letter with (#3437). Null or absent when none was reported or
   * it was not recorded: say nothing, never "no key was used".
   */
  source_own_key?: 'anthropic' | 'openai' | null;
  essay_own_key?: 'anthropic' | 'openai' | null;
  receipt_version?: number | null;
  /**
   * Which voice the writer's vault says wrote the letter (#3778): ``owner``
   * when their own style shaped it. Absent or null for every other letter.
   */
  essay_voice?: 'owner' | 'higher_self' | null;
  /** The writer's own vault pages the letter's entry touched; null when none (#3778). */
  essay_related?: LetterRelated | null;
  /** The writer's own earlier note this one draws on; null when it draws on none. */
  past_note?: PastNote | null;
  /** The page of this journal that past note is; null when it is from elsewhere. */
  past_note_entry_id?: number | null;
}

/** One of the writer's own past notes, quoted beside a margin note (Creek 0.63). */
export type PastNote = PastNoteT;

/** Where a promoted quote was lifted from: an entry, a Course chapter, or a letter. */
export type PromotedQuoteSourceKind = PromotedQuoteSourceKindT;
/**
 * A promoted quote — a reader-chosen span of an entry, a Course chapter or a
 * Resonance Letter raised into the corpus (mirrors the backend
 * ``PromotedQuoteResponse``). ``pending`` is true until the quote is folded
 * into a review.
 */
export type PromotedQuote = PromotedQuoteT;
/** A promoted quote in the cross-entry sources feed (no ``source_entry_id``). */
export type PromotedQuoteSummary = PromotedQuoteSummaryT;
/** Which quotes ``promotions.listAll`` asks for: waiting, used, or both. */
export type PromotionStatusFilter = PromotionStatusFilterT;
/** A promoted quote listed across sources, with where it came from and its review. */
export type PromotedQuoteListItem = PromotedQuoteListItemT;
/** One offset page of ``GET /promotions``. */
export type PromotedQuoteListResponse = PromotedQuoteListResponseT;

/** Optional filters and page window for ``promotions.listAll``. */
export interface PromotionListParams {
  status?: PromotionStatusFilter;
  limit?: number;
  offset?: number;
}

/** One of the four non-clinical care routings (mirrors ``domain.care.CareKind``). */
export type CareKind = CareKindT;
/** One support pointer (mirrors the backend ``CareResourceResponse``). */
export type CareResource = CareResourceT;
/** The care surface (mirrors the backend ``CareResponse``); see ``CareSupportNote``. */
export type CareResponse = CareResponseT;
/** One of the two contraction routings (``simple_ease_off`` | ``return_offer``). */
export type ContractionVariant = ContractionVariantT;
/** The contraction reflection surface; see ``ContractionReflectionNote``. */
export type ContractionReflection = ContractionReflectionT;
/** One of the Creek vault's compiled praxis categories. */
export type RelatedPraxisKind = RelatedPraxisKindT;
/** Lifecycle of a compiled praxis page in the Creek vault. */
export type RelatedPraxisStatus = RelatedPraxisStatusT;
/** A compiled praxis page related to the current journal reflection. */
export type RelatedPraxis = RelatedPraxisT;
/** A recurring corpus pattern related to the current journal reflection. */
export type RelatedEddy = RelatedEddyT;
/** A narrative thread of the writer's vault the current entry belongs to (#3778). */
export type RelatedThread = RelatedThreadT;
/** The vault pages beside a letter: praxis, eddies and threads (#3778). */
export type LetterRelated = LetterRelatedT;

/**
 * A margin note after an essay request, with the wallet it left behind
 * (mirrors the backend ``EssayResponse``). The balances match
 * {@link ResonanceResponse}'s: a letter and a reading spend from one wallet.
 */
export interface EssayResponse extends Marginalia {
  remaining_messages: number;
  remaining_balance: number;
  monthly_reset_date: string;
  /**
   * The server's reviewed care surface, present only when a vault's care guard
   * answered the letter ask instead of writing one (#3380); ``essay`` is then null.
   */
  care?: CareResponse | null;
}

/** How one essay request is sent. */
export interface EssayRequestOptions {
  /**
   * The writer saw the letter's price and asked (#623). The server refuses a
   * server-paid first letter without it (409 ``essay_price_unacknowledged``),
   * so only the explicit Ask action sets it.
   */
  priceAcknowledged?: boolean;
  /**
   * The payer route the price was disclosed for (#3385). The server refuses a
   * first letter whose route has changed since (409
   * ``essay_price_unacknowledged``), so the writer is shown the price again.
   */
  disclosedRoute?: ResonanceRoute;
  token?: string;
  apiKey?: string;
}

/** Which side the payer disclosure named: the writer's key, or a vault credit (#3262). */
export type ResonanceRoute = BotmasonUsageT['resonance_route'];

export interface ResonanceResponse {
  marginalia: Marginalia[];
  /** Completion suggestions detected on the same pass (#817); defaults to []. */
  suggestions: CompletionSuggestion[];
  remaining_messages: number;
  remaining_balance: number;
  monthly_reset_date: string;
  /**
   * Human + professional support surface (NORTH-STAR §10). ``null`` on every
   * ordinary entry; set only on an acute-distress signal. Additive — a response
   * without it parses and behaves exactly as before.
   */
  care?: CareResponse | null;
  /**
   * Warm, declinable "tend your foundation" reflection. ``null`` on every
   * healthy or new entry; set only when a pass senses a foundation easing off.
   * Additive — a response without it parses and behaves exactly as before.
   */
  contraction?: ContractionReflection | null;
  /**
   * True when the pass was withheld because the entry is intimate.
   * Absent on ordinary responses; additive — older responses parse unchanged.
   */
  private?: boolean;
  /** Reason copy shown when ``private`` is true; ``null`` when unset. */
  private_message?: string | null;
  /**
   * The server's explanation for a pass that produced no margin notes at all.
   * Absent whenever notes were kept, and on the ``private`` path (which carries
   * its own copy). Render it as written: a zero-note pass has several possible
   * causes and only the server can tell them apart.
   */
  no_notes_message?: string | null;
  /** Compiled praxis pages this reflection touched; absent on legacy responses. */
  related_praxis?: RelatedPraxis[];
  /** Recurring corpus patterns this reflection touched; absent on legacy responses. */
  related_eddies?: RelatedEddy[];
  /** Narrative threads this reflection touched (#3778); absent on legacy responses. */
  related_threads?: RelatedThread[];
  /** Which side answered each operation and who paid (#3062); absent on legacy responses. */
  provenance?: PassProvenanceT | null;
}

export interface MarginaliaListResponse {
  items: Marginalia[];
  /** Whether praxis pages go with this entry (#4210); absent on legacy responses. */
  has_praxis?: boolean;
}

/**
 * One expanded letter on the Voice Drafts shelf (mirrors the backend
 * ``VoiceDraftResponse``). Unlike {@link Marginalia}, its ``essay`` is never
 * null: the listing selects only expanded notes.
 */
export type VoiceDraft = VoiceDraftT;

/** One page of the Voice Drafts shelf: ``{ items, total, has_more }``. */
export type VoiceDraftListResponse = VoiceDraftListT;

/** The page window a Voice Drafts read asks for; both ends have server bounds. */
export interface VoiceDraftListParams {
  limit?: number;
  offset?: number;
}

export interface JournalListResponse {
  items: JournalMessage[];
  total: number;
  has_more: boolean;
}

export interface JournalListParams {
  search?: string;
  tag?: string;
  practice_session_id?: number;
  limit?: number;
  offset?: number;
}

/** Optional bring-your-own-key header for the LLM endpoints that still relay it. */
// Resolve the bring-your-own-key header: an explicit per-call key wins, else the
// key registered by the BYOK provider (ApiKeyContext) at call time so rotations
// apply immediately. Empty/absent → no header, and the server refuses the
// request ``llm_key_required`` unless the writer's vault answers it. Page
// reading never uses this: the device calls the vendor itself (#3067).
const byokHeaders = (apiKey?: string | null): Record<string, string> | undefined => {
  // `undefined` means "use the session's current key" for legacy callers.
  // Explicit `null` pins a disclosed server-paid request even if key hydration
  // finishes before the fetch is constructed.
  const key = apiKey === undefined ? (llmApiKeyGetter?.() ?? null) : apiKey;
  return key ? { [LLM_API_KEY_HEADER]: key } : undefined;
};

/** Statuses this endpoint answers with more than one distinct condition. */
const TRANSCRIBE_PAYMENT_REQUIRED = 402;
const TRANSCRIBE_FORBIDDEN = 403;
const TRANSCRIBE_UNPROCESSABLE = 422;

/** One status's `detail` sub-map, paired with what an unlisted detail means. */
interface TranscribeDetailRule {
  kinds: Record<string, TranscriptionErrorKind>;
  fallback: TranscriptionErrorKind;
}

/**
 * Per-status `detail` rules: the endpoint reuses one status for several distinct
 * conditions, so the status alone cannot classify them. A 402 is a spent monthly
 * wallet, a spent provider balance, or a missing key; a 403 `tier_refused` is a
 * declared tier the server will not read (#3059); a 422 is a bad image, a
 * text-only model, or an unusable read (no text found, or a refused read). The 422
 * fallback also absorbs the Pydantic array-detail case that `extractErrorDetail`
 * collapses to `'Request failed'`.
 */
const TRANSCRIBE_DETAIL_RULES: Record<number, TranscribeDetailRule> = {
  [TRANSCRIBE_PAYMENT_REQUIRED]: {
    kinds: {
      // No personal key and nothing on the server to pay with: NOT a spent
      // wallet, and not a blip either -- the remedy is a key (#3096).
      llm_key_required: 'key_required',
      llm_credit_exhausted: 'credit_exhausted',
    },
    fallback: 'wallet_exhausted',
  },
  [TRANSCRIBE_FORBIDDEN]: {
    // Only the tier refusal is named: any other 403 is not something this
    // surface can say anything specific about.
    kinds: { tier_refused: 'tier_refused' },
    fallback: 'unknown',
  },
  [TRANSCRIBE_UNPROCESSABLE]: {
    kinds: {
      image_too_large: 'image_too_large',
      no_text_found: 'no_text_found',
      transcription_refused: 'transcription_refused',
    },
    fallback: 'invalid_image',
  },
};

/**
 * Flat status→kind table for the transcription endpoint's `ApiError`s. Statuses
 * needing detail-level disambiguation are handled before this lookup.
 */
const TRANSCRIBE_STATUS_KINDS: Record<number, TranscriptionErrorKind> = {
  429: 'rate_limited',
  502: 'provider_error',
  0: 'network',
};

/** Classify an `ApiError` from the transcription endpoint into a stable kind. */
function classifyTranscribeApiError(err: ApiError): TranscriptionErrorKind {
  if (aiAccessRevoked(err)) return 'ai_access_revoked';
  const rule = TRANSCRIBE_DETAIL_RULES[err.status];
  if (rule) {
    return rule.kinds[err.detail] ?? rule.fallback;
  }
  return TRANSCRIBE_STATUS_KINDS[err.status] ?? 'unknown';
}

/**
 * Map any thrown error to a {@link TranscriptionError} without ever touching the
 * request body, so the base64 payload cannot leak into a message or log.
 */
function toTranscriptionError(err: unknown): TranscriptionError {
  if (err instanceof ApiTimeoutError) {
    return new TranscriptionError('timeout', null, err);
  }
  if (err instanceof ApiError) {
    return new TranscriptionError(classifyTranscribeApiError(err), err.status, err);
  }
  // A raw fetch failure surfaces as a TypeError on non-idempotent POSTs (which
  // the core client does not retry) rather than the synthesized ApiError(0).
  if (err instanceof TypeError && err.message.toLowerCase().includes('network')) {
    return new TranscriptionError('network', null, err);
  }
  // Schema drift (ApiValidationError) and everything unforeseen collapse here.
  const status = err instanceof ApiValidationError ? err.status : null;
  return new TranscriptionError('unknown', status, err);
}

/**
 * A direct vendor failure in the page-read taxonomy. Every kind but one is the
 * same word on both sides; a stored key naming no vendor never left the device,
 * and the writer has nothing more specific to do about it than about any other
 * unforeseen failure. No `cause`: see {@link DirectVendorError}'s PRIVACY note.
 */
function directToTranscriptionError(err: unknown): TranscriptionError {
  if (!(err instanceof DirectVendorError)) return new TranscriptionError('unknown', null);
  const kind: TranscriptionErrorKind = err.kind === 'unrecognised_key' ? 'unknown' : err.kind;
  return new TranscriptionError(kind, err.status);
}

/**
 * Read one page with the writer's own key, from this device straight to that
 * key's vendor (ADR 0009 phase (a), #3067). Neither the key nor the page goes
 * to Adepthood: the only request it sees is the content-free admission, which
 * answers 503 `ai_suspended` while an operator has switched external AI off for
 * a privacy incident (#3075), and 403 `tier_refused` for a page whose declared
 * tier may not be read (#3059). The admission carries that tier and nothing
 * else. Admission fails closed -- the page is not sent when Adepthood cannot
 * be asked -- and a reply that is no text or a refusal is its typed kind, never
 * the page's text, exactly as the server judged it.
 */
async function transcribePageDirect(
  key: string,
  page: TranscribePageInput,
  token: string | undefined,
): Promise<TranscribePageT> {
  try {
    await request<void>('/journal/transcribe-page/direct-admission', {
      method: 'POST',
      body: { classification: page.classification },
      token,
    });
  } catch (err: unknown) {
    throw toTranscriptionError(err);
  }
  let text: string;
  try {
    const { imageBase64, mediaType } = page;
    text = await readImageDirect(
      key,
      { imageBase64, mediaType },
      { timeoutMs: TRANSCRIBE_TIMEOUT_MS },
    );
  } catch (err: unknown) {
    throw directToTranscriptionError(err);
  }
  const verdict = classifyTranscription(text);
  if (verdict !== 'transcribed') throw new TranscriptionError(verdict, null);
  return { text };
}

/** HTTP statuses the upload endpoint answers with, mapped to a stable kind. */
const UPLOAD_STATUS_KINDS: Record<number, DocumentUploadErrorKind> = {
  413: 'too_large',
  422: 'invalid_document',
  429: 'rate_limited',
  0: 'network',
};

/**
 * Map any thrown error to a {@link DocumentUploadError} without ever touching the
 * request body, so the document's bytes cannot leak into a message or a log.
 */
function toDocumentUploadError(err: unknown): DocumentUploadError {
  if (err instanceof ApiTimeoutError) {
    return new DocumentUploadError('timeout', null, err);
  }
  if (err instanceof ApiError) {
    if (err.status === 413 && err.detail === 'managed_document_too_large') {
      return new DocumentUploadError('managed_too_large', err.status);
    }
    const kind = UPLOAD_STATUS_KINDS[err.status] ?? 'unknown';
    return new DocumentUploadError(kind, err.status, err, err.retryAfterSeconds);
  }
  // A raw fetch failure surfaces as a TypeError on non-idempotent POSTs (which
  // the core client does not retry) rather than the synthesized ApiError(0).
  if (err instanceof TypeError && err.message.toLowerCase().includes('network')) {
    return new DocumentUploadError('network', null, err);
  }
  const status = err instanceof ApiValidationError ? err.status : null;
  return new DocumentUploadError('unknown', status, err);
}

/**
 * Where a folder-imported document sat (#3554): the import's name and the
 * path from that folder's root to the file. Identity metadata only; the
 * server hashes it into the document's upload identity and keeps neither.
 */
export interface ImportDocumentSource {
  /** The import's stable name; by default, the chosen folder's own name. */
  namespace: string;
  /** `/`-separated path under that folder, ending in `filename`. */
  relativePath: string;
}

/**
 * What a loose file asks when its name already holds a different document
 * (#3869, #3992): `ask` stores nothing and is answered `name_conflict`,
 * `replace` replaces that document, and `keep_both` keeps this one beside it
 * under the first free sibling name, answered in `stored_as`.
 */
export type ImportOnConflict = 'ask' | 'replace' | 'keep_both';

/** One document handed over: its own name, its bytes, and its tier. */
export interface ImportDocumentInput {
  /** The document's own name; its extension selects how it is read. */
  filename: string;
  /** The document's bytes, base64-encoded — never logged, never persisted. */
  contentBase64: string;
  /** The privacy tier the uploader chose, honored end to end. */
  classification: JournalClassification;
  /** Set for a document from a folder import, so same-named notes stay distinct. */
  source?: ImportDocumentSource;
  /**
   * A loose file only: what to do when its name holds a different document
   * (#3992). Absent means replace, as before; never sent beside `source`, which
   * the server refuses.
   */
  onConflict?: ImportOnConflict;
  /**
   * The bulk run this document belongs to (#3770): one opaque id per run, so the
   * server can let the run's documents share one vault handshake. Decides
   * nothing about the document.
   */
  runId?: string;
  /**
   * Aborts the request mid-flight (#3772). Only signing out uses it: the upload
   * queue outlives the screen, so the account that started it ending is the one
   * thing that must take back a request already on its way.
   */
  signal?: AbortSignal;
}

/**
 * One bundle of a folder's small documents (#3993): a ZIP holding exactly the
 * declared members, every one of them from the same folder import, at one tier,
 * in one upload run. Never carries a conflict choice: a folder document's
 * identity is its path, so a re-import updates in place.
 */
export interface ImportBundleInput {
  /** The ZIP's bytes, base64-encoded -- never logged, never persisted. */
  contentBase64: string;
  /** The privacy tier the uploader chose for every member. */
  classification: JournalClassification;
  /** The folder import's stable name, shared by every member. */
  namespace: string;
  /** The ZIP's entries in order, each spelled as its lone upload's relative path. */
  members: readonly string[];
  /** The upload run the bundle belongs to; a bundle is always part of one. */
  runId: string;
  /** Aborts the request mid-flight; signing out only (#3772). */
  signal?: AbortSignal;
}

/** The request's optional folder pair, sent together or not at all. */
function importSourceFields(
  source: ImportDocumentSource | undefined,
): { source_namespace: string; source_relative_path: string } | Record<string, never> {
  return source === undefined
    ? {}
    : { source_namespace: source.namespace, source_relative_path: source.relativePath };
}

/**
 * The corpus client: the one way a document gets into whichever corpus an
 * account actually has, and the one way to ask how far along that corpus is.
 *
 * ``importDocument`` is deliberately the *only* document surface this client
 * offers. ``POST /corpus/import`` resolves the destination per account — the
 * vault for somebody who has connected one, their own ontologized corpus for
 * somebody who has not — so a second wrapper aimed at the vault route would be
 * the app computing a second answer to a question the server has already
 * answered, and answering it differently the day the two disagree.
 */
/** How much of an account's writing is still unsorted (``GET /corpus/sweep``). */
export type CorpusSweepEstimate = CorpusSweepEstimateT;
/** The run a press started or joined, on top of the count (``POST /corpus/sweep``). */
export type CorpusSweepResult = CorpusSweepT;
/** One background sort, as ``/corpus/sweep`` reports it. */
export type CorpusSortRun = CorpusSortRunT;

const corpusSweepEstimateResponseSchema =
  corpusSweepEstimateSchema as unknown as z.ZodType<CorpusSweepEstimate>;
const corpusSweepResponseSchema = corpusSweepSchema as unknown as z.ZodType<CorpusSweepResult>;
/** One bulk upload's vault pass, or none yet (``/corpus/import/complete``, #3773). */
export type BulkImportCompletion = BulkImportCompleteT;
const bulkImportCompletionSchema =
  bulkImportCompleteSchema as unknown as z.ZodType<BulkImportCompletion>;
/** The notice a finished upload run left (``/corpus/import/notices``, #3878). */
export type BulkImportNotice = BulkImportNoticeT;
type BulkImportNoticeList = BulkImportNoticeListT;
const bulkImportNoticeListResponseSchema =
  bulkImportNoticeListSchema as unknown as z.ZodType<BulkImportNoticeList>;

export const corpus = {
  /**
   * Hand one document to this account's corpus and report where it landed.
   *
   * The transport is base64-in-JSON, deliberately never multipart — the backend
   * carries no form-file surface and a privacy test fails the build on one.
   *
   * Every outcome arrives as a 202 whose ``destination`` and status the caller
   * renders, including the ones that stored nothing: a vault that cannot take
   * files, an account that has not agreed to ontologize uploads, a tier that
   * never reaches a language model. A thrown {@link DocumentUploadError} means
   * the request produced no outcome at all. PRIVACY: the bytes never enter an
   * error message or a log line.
   */
  async importDocument(
    {
      filename,
      contentBase64,
      classification,
      source,
      onConflict,
      runId,
      signal,
    }: ImportDocumentInput,
    token?: string,
  ): Promise<DocumentImportT> {
    const scope = captureAuthScope();
    const epoch = vaultKeyEpoch;
    try {
      // A document of an upload run drives no pass of its own (#3773), so it
      // never carries the key: only the run's press does, after a yes (#3815).
      const vendors = runId === undefined ? await documentKeyVendors(token) : null;
      if (epoch !== vaultKeyEpoch || !isAuthScopeCurrent(scope)) {
        throw new DocumentUploadError('unknown', null);
      }
      // Only this session may use the answer. Build from that answer rather
      // than re-entering discovery if teardown cleared the shared cache.
      const headers = vendors === null ? undefined : onboardingKeyHeaders(vendors);
      return await request<DocumentImportT>('/corpus/import', {
        method: 'POST',
        body: {
          filename,
          content_base64: contentBase64,
          classification,
          ...importSourceFields(source),
          ...(onConflict === undefined ? {} : { on_conflict: onConflict }),
          ...(runId === undefined ? {} : { upload_run: runId }),
        },
        headers,
        token,
        timeoutMs: UPLOAD_DOCUMENT_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
        schema: documentImportSchema as unknown as z.ZodType<DocumentImportT>,
      });
    } catch (err: unknown) {
      throw toDocumentUploadError(err);
    }
  },

  /**
   * Hand one ZIP of a folder's small documents to this account's vault, member
   * by member (``POST /corpus/import/bundle``, #3884, #3993).
   *
   * Answered like {@link corpus.importDocument}: a 202 whose bundle-level
   * status and per-member rows the caller renders, or a thrown
   * {@link DocumentUploadError} when the request produced no outcome. A bundle
   * is always part of an upload run, so it drives no pass and never carries
   * the key. PRIVACY: the bytes and paths never enter an error message or log.
   */
  async importBundle(
    { contentBase64, classification, namespace, members, runId, signal }: ImportBundleInput,
    token?: string,
  ): Promise<UploadBundleT> {
    try {
      return await request<UploadBundleT>('/corpus/import/bundle', {
        method: 'POST',
        body: {
          content_base64: contentBase64,
          classification,
          source_namespace: namespace,
          upload_run: runId,
          members: [...members],
        },
        token,
        timeoutMs: UPLOAD_DOCUMENT_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
        schema: uploadBundleSchema as unknown as z.ZodType<UploadBundleT>,
      });
    } catch (err: unknown) {
      throw toDocumentUploadError(err);
    }
  },

  /**
   * Whether this account's reflections are drawn from its own corpus yet.
   *
   * Validated at the edge so a fourth state, or a drifted field, raises
   * ``ApiValidationError`` rather than rendering as a band with no
   * destination. No trailing slash — the router mounts
   * ``/corpus/voice-readiness`` directly, so a slash would cost a 307.
   *
   * The sentence a person reads comes back in ``message`` rather than being
   * chosen here. Only the server knows which of the ways to be "not ready"
   * actually happened — an account that has not agreed to be sorted and one
   * that agreed last week have opposite remedies — and a client picking copy
   * off a boolean would be guessing at a cause it cannot see.
   */
  voiceReadiness(token?: string): Promise<VoiceReadinessT> {
    return request<VoiceReadinessT>('/corpus/voice-readiness', {
      token,
      schema: voiceReadinessSchema as unknown as z.ZodType<VoiceReadinessT>,
    });
  },

  /**
   * How much of this account's own writing is still unsorted, and its latest sort.
   *
   * Asked whether or not the account has agreed to sorting -- the server
   * answers the count either way, so a surface can decide what to offer. The
   * sort screen polls this while a run is going. No trailing slash: the router
   * mounts ``/corpus/sweep`` directly.
   */
  sweepEstimate(token?: string): Promise<CorpusSweepEstimate> {
    return request<CorpusSweepEstimate>('/corpus/sweep', {
      token,
      schema: corpusSweepEstimateResponseSchema,
    });
  },

  /**
   * Start sorting everything this account has waiting, or join the sort going.
   *
   * Answers ``202`` as soon as the run is recorded; the run itself goes on in
   * the background, and the caller follows it through ``sweepEstimate``. A
   * second press while it runs answers the same run, so pressing twice is the
   * same as pressing once. No body: the route takes none, and it is free, so
   * there is no price to acknowledge. Not retried: a lost response costs
   * nothing, because the next ``sweepEstimate`` reads the run either way. A
   * ``429`` (the per-account limit) reaches the caller as an ``ApiError``.
   */
  sweep(token?: string): Promise<CorpusSweepResult> {
    return request<CorpusSweepResult>('/corpus/sweep', {
      method: 'POST',
      token,
      schema: corpusSweepResponseSchema,
      retry: false,
    });
  },

  /**
   * Ask for the one vault pass a drained bulk upload is owed (#3773).
   *
   * ``batchId`` names the drain: the upload run's own id -- the ``upload_run``
   * every document of the run was sent with -- for its first drain, and that id
   * suffixed ``-<n>`` for each later one, so a retry's documents get a pass of
   * their own (#3870). ``landed`` is how many of the drain's documents landed. Answers
   * ``202`` with the run as soon as it is recorded; the pass itself goes on in
   * the server's background whether or not this app stays open. Pressing one
   * drain again joins its run, so a lost response is safe to repeat.
   *
   * ``useKey`` is the owner's yes to their own key for this upload (#3815):
   * the press then carries it, and the server spends it on the run's
   * classification inside this request. Without a yes, nothing is sent.
   */
  async completeImport(
    { batchId, landed, useKey = false }: { batchId: string; landed: number } & KeyConsent,
    token?: string,
  ): Promise<BulkImportCompletion> {
    const headers = await consentedKeyHeaders(useKey, token);
    return request<BulkImportCompletion>('/corpus/import/complete', {
      method: 'POST',
      body: { batch_id: batchId, landed },
      headers,
      token,
      schema: bulkImportCompletionSchema,
    });
  },

  /** How one bulk upload's vault pass stands, polled while it settles. */
  importCompletion(batchId: string, token?: string): Promise<BulkImportCompletion> {
    return request<BulkImportCompletion>(`/corpus/import/complete/${encodeURIComponent(batchId)}`, {
      token,
      schema: bulkImportCompletionSchema,
    });
  },

  /**
   * The notices finished upload runs left, not yet set aside, newest first
   * (#3878). The server leaves one when a run ends, open app or not.
   */
  async importNotices(token?: string): Promise<BulkImportNotice[]> {
    const body = await request<BulkImportNoticeList>('/corpus/import/notices', {
      token,
      schema: bulkImportNoticeListResponseSchema,
    });
    return body.notices;
  },

  /**
   * Set aside the notices the writer was shown: every one left at or before
   * ``through``, the newest ``finished_at`` among them, so a notice that
   * arrived after the screen read its list stays waiting. A repeat is harmless.
   */
  dismissImportNotices(through: string, token?: string): Promise<void> {
    return request<void>('/corpus/import/notices/dismiss', {
      method: 'POST',
      body: { through },
      token,
    });
  },
};

export const journal = {
  list(params: JournalListParams = {}, token?: string): Promise<JournalListResponse> {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.tag) query.set('tag', params.tag);
    if (params.practice_session_id != null)
      query.set('practice_session_id', String(params.practice_session_id));
    if (params.limit != null) query.set('limit', String(params.limit));
    if (params.offset != null) query.set('offset', String(params.offset));
    const qs = query.toString();
    // Canonical trailing slash: the collection route is `/journal/`; calling
    // `/journal` triggers a 307 redirect that downgrades https->http behind the
    // proxy and breaks the cross-origin request (#790).
    return request<JournalListResponse>(`/journal/${qs ? `?${qs}` : ''}`, {
      token,
      schema: journalListResponseSchema as unknown as z.ZodType<JournalListResponse>,
    });
  },
  get(entryId: number, token?: string): Promise<JournalMessage> {
    return request<JournalMessage>(`/journal/${entryId}`, { token });
  },
  /**
   * Create an entry. ``options.idempotencyKey`` (#2936) names the logical
   * create: the server answers a repeat of it with the entry it already stored
   * rather than writing a second one, which is also what makes the POST
   * transport-retryable. The answer to a repeat is the row *as first written*
   * — a caller whose retry carried newer text must PATCH it.
   */
  create(
    entry: JournalMessageCreate,
    options: { token?: string; idempotencyKey?: string } = {},
  ): Promise<JournalMessage> {
    // Trailing slash — the collection POST route is `/journal/` (#790).
    const idempotency = options.idempotencyKey
      ? { [IDEMPOTENCY_KEY_HEADER]: options.idempotencyKey }
      : undefined;
    return withJournalKey(options.token, (onboarding) =>
      request<JournalMessage>('/journal/', {
        method: 'POST',
        body: entry,
        token: options.token,
        timeoutMs: JOURNAL_SAVE_TIMEOUT_MS,
        headers: idempotency || onboarding ? { ...idempotency, ...onboarding } : undefined,
      }),
    );
  },
  /**
   * Edit an entry. Only the fields present on ``patch`` are sent (``JSON`` drops
   * ``undefined``), so callers can update the title without touching the body.
   *
   * An edit to the body or the tier re-onboards the entry, so it carries the
   * writer's key under the same rule as ``create``; any other edit hands the
   * vault nothing new and carries no key.
   */
  update(entryId: number, patch: JournalEntryUpdate, token?: string): Promise<JournalMessage> {
    const send = (headers: KeyHeaders) =>
      request<JournalMessage>(`/journal/${entryId}`, {
        method: 'PATCH',
        body: patch,
        token,
        timeoutMs: JOURNAL_SAVE_TIMEOUT_MS,
        headers,
      });
    const reingests = patch.message !== undefined || patch.classification !== undefined;
    return reingests ? withJournalKey(token, send) : send(undefined);
  },
  delete(entryId: number, token?: string): Promise<void> {
    return request<void>(`/journal/${entryId}`, { method: 'DELETE', token });
  },
  /**
   * Delete a page here even though the vault holding its copy cannot confirm
   * the copy gone (#3094) — the "I can't reach it" path after a delete answered
   * a withdrawal 503. The server still tries every owed withdrawal first; the
   * receipt says whether the copy was confirmed absent or may remain.
   */
  eraseLocally(entryId: number, token?: string): Promise<JournalErasureReceipt> {
    return request<JournalErasureReceipt>(`/journal/${entryId}/erase-locally`, {
      method: 'POST',
      token,
      schema: journalErasureReceiptSchema,
    });
  },
  /**
   * Transcribe one image of text -- a handwritten or typed page, a screenshot, a
   * photo of a screen -- from base64. Stateless: it persists nothing and just
   * returns the text; an image with no text, or a declined read, is a typed
   * failure (`no_text_found` / `transcription_refused`), never the page's text.
   *
   * With the writer's own key -- passed explicitly, else the one the BYOK
   * provider registered -- the page goes from this device straight to that key's
   * vendor ({@link transcribePageDirect}); neither the key nor the page reaches
   * Adepthood (ADR 0009 phase (a), #3067). Without one it is refused
   * `key_required` on the device and sent nowhere -- except in a development
   * build, whose local server's stub test seam can answer it. Deliberately
   * NON-idempotent: no auto-retry, and callers must not resend on a transient
   * failure without the writer asking. PRIVACY: the image payload is never
   * logged, and a {@link TranscriptionError} message never carries it. Both
   * paths declare the page's tier, and the server refuses any tier it may not
   * read with the terminal `tier_refused` kind (#3059 AC15).
   */
  async transcribePage(
    page: TranscribePageInput,
    token?: string,
    apiKey?: string,
  ): Promise<TranscribePageT> {
    const key = apiKey === undefined ? (llmApiKeyGetter?.() ?? null) : apiKey;
    if (key) return transcribePageDirect(key, page, token);
    // Outside a development build the server can only refuse a keyless page,
    // so it is refused here and the page goes nowhere.
    if (!KEYLESS_PAGE_READ_REACHES_SERVER) throw new TranscriptionError('key_required', null);
    try {
      return await request<TranscribePageT>('/journal/transcribe-page', {
        method: 'POST',
        body: {
          image_base64: page.imageBase64,
          media_type: page.mediaType,
          classification: page.classification,
        },
        token,
        timeoutMs: TRANSCRIBE_TIMEOUT_MS,
        schema: transcribePageSchema as unknown as z.ZodType<TranscribePageT>,
      });
    } catch (err: unknown) {
      throw toTranscriptionError(err);
    }
  },
};

/**
 * The span a reader selected to promote, in Unicode code-point offsets
 * (end-exclusive) — the anchor API's unit, matching the code-point-native
 * backend. Callers converting a native UTF-16 TextInput selection must map it to
 * code points first (see ``features/Journal/codePoints``).
 */
export interface PromoteQuoteSpan {
  anchor_start: number;
  anchor_end: number;
}

/**
 * Promoted-quotes client (select-a-span -> promote-quote). ``create`` raises the
 * selected span into the corpus (may surface ``422 anchor_out_of_range`` /
 * ``422 quote_too_long`` as an ``ApiError``); ``remove`` un-promotes it; and
 * ``setIncluded`` folds a quote into another entry (or returns it to pending
 * with ``null``); ``list`` fetches every quote anchored in an entry so a
 * reopened entry can rehydrate its highlights; ``listAll`` pages every quote the
 * writer has promoted, across entries, for the Promoted quotes screen. A Course
 * chapter and a Resonance Letter promote and list through their own pairs
 * (``createForCourse`` / ``listForCourse``, ``createForLetter`` /
 * ``listForLetter``, #3660), which parse through the same quote schema.
 */
export const promotions = {
  /** Promote a reader-selected span of an entry into the corpus. */
  create(entryId: number, span: PromoteQuoteSpan, token?: string): Promise<PromotedQuote> {
    return request<PromotedQuote>(`/journal/${entryId}/promote`, {
      method: 'POST',
      body: span,
      token,
      schema: promotedQuoteSchema as unknown as z.ZodType<PromotedQuote>,
    });
  },
  /** Un-promote a quote by id. */
  remove(id: number, token?: string): Promise<void> {
    return request<void>(`/promotions/${id}`, { method: 'DELETE', token });
  },
  /** Fold a quote into ``entryId`` (or pass ``null`` to return it to pending). */
  setIncluded(id: number, entryId: number | null, token?: string): Promise<PromotedQuote> {
    return request<PromotedQuote>(`/promotions/${id}`, {
      method: 'PATCH',
      body: { included_in_entry_id: entryId },
      token,
      schema: promotedQuoteSchema as unknown as z.ZodType<PromotedQuote>,
    });
  },
  /** List every quote anchored in ``entryId`` (ordered by anchor then id). */
  list(entryId: number, token?: string): Promise<PromotedQuote[]> {
    return request<PromotedQuote[]>(`/journal/${entryId}/promotions`, {
      token,
      schema: z.array(promotedQuoteSchema) as unknown as z.ZodType<PromotedQuote[]>,
    });
  },
  /**
   * Promote a span of a released Course chapter (#3660). Offsets are code
   * points into ``body_markdown`` exactly as ``course.contentBody`` serves it;
   * a missing, locked or unreleased chapter is a masked 404 ``content_not_found``.
   */
  createForCourse(
    contentId: number,
    span: PromoteQuoteSpan,
    token?: string,
  ): Promise<PromotedQuote> {
    return request<PromotedQuote>(`/course/content/${contentId}/promote`, {
      method: 'POST',
      body: span,
      token,
      schema: promotedQuoteSchema as unknown as z.ZodType<PromotedQuote>,
    });
  },
  /** List every quote promoted from one released Course chapter (ordered by anchor then id). */
  listForCourse(contentId: number, token?: string): Promise<PromotedQuote[]> {
    return request<PromotedQuote[]>(`/course/content/${contentId}/promotions`, {
      token,
      schema: z.array(promotedQuoteSchema) as unknown as z.ZodType<PromotedQuote[]>,
    });
  },
  /**
   * Promote a span of the Resonance Letter on margin note ``marginaliaId``
   * (#3660). Offsets are code points into the letter; a letter on an Intimate
   * page is 409 ``quote_source_restricted``, and a note without a servable
   * letter 404 ``letter_not_found``.
   */
  createForLetter(
    marginaliaId: number,
    span: PromoteQuoteSpan,
    token?: string,
  ): Promise<PromotedQuote> {
    return request<PromotedQuote>(`/journal/marginalia/${marginaliaId}/letter/promote`, {
      method: 'POST',
      body: span,
      token,
      schema: promotedQuoteSchema as unknown as z.ZodType<PromotedQuote>,
    });
  },
  /** List every quote promoted from the letter on margin note ``marginaliaId``. */
  listForLetter(marginaliaId: number, token?: string): Promise<PromotedQuote[]> {
    return request<PromotedQuote[]>(`/journal/marginalia/${marginaliaId}/letter/promotions`, {
      token,
      schema: z.array(promotedQuoteSchema) as unknown as z.ZodType<PromotedQuote[]>,
    });
  },
  /** Page every quote the writer has promoted, newest first, optionally by status. */
  listAll(params: PromotionListParams = {}, token?: string): Promise<PromotedQuoteListResponse> {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.limit != null) query.set('limit', String(params.limit));
    if (params.offset != null) query.set('offset', String(params.offset));
    const qs = query.toString();
    const options = {
      token,
      schema: promotedQuoteListResponseSchema as unknown as z.ZodType<PromotedQuoteListResponse>,
    };
    // Two literal call sites, as ``prompts.history`` explains: the journey
    // ledger reads a `${...}` glued onto the last segment as part of it.
    return qs.length > 0
      ? request<PromotedQuoteListResponse>(`/promotions?${qs}`, options)
      : request<PromotedQuoteListResponse>('/promotions', options);
  },
};

// Hierarchical reflections client (the 7th-day reflection invitation + sources)
export type ReflectionLevel = ReflectionLevelT;
export type ReflectionDue = ReflectionDueT;
export type ReflectionCurrentScope = ReflectionCurrentScopeT;
export type ReflectionSourceItem = ReflectionSourceItemT;
/** A Course or letter quote promoted inside a review's window (#3657). */
export type ReadingQuoteItem = ReadingQuoteItemT;
export type ReflectionAnchorStatus = ReflectionAnchorStatusT;

/** ``GET /reflections/due`` result: the due window, or ``null`` when nothing is due. */
export interface ReflectionDueResponse {
  due: ReflectionDue | null;
}

/**
 * ``GET /reflections/current`` result: every scope in progress today, ordered
 * week, stage, section, course, so a review can be begun early on any day.
 */
export interface ReflectionCurrentResponse {
  scopes: ReflectionCurrentScope[];
}

/**
 * ``GET /reflections/sources`` result: the chronological rereadable-source feed
 * and the calendar period it was drawn from.
 *
 * ``window_start`` / ``window_end`` are the half-open bounds the server filtered
 * on, END EXCLUSIVE — the first instant of the day after the review's last day.
 * They are null whenever no window could be drawn, and undefined against a
 * server that predates them; either way the composer shows no period rather
 * than a guess of its own.
 *
 * ``anchor_status`` names which of four causes explains a bound-less response:
 * ``recorded`` (the bounds are real), ``unrecorded`` (that cycle's anchor was
 * destroyed by beginning again before the server retained them, and cannot be
 * reconstructed), ``unstarted`` (the reader has not reached that cycle), or
 * ``no_program``. It is undefined against a server that predates it.
 *
 * ``reading_quotes`` are the quotes of what the writer read -- Course chapters
 * and Resonance Letters -- which have no item in the feed to ride inside.
 */
export interface ReflectionSourcesResponse {
  level?: ReflectionLevel;
  scope_key?: string;
  window_start?: string | null;
  window_end?: string | null;
  anchor_status?: ReflectionAnchorStatus;
  items: ReflectionSourceItem[];
  /**
   * The Course and letter quotes promoted inside the window, oldest first, and
   * only those that may be folded. Empty against a server that predates them.
   */
  reading_quotes: ReadingQuoteItem[];
}

/**
 * The declinable reflection surface. ``due`` reports the currently-open
 * reflection window (safe to poll on focus); ``current`` lists every scope in
 * progress today, for beginning a review early; ``sources`` returns the entries and
 * earlier reflections that fall inside a given scope so the reader can reread and
 * fold quotes into the new reflection. The colon-bearing ``scopeKey`` is
 * URL-encoded onto the query string (``c1:s3`` → ``c1%3As3``).
 */
export const reflections = {
  due(token?: string): Promise<ReflectionDueResponse> {
    return request<ReflectionDueResponse>('/reflections/due', {
      token,
      schema: reflectionDueResponseSchema as unknown as z.ZodType<ReflectionDueResponse>,
    });
  },
  current(token?: string): Promise<ReflectionCurrentResponse> {
    return request<ReflectionCurrentResponse>('/reflections/current', {
      token,
      schema: reflectionCurrentResponseSchema as unknown as z.ZodType<ReflectionCurrentResponse>,
    });
  },
  sources(
    level: ReflectionLevel,
    scopeKey: string,
    token?: string,
  ): Promise<ReflectionSourcesResponse> {
    return request<ReflectionSourcesResponse>(
      `/reflections/sources?level=${level}&scope_key=${encodeURIComponent(scopeKey)}`,
      {
        token,
        schema: reflectionSourcesResponseSchema as unknown as z.ZodType<ReflectionSourcesResponse>,
      },
    );
  },
};

/**
 * Resonance + marginalia client (journal-resonance). ``generate`` and ``essay``
 * call the LLM (and may surface ``402 insufficient_offerings`` /
 * ``502 llm_provider_error`` as an ``ApiError``); ``list`` is a plain read.
 */
export const resonance = {
  /**
   * Run a resonance pass over an entry: persists + returns notes and balances.
   *
   * ``disclosedRoute`` is the payer route the writer was shown (#3385); a pass
   * whose route has changed since is refused ``409
   * resonance_payment_unconfirmed`` before anything is charged or dialled.
   */
  generate(
    entryId: number,
    token?: string,
    apiKey?: string | null,
    disclosedRoute?: ResonanceRoute,
  ): Promise<ResonanceResponse> {
    const query = disclosedRoute === undefined ? '' : `?disclosed_route=${disclosedRoute}`;
    return request<ResonanceResponse>(`/journal/${entryId}/resonance${query}`, {
      method: 'POST',
      token,
      headers: byokHeaders(apiKey),
      timeoutMs: REFLECTION_TIMEOUT_MS,
      schema: resonanceResponseSchema as unknown as z.ZodType<ResonanceResponse>,
    });
  },
  /**
   * Ask for a pass's free exits only (#3389): the private answer for an entry
   * the server holds as intimate, care for a locally flagged one, or the payer
   * refusal. Never a charge -- a payer that could now pay is answered
   * ``409 resonance_payment_unconfirmed`` -- and never carries a key, which no
   * free exit needs.
   */
  freeExits(entryId: number, token?: string): Promise<ResonanceResponse> {
    return request<ResonanceResponse>(`/journal/${entryId}/resonance?free_only=true`, {
      method: 'POST',
      token,
      schema: resonanceResponseSchema as unknown as z.ZodType<ResonanceResponse>,
    });
  },
  /** List an entry's margin notes (ordered by anchor position). */
  list(entryId: number, token?: string): Promise<MarginaliaListResponse> {
    return request<MarginaliaListResponse>(`/journal/${entryId}/marginalia`, { token });
  },
  /**
   * Generate (and cache) the long-form essay for one margin note, or reopen it.
   *
   * A server-paid first letter costs one wallet unit and must be sent with
   * ``priceAcknowledged``; a cached letter is returned free. The answer carries
   * the balances either way.
   */
  essay(marginaliaId: number, options: EssayRequestOptions = {}): Promise<EssayResponse> {
    const { priceAcknowledged = false, disclosedRoute, token, apiKey } = options;
    return request<EssayResponse>(`/journal/marginalia/${marginaliaId}/essay`, {
      method: 'POST',
      token,
      headers: byokHeaders(apiKey),
      timeoutMs: REFLECTION_TIMEOUT_MS,
      body:
        disclosedRoute === undefined
          ? { price_acknowledged: priceAcknowledged }
          : { price_acknowledged: priceAcknowledged, disclosed_route: disclosedRoute },
      schema: essayResponseSchema as unknown as z.ZodType<EssayResponse>,
    });
  },
};

/** The page size the shelf asks for when the caller names none; the server caps at 200. */
const VOICE_DRAFTS_PAGE_SIZE = 20;

/**
 * The Voice Drafts shelf: every margin note this account has expanded into a
 * letter, newest first.
 *
 * Retrieval, not an invitation — nothing here generates anything, and the
 * wrapper deliberately offers no way to ask for a count on its own. The path
 * carries no trailing slash because the router mounts ``/journal/voice-drafts``
 * directly, and a slash would cost a 307 that downgrades https->http behind the
 * proxy (#790). Validated at the edge so a drifted or unexpanded row raises
 * ``ApiValidationError`` rather than rendering as an empty reading card.
 */
export const voiceDrafts = {
  list(params: VoiceDraftListParams = {}, token?: string): Promise<VoiceDraftListResponse> {
    const query = new URLSearchParams({
      limit: String(params.limit ?? VOICE_DRAFTS_PAGE_SIZE),
      offset: String(params.offset ?? 0),
    });
    // The literal `?` is written before the substitution so the route reads as
    // `/journal/voice-drafts` and nothing interpolated can widen it.
    return request<VoiceDraftListResponse>(`/journal/voice-drafts?${query.toString()}`, {
      token,
      schema: voiceDraftListSchema as unknown as z.ZodType<VoiceDraftListResponse>,
    });
  },
};

/** Read the deployment's allowance policy and this account's wallet state. */
export const botmasonUsage = {
  get(token?: string): Promise<BotmasonUsageT> {
    return request<BotmasonUsageT>('/user/usage', {
      token,
      schema: botmasonUsageSchema as unknown as z.ZodType<BotmasonUsageT>,
    });
  },
};

// Completion suggestions client (habit-resonance #819)
export type CompletionTargetType = CompletionTargetTypeT;
export type SuggestionStatus = SuggestionStatusT;
export type CompletionSuggestion = CompletionSuggestionT;
export type AcceptSuggestionResult = AcceptSuggestionResultT;

export interface CompletionSuggestionListResponse {
  items: CompletionSuggestion[];
}

export interface CompletionDetectionResponse extends CompletionSuggestionListResponse {
  checked: boolean;
}

/**
 * Suggestions surfaced by the resonance pass (#817/#818). URLs are the canonical
 * non-slash sub-resource forms the backend serves directly (no 307). ``accept``
 * carries a deterministic idempotency key so a double-tap can't double-log the
 * underlying completion (mirrors ``goalCompletions.create``).
 */
export const completionSuggestions = {
  list(entryId: number, token?: string): Promise<CompletionSuggestionListResponse> {
    return request<CompletionSuggestionListResponse>(`/journal/${entryId}/suggestions`, {
      token,
      schema:
        completionSuggestionListResponseSchema as unknown as z.ZodType<CompletionSuggestionListResponse>,
    });
  },
  detect(entryId: number, token?: string, apiKey?: string): Promise<CompletionDetectionResponse> {
    return request<CompletionDetectionResponse>(`/journal/${entryId}/suggestions/detect`, {
      method: 'POST',
      token,
      timeoutMs: DETECTION_TIMEOUT_MS,
      headers: byokHeaders(apiKey),
      schema:
        completionDetectionResponseSchema as unknown as z.ZodType<CompletionDetectionResponse>,
    });
  },
  accept(id: number, token?: string): Promise<AcceptSuggestionResult> {
    return request<AcceptSuggestionResult>(`/journal/suggestions/${id}/accept`, {
      method: 'POST',
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey('accept-suggestion', id) },
      schema: acceptSuggestionResultSchema as unknown as z.ZodType<AcceptSuggestionResult>,
    });
  },
  dismiss(id: number, token?: string): Promise<CompletionSuggestion> {
    return request<CompletionSuggestion>(`/journal/suggestions/${id}/dismiss`, {
      method: 'POST',
      token,
      schema: completionSuggestionSchema as unknown as z.ZodType<CompletionSuggestion>,
    });
  },
};

// Invitations client (subtle invitation surface, NORTH-STAR §6)
export type Invitation = InvitationT;

// Re-export the invitation enums so callers derive target/kind values and types
// from this single API-owned source rather than hand-rolling parallel copies.
export { invitationTargetTypeSchema, invitationKindSchema } from './schemas';
export type { InvitationTargetTypeT, InvitationKindT } from './schemas';

/**
 * The declinable invitation surface (silent-by-default, one-tap decline). ``list``
 * returns a bare array (not an ``{ items }`` envelope); ``dismiss`` permanently
 * removes one and is idempotent, so a deterministic key guards a double-tap.
 * ``dismiss`` returns 200 with the dismissed row; the caller has no use for it,
 * so the body is intentionally fetched-and-dropped as ``void``.
 */
export const invitations = {
  list(token?: string): Promise<Invitation[]> {
    return request<Invitation[]>('/invitations', {
      token,
      schema: z.array(invitationSchema) as unknown as z.ZodType<Invitation[]>,
    });
  },
  dismiss(id: number, token?: string): Promise<void> {
    return request<void>(`/invitations/${id}/dismiss`, {
      method: 'POST',
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey('dismiss-invitation', id) },
    });
  },
};

// Metta Return client (the declinable five-week soft-landing arc)
export type MettaReturnState = MettaReturnStateT;
export type ReturnArc = ReturnArcT;

/** One answer to the Return's habit triage: the habits in each bucket (#3953). */
export interface HabitTriageAnswer {
  lock: number[];
  letGo: number[];
  rescore: number[];
}
export type ReturnWeek = ReturnWeekT;
export type ReleasedHabit = ReleasedHabitT;

/**
 * The declinable Return arc surface. ``state`` reports eligibility, the full
 * week sequence, and the caller's active arc (or null) — safe to poll on load.
 * ``start`` accepts the arc with a deterministic idempotency key so a double-tap
 * cannot open two arcs; ``pause``/``resume``/``leave`` drive the lifecycle, each
 * returning the arc projected to its current week. None of these mutate stage
 * progress, and no ``user_id`` is ever sent or returned.
 */
export const mettaReturn = {
  state(token?: string): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return', {
      token,
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  start(token?: string): Promise<ReturnArc> {
    return request<ReturnArc>('/metta-return/arc', {
      method: 'POST',
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey('start-return') },
      schema: returnArcSchema as unknown as z.ZodType<ReturnArc>,
    });
  },
  pause(token?: string): Promise<ReturnArc> {
    return request<ReturnArc>('/metta-return/arc/pause', {
      method: 'POST',
      token,
      schema: returnArcSchema as unknown as z.ZodType<ReturnArc>,
    });
  },
  resume(token?: string): Promise<ReturnArc> {
    return request<ReturnArc>('/metta-return/arc/resume', {
      method: 'POST',
      token,
      schema: returnArcSchema as unknown as z.ZodType<ReturnArc>,
    });
  },
  leave(token?: string): Promise<ReturnArc> {
    return request<ReturnArc>('/metta-return/arc/leave', {
      method: 'POST',
      token,
      schema: returnArcSchema as unknown as z.ZodType<ReturnArc>,
    });
  },
  /**
   * Accept the relaunch a finished Return offers (#3952): the record begins this
   * same cycle again at Beige, today, and the arc is set down. Answers the
   * refreshed Return state (``arc`` null). A second accept finds no arc and is
   * refused, so a replay cannot relaunch twice.
   */
  relaunch(token?: string): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return/arc/relaunch', {
      method: 'POST',
      token,
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  /**
   * Record one completed sit (#3951). The server files it on the user-local day
   * of ``endedAt`` and keeps one row per day, so a replay is harmless.
   */
  sit(startedAt: string, endedAt: string, token?: string): Promise<ReturnArc> {
    return request<ReturnArc>('/metta-return/arc/sit', {
      method: 'POST',
      body: { started_at: startedAt, ended_at: endedAt },
      token,
      schema: returnArcSchema as unknown as z.ZodType<ReturnArc>,
    });
  },
  dismissOffer(
    command: { expected_offer_episode: string },
    token?: string,
  ): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return/offer/dismiss', {
      method: 'POST',
      body: { expected_offer_episode: command.expected_offer_episode },
      token,
      headers: {
        [IDEMPOTENCY_KEY_HEADER]: idempotencyKey(
          'dismiss-return-offer',
          command.expected_offer_episode,
        ),
      },
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  /**
   * Answer the arc's habit triage (#3953): rest (lock), let go (archive) or
   * re-weigh later (rescore); a habit named in none is kept. Answers the
   * refreshed Return state.
   */
  triage(answer: HabitTriageAnswer, token?: string): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return/arc/triage', {
      method: 'POST',
      body: { lock: answer.lock, let_go: answer.letGo, rescore: answer.rescore },
      token,
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  /** Set the arc's habit triage aside ("not now"); no device asks again unprompted. */
  deferTriage(token?: string): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return/arc/triage/defer', {
      method: 'POST',
      token,
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  /** Clear the re-weigh marks of habits the re-score has now covered (#3953). */
  settleRescore(habitIds: number[], token?: string): Promise<MettaReturnState> {
    return request<MettaReturnState>('/metta-return/rescore/settle', {
      method: 'POST',
      body: { habit_ids: habitIds },
      token,
      schema: mettaReturnStateSchema as unknown as z.ZodType<MettaReturnState>,
    });
  },
  recommit(habitIds: number[], token?: string): Promise<ReleasedHabit[]> {
    return request<ReleasedHabit[]>('/metta-return/arc/recommit', {
      method: 'POST',
      body: { habit_ids: habitIds },
      token,
      schema: z.array(releasedHabitSchema) as unknown as z.ZodType<ReleasedHabit[]>,
    });
  },
};

// Prompts types and client
export interface PromptDetail {
  week_number: number;
  question: string;
  has_responded: boolean;
  response: string | null;
  timestamp: string | null;
  /** The prompt's own title, when the week's content supplies one. */
  default_title?: string | null;
  /** Its position within the week's prompt sequence, when the week has several. */
  prompt_ordinal?: number | null;
  /** Whether the reader set this prompt aside. The weekly prompt is drawn from
   *  the same curriculum as the stage band, so a prompt declined there is
   *  declined here too. Optional: a server that predates the affordance sends
   *  nothing, which reads as "not set aside". */
  dismissed?: boolean;
}

export interface PromptListResponse {
  items: PromptDetail[];
  // ``int | None`` on the backend — null when the count was not requested.
  // Consumers must guard (e.g. ``total ?? items.length``) before arithmetic.
  total: number | null;
  has_more: boolean;
}

/** What a response carries besides its prose: the compose title, and which of
 *  the stage's prompts it answers. Grouped rather than trailing positionally so
 *  a caller naming only the ordinal cannot silently bind it to ``token``. */
export interface PromptResponseOptions {
  title?: string | null;
  /** 1-based position in the stage's prompt list; omitted means the prompt the
   *  week itself draws, which is what a week-keyed caller has always sent. */
  promptOrdinal?: number | null;
  /** Names this answer (#2936). A repeat under the same key is answered with
   *  the stored response instead of 409 ``already_responded``; sent as the
   *  ``Idempotency-Key`` header, never in the body. */
  idempotencyKey?: string;
}

export const prompts = {
  current(token?: string): Promise<PromptDetail> {
    return request<PromptDetail>('/prompts/current', { token });
  },
  respond(
    weekNumber: number,
    response: string,
    options: PromptResponseOptions = {},
    token?: string,
  ): Promise<PromptDetail> {
    const { title, promptOrdinal, idempotencyKey: key } = options;
    return request<PromptDetail>(`/prompts/${weekNumber}/respond`, {
      method: 'POST',
      body: {
        response,
        ...(title ? { title } : {}),
        ...(promptOrdinal != null && { prompt_ordinal: promptOrdinal }),
      },
      token,
      headers: key ? { [IDEMPOTENCY_KEY_HEADER]: key } : undefined,
    });
  },
  /** Every prompt of one stage, in curriculum order, each with its own cadence.
   *
   * Weeks and prompts are not 1:1 — a stage carries three to five prompts
   * across three or six weeks — so this is the read the week-scoped endpoints
   * cannot express. A stage the reader has not reached is refused server-side.
   */
  stage(stageNumber: number, token?: string): Promise<StagePromptsResponseT> {
    return request<StagePromptsResponseT>(`/prompts/stage/${stageNumber}`, {
      token,
      schema: stagePromptsResponseSchema,
    });
  },
  /** Set one of a stage's prompts aside, so the band stops offering it.
   *
   * A preference and not a completion: nothing is answered, nothing is
   * written to, and the prompts still standing keep their own week gating.
   * Answers with the whole stage, so the caller never has to guess at the
   * state its own request just produced. Idempotent.
   */
  setAside(
    stageNumber: number,
    promptOrdinal: number,
    token?: string,
  ): Promise<StagePromptsResponseT> {
    return request<StagePromptsResponseT>(
      `/prompts/stage/${stageNumber}/${promptOrdinal}/dismiss`,
      { method: 'POST', token, schema: stagePromptsResponseSchema },
    );
  },
  /** Bring a set-aside prompt back onto the band; a no-op if it never left. */
  bringBack(
    stageNumber: number,
    promptOrdinal: number,
    token?: string,
  ): Promise<StagePromptsResponseT> {
    return request<StagePromptsResponseT>(
      `/prompts/stage/${stageNumber}/${promptOrdinal}/dismiss`,
      { method: 'DELETE', token, schema: stagePromptsResponseSchema },
    );
  },
  history(
    params: { limit?: number; offset?: number; include_unanswered?: boolean } = {},
    token?: string,
  ): Promise<PromptListResponse> {
    const query = new URLSearchParams();
    if (params.limit != null) query.set('limit', String(params.limit));
    if (params.offset != null) query.set('offset', String(params.offset));
    if (params.include_unanswered != null)
      query.set('include_unanswered', String(params.include_unanswered));
    const qs = query.toString();
    const options = {
      token,
      schema: promptListResponseSchema as unknown as z.ZodType<PromptListResponse>,
    };
    // Two literal call sites rather than one path with the query interpolated
    // into it. The journey ledger reads this file's call sites to decide which
    // routes the app can actually reach, and a `${...}` glued onto the final
    // path segment reads as part of that segment -- which makes a route the
    // app does reach look unreachable, and a journey naming it fail.
    return qs.length > 0
      ? request<PromptListResponse>(`/prompts/history?${qs}`, options)
      : request<PromptListResponse>('/prompts/history', options);
  },
};

// Stage types and client

/** One medicinal (integrated) or toxic (shadow) face of a stage in one Wavelength phase. */
export interface StageExpression {
  name: string;
  description: string;
}

/** How a stage manifests across one Wavelength phase: its integrated and shadow expressions. */
export interface StageManifestation {
  phase: string;
  integrated: StageExpression;
  shadow: StageExpression;
}

/**
 * A stage's Mode of the Wavelength, where the curriculum states one. Today only
 * Clear Light does: the Neither/Both Mode (``holds_all_modes``), which contains
 * the healthy expression of every other Mode rather than a scale of its own.
 */
export interface StageMode {
  name: string;
  description: string;
  holds_all_modes: boolean;
}

/** One stage's healthy (integrated) expression sounding inside a phase chord. */
export interface StageChordNote {
  stage_number: number;
  name: string;
}

/** Every scale stage's healthy expression of one Wavelength phase, in stage order. */
export interface StagePhaseChord {
  phase: string;
  notes: StageChordNote[];
}

export interface Stage {
  id: number;
  title: string;
  subtitle: string;
  stage_number: number;
  overview_url: string;
  category: string;
  aspect: string;
  spiral_dynamics_color: string;
  growing_up_stage: string;
  divine_gender_polarity: string;
  relationship_to_free_will: string;
  free_will_description: string;
  is_unlocked: boolean;
  progress: number;
  // Per-phase integrated/shadow expressions. Optional so responses predating
  // the field still type-check; the live backend always sends it.
  manifestations?: StageManifestation[];
  // The stage's Mode statement (null for a stage that states none) and, for a
  // stage whose Mode holds all the Modes, its chord per phase. Optional so
  // responses predating the fields still type-check.
  mode?: StageMode | null;
  chord?: StagePhaseChord[];
}

export interface PracticeHistoryItem {
  name: string;
  sessions_completed: number;
  total_minutes: number;
  last_session: string | null;
}

export interface HabitHistoryItem {
  name: string;
  icon: string;
  goals_achieved: Record<string, boolean>;
  best_streak: number;
  /** The unit ``best_streak`` counts in (#3528); absent from older servers, read as days. */
  cadence_unit?: 'days' | 'weeks' | 'months';
  total_completions: number;
}

export interface StageHistoryResponse {
  stage_number: number;
  practices: PracticeHistoryItem[];
  habits: HabitHistoryItem[];
}

export const stages = {
  /** Whole stages list via the ``Page`` envelope (no trailing slash — matches the backend route). */
  listAll(token?: string): Promise<Stage[]> {
    return fetchAllPages((params) =>
      request<Page<Stage>>(`/stages?${pageQuery({}, params)}`, {
        token,
        schema: pageSchema(stageSchema),
      }),
    );
  },
  history(stageNumber: number, token?: string): Promise<StageHistoryResponse> {
    return request<StageHistoryResponse>(`/stages/${stageNumber}/history`, { token });
  },
  /** Open a fresh cycle through the arc; returns the reset progress record. */
  beginAgain(token?: string): Promise<StageProgressRecordT> {
    return request<StageProgressRecordT>('/stages/begin-again', {
      method: 'POST',
      token,
      schema: stageProgressRecordSchema,
    });
  },
  /**
   * Restart the program at Beige, today, from any stage (#3954): the same cycle
   * begins again as a new pass, and a running Return is set down with it.
   */
  restart(token?: string): Promise<StageProgressRecordT> {
    return request<StageProgressRecordT>('/stages/restart', {
      method: 'POST',
      token,
      schema: stageProgressRecordSchema,
    });
  },
  /** The server's date-derived program calendar, including the cold-start cycle pass. */
  programCalendar(token?: string): Promise<ProgramCalendarT> {
    return request<ProgramCalendarT>('/stages/program-calendar', {
      token,
      schema: programCalendarSchema,
    });
  },
  /**
   * Pick, or change, the day the person's program starts (#3097). The body is a
   * local calendar date and nothing else -- the server stores its local midnight
   * in the account zone and derives both stage answers from it, so no stage
   * field can ride along. Refused with 422 outside ``program_start_window`` and
   * with 409 once begin-again has fixed the anchor.
   */
  setProgramStart(programStartDate: string, token?: string): Promise<ProgramCalendarT> {
    return request<ProgramCalendarT>('/stages/program-calendar', {
      method: 'PUT',
      body: { program_start_date: programStartDate },
      token,
      schema: programCalendarSchema,
    });
  },
  /**
   * Open a new pass through the stages on ``startDay`` (``YYYY-MM-DD``, account
   * zone): the endpoint #3725 added, which an Energy Scaffolding save calls
   * (#3728). A day today or earlier closes
   * the running pass the day before and opens the new one; a later day is held
   * as ``pending_pass_starts_on`` while the running pass keeps going, and a
   * second save replaces it. The body is the day and nothing else (the server
   * forbids extra fields). Refused with 422 outside ``pass_start_window``.
   */
  openPass(startDay: string, token?: string): Promise<ProgramCalendarT> {
    return request<ProgramCalendarT>('/stages/passes', {
      method: 'POST',
      body: { start_day: startDay },
      token,
      schema: programCalendarSchema,
    });
  },
  /**
   * Every stage's canonical correspondences (category, aspect, persona and the
   * rest), unpaginated. Global and visit-free: unlike ``listAll`` it records no
   * program visit, so a screen that only needs the vocabulary -- the Journal
   * chord -- reads this rather than ``GET /stages`` (#2666).
   */
  correspondence(token?: string): Promise<StageCorrespondenceT[]> {
    return request<StageCorrespondenceT[]>('/stages/correspondence', {
      token,
      schema: z.array(stageCorrespondenceSchema),
    });
  },
};

/** Public alias of the zod-inferred stage-correspondence type. */
export type { StageCorrespondenceT as StageCorrespondence } from './schemas';

/** Public aliases of the zod-inferred stage-prompt types so consumers avoid duplicate shapes. */
export type {
  StagePromptDetailT as StagePromptDetail,
  StagePromptsResponseT as StagePromptsResponse,
} from './schemas';

/** Public alias of the zod-inferred stage-progress type so consumers avoid a duplicate shape. */
export type { StageProgressRecordT as StageProgressRecord } from './schemas';

/** Public alias of the zod-inferred program-calendar type so consumers avoid a duplicate shape. */
export type { ProgramCalendarT as ProgramCalendar } from './schemas';
export type { ProgramStartWindowT as ProgramStartWindow } from './schemas';

// Wheel-of-wholeness balance types and client (Map balance reading)

/** Public aliases of the zod-inferred wheel types so consumers avoid duplicate shapes. */
export type { WheelAspectT as WheelAspect, WheelBalanceT as WheelBalance } from './schemas';

// Responses validate via ``wheelBalanceSchema`` (no trailing slash — served directly).
export const wheel = {
  /** Read the caller's wheel-of-wholeness balance (fullness per Aspect). */
  get(token?: string): Promise<WheelBalanceT> {
    return request<WheelBalanceT>('/stages/wheel', { token, schema: wheelBalanceSchema });
  },
};

/** Raw private whole-person progress series; the Map reader validates its shape. */
export type { ApiProgressOverview } from './progressOverviewSchema';

export const progress = {
  overview(token?: string): Promise<ApiProgressOverview> {
    return request<unknown>('/progress/overview', { token }).then((value) =>
      progressOverviewSchema.parse(value),
    );
  },
};

// Course content types and client
export interface ContentItem {
  id: number;
  title: string;
  content_type: string;
  release_day: number;
  url: string | null;
  is_locked: boolean;
  is_read: boolean;
}

export interface CourseProgress {
  total_items: number;
  read_items: number;
  progress_percent: number;
  next_unlock_day: number | null;
}

/**
 * A read receipt for one chapter.
 *
 * No `user_id`: the server deliberately withholds it (the completion always
 * belongs to the caller, and echoing the id aids enumeration), so declaring
 * one here would type a field that never arrives.
 */
export interface ContentCompletion {
  id: number;
  content_id: number;
  completed_at: string;
}

/** A Start Here resource's read mark, keyed by slug (resources are not rows). */
export interface ResourceCompletion {
  id: number;
  slug: string;
  completed_at: string;
}

/** One of the course's own pictures, as a page's Markdown references it. */
export interface ContentImage {
  /** Names the bytes; what the page's image route takes. */
  id: string;
  /** The address exactly as ``body_markdown`` writes it. */
  src: string;
  width: number;
  height: number;
}

/** Raw Markdown body + metadata returned by the in-app content endpoints. */
export interface ContentBody {
  title: string;
  content_type: string;
  body_markdown: string;
  /** Absent from a server that predates course pictures. */
  images?: ContentImage[];
}

/** One entry in the always-available "Site Resources" list. */
export interface SiteResource {
  slug: string;
  title: string;
  description: string;
  url: string;
  order: number;
  is_read: boolean;
}

/** Metadata for a stage's course introduction (body fetched separately). */
export interface StageIntro {
  stage: number;
  id: string;
  slug: string;
  title: string;
  summary: string | null;
}

/** What "Read next" opens: an unread Start Here resource first, then a chapter. */
export type NextUnread = NextUnreadT;

const nextUnreadResponseSchema =
  nextUnreadSchema.nullable() as unknown as z.ZodType<NextUnread | null>;

const siteResourcesSchema = z.array(
  z.object({
    slug: z.string().min(1),
    title: z.string(),
    description: z.string(),
    url: z.string(),
    order: z.number().int().positive(),
    is_read: z.boolean(),
  }),
);
const startHereProgressSchema = z
  .object({
    total_items: z.number().int().nonnegative(),
    read_items: z.number().int().nonnegative(),
    progress_percent: z.number().min(0).max(100),
    next_unlock_day: z.number().int().nullable(),
  })
  .refine((progress) => progress.read_items <= progress.total_items);

export const course = {
  /** Whole stage-content list via the ``Page`` envelope. */
  stageContentAll(stageNumber: number, token?: string): Promise<ContentItem[]> {
    return fetchAllPages((params) =>
      request<Page<ContentItem>>(`/course/stages/${stageNumber}/content?${pageQuery({}, params)}`, {
        token,
        schema: pageSchema(contentItemSchema) as unknown as z.ZodType<Page<ContentItem>>,
      }),
    );
  },
  markRead(contentId: number, token?: string): Promise<ContentCompletion> {
    return request<ContentCompletion>(`/course/content/${contentId}/mark-read`, {
      method: 'POST',
      token,
    });
  },
  /**
   * The lowest-``order`` Start Here resource the caller has not read while one
   * remains (#3234), else the earliest unlocked chapter they have not read,
   * ordered by stage then release, or ``null`` once everything open is read
   * (#3147).
   */
  nextUnread(token?: string): Promise<NextUnread | null> {
    return request<NextUnread | null>('/course/next-unread', {
      token,
      schema: nextUnreadResponseSchema,
    });
  },
  stageProgress(stageNumber: number, token?: string): Promise<CourseProgress> {
    return request<CourseProgress>(`/course/stages/${stageNumber}/progress`, { token });
  },
  contentBody(contentId: number, token?: string): Promise<ContentBody> {
    return request<ContentBody>(`/course/content/${contentId}/body`, { token });
  },
  /** A picture the chapter shows, as a ``data:`` address; so for the two below. */
  contentImage(contentId: number, imageId: string, token?: string): Promise<string> {
    return request<string>(`/course/content/${contentId}/images/${imageId}`, {
      token,
      responseType: 'dataUrl',
    });
  },
  siteResources(token?: string): Promise<SiteResource[]> {
    return request<SiteResource[]>('/course/site-resources', {
      token,
      schema: siteResourcesSchema,
    });
  },
  startHereProgress(token?: string): Promise<CourseProgress> {
    return request<CourseProgress>('/course/start-here/progress', {
      token,
      schema: startHereProgressSchema,
    });
  },
  /** Mark a Start Here resource read; idempotent on the backend (#3148). */
  markResourceRead(slug: string, token?: string): Promise<ResourceCompletion> {
    return request<ResourceCompletion>(
      `/course/site-resources/${encodeURIComponent(slug)}/mark-read`,
      { method: 'POST', token },
    );
  },
  siteResourceBody(slug: string, token?: string): Promise<ContentBody> {
    return request<ContentBody>(`/course/site-resources/${slug}/body`, { token });
  },
  siteResourceImage(slug: string, imageId: string, token?: string): Promise<string> {
    return request<string>(`/course/site-resources/${slug}/images/${imageId}`, {
      token,
      responseType: 'dataUrl',
    });
  },
  stageIntro(stageNumber: number, token?: string): Promise<StageIntro> {
    return request<StageIntro>(`/course/stages/${stageNumber}/intro`, {
      token,
      schema: stageIntroSchema as unknown as z.ZodType<StageIntro>,
    });
  },
  stageIntroBody(stageNumber: number, token?: string): Promise<ContentBody> {
    return request<ContentBody>(`/course/stages/${stageNumber}/intro/body`, { token });
  },
  stageIntroImage(stageNumber: number, imageId: string, token?: string): Promise<string> {
    return request<string>(`/course/stages/${stageNumber}/intro/images/${imageId}`, {
      token,
      responseType: 'dataUrl',
    });
  },
};

// Practice types and client

export interface PracticeItem {
  id: number;
  stage_number: number;
  name: string;
  description: string;
  instructions: string;
  default_duration_minutes: number;
  // ``submitted_by_user_id`` is intentionally absent — the backend
  // ``PracticeResponse`` omits it to avoid leaking who proposed a draft
  // (BUG-PRACTICE-001 / BUG-SCHEMA-010).
  approved: boolean;
  /** ritual-01: discriminator for ``mode_config``. Older fixtures may omit. */
  mode?: string;
  /** ritual-01: per-mode authoring config (validated server-side as ModeConfig). */
  mode_config?: ModeConfig;
}

export interface UserPractice {
  id: number;
  // ``user_id`` is intentionally absent — omitted by the backend's user-scoped
  // responses (OwnedResourcePublic / BUG-T7).
  practice_id: number;
  stage_number: number;
  start_date: string;
  end_date: string | null;
  /** ritual-03: per-user display name override; null when no override set. */
  custom_name?: string | null;
  /** ritual-03: per-user mode_config override (validated server-side as ModeConfig). */
  mode_config_override?: ModeConfig | null;
  /** #3151: the habit this practice's sessions count toward; null when unlinked. */
  habit_id?: number | null;
  /** ritual-03: server-resolved (custom_name ?? practice.name); may be absent on legacy payloads. */
  effective_name?: string | null;
  /** ritual-03: server-resolved (mode_config_override ?? practice.mode_config). */
  effective_config?: ModeConfig | null;
}

export interface UserPracticeCreate {
  practice_id: number;
  stage_number: number;
}

/**
 * Payload for ``PATCH /user-practices/{id}/customize`` (ritual-03).
 *
 * Both fields are nullable so a request can clear an override by passing
 * ``null`` explicitly: the backend treats ``null`` as "remove" and ``undefined``
 * (field absent from JSON) as "leave alone".
 */
export interface UserPracticeCustomize {
  custom_name?: string | null;
  mode_config_override?: ModeConfig | null;
}

/**
 * Per-mode session metadata mirroring the backend
 * :class:`schemas.practice_session_metadata.SessionMetadata`
 * discriminated union (ritual-04). The runtime payload is plain JSON;
 * the discriminator must match the resolved practice mode or the server
 * returns 400 ``mode_metadata_mismatch``.
 */
export interface MeditationTimerSessionMetadata {
  mode: 'meditation_timer';
}

export interface CountUpSessionMetadata {
  mode: 'count_up';
}

export interface MetronomeSessionMetadata {
  mode: 'metronome';
  bpm_used: number;
}

export interface IntervalBellSessionMetadata {
  mode: 'interval_bell';
  intervals_struck: number;
  total_intervals: number;
}

export interface RandomIntervalBellSessionMetadata {
  mode: 'random_interval_bell';
  bells_struck: number;
  /** Whole-second gap before each struck bell; one entry per bell. */
  interval_seconds: readonly number[];
}

export interface RepCounterSessionMetadata {
  mode: 'rep_counter';
  rep_count: number;
}

export interface SenseGroundingSessionMetadata {
  mode: 'sense_grounding';
  // Sense union duplicated inline (the engine layer owns the named type at
  // ``features/Practice/engine/types.SenseKind``); we keep the api wire
  // surface free of feature-layer imports.
  // KEEP IN SYNC WITH ``features/Practice/engine/types.SenseKind`` —
  // adding a new sense requires updating both unions or the engine emits
  // a value the wire layer can't represent (and TS won't catch it).
  senses_completed: ReadonlyArray<'sight' | 'touch' | 'hearing' | 'smell' | 'taste'>;
}

export interface TarotSessionMetadata {
  mode: 'tarot';
  card_index: number;
}

export interface CardMeditationSessionMetadata {
  mode: 'card_meditation';
  deck_id: string;
  card_drawn_name: string;
  /** Canonical deck index; omitted when the draw cannot be positioned. */
  card_drawn_index?: number;
}

export interface TalliedGroundingSessionMetadata {
  mode: 'tallied_grounding';
  rounds_completed: number;
  total_rounds: number;
  items_completed: number;
}

/**
 * Mirrors the engine ``MindfulAnchorMetadata`` shape
 * (``features/Practice/engine/types``). ``met_min_duration`` is emitted by
 * the client so the analytics rollup can tell "long enough" from
 * "abandoned early" without re-running the soft-floor comparison.
 */
export interface MindfulAnchorSessionMetadata {
  mode: 'mindful_anchor';
  chosen_option_key: string | null;
  duration_seconds: number;
  met_min_duration: boolean;
}

export type SessionMetadata =
  | MeditationTimerSessionMetadata
  | CountUpSessionMetadata
  | MetronomeSessionMetadata
  | IntervalBellSessionMetadata
  | RandomIntervalBellSessionMetadata
  | RepCounterSessionMetadata
  | SenseGroundingSessionMetadata
  | TalliedGroundingSessionMetadata
  | TarotSessionMetadata
  | CardMeditationSessionMetadata
  | MindfulAnchorSessionMetadata;

export interface PracticeSessionCreate {
  user_practice_id: number;
  // BUG-PRACTICE-006 / BUG-FE-PRACTICE-101: clients send wall-clock ISO
  // timestamps; the server derives ``duration_minutes`` so a backgrounded
  // ``setInterval`` can't under-report and a tampered client can't inflate.
  started_at: string;
  ended_at: string;
  reflection?: string | null;
  /** ritual-04: per-mode session metadata; discriminator must match practice mode. */
  mode_metadata?: SessionMetadata | null;
  /** ritual-04: ``true`` means the engine reached its terminal state. */
  completed?: boolean;
  /** ritual-12: short post-session insight (≤ 2,000 chars; distinct from ``reflection``). */
  insight?: string | null;
}

export interface PracticeSessionResponse {
  id: number;
  // ``user_id`` is intentionally absent — omitted by the backend's user-scoped
  // responses (OwnedResourcePublic / BUG-T7).
  user_practice_id: number;
  duration_minutes: number;
  timestamp: string;
  reflection: string | null;
  /** ritual-04 fields — older sessions may have these absent on the wire. */
  mode?: string;
  mode_metadata?: SessionMetadata | null;
  completed?: boolean;
  insight?: string | null;
}

export interface WeekCountResponse {
  count: number;
}

/**
 * Ritual-04 rollup payload served at ``GET /practice-sessions/insights``.
 *
 * Mirrors ``backend/src/schemas/practice.py::PracticeInsightsResponse``.
 * `useWeeklyProgress` prefers the latest `weekly_counts` bucket but falls
 * back to `practiceSessions.weekCount()` if this route is unavailable.
 */
export interface PracticeWeeklyBucket {
  /** ISO date (YYYY-MM-DD) of the bucket's Monday in the user's TZ. */
  week_start: string;
  count: number;
}

export interface PracticeInsightsResponse {
  weekly_counts: PracticeWeeklyBucket[];
  streak_weeks: number;
  total_minutes_30d: number;
  avg_duration_minutes_30d: number | null;
  per_mode_counts: Record<string, number>;
  last_insight: string | null;
}

/** A counted sitting, ordered oldest first by the practice story service. */
export interface PracticeStorySit {
  timestamp: string;
  duration_minutes: number;
  completed: boolean;
  mode: string;
}

export interface PracticeStoryMilestone {
  kind: string;
  reached_on: string;
  value: number;
}

/** Owner-scoped lifetime record; stage fields describe the current stage window. */
export interface PracticeStoryResponse {
  total_minutes: number;
  total_sessions: number;
  weekly: PracticeWeeklyBucket[];
  weekly_target: number;
  recent_sits: PracticeStorySit[];
  time_of_day: { dawn: number; day: number; dusk: number; night: number };
  modes: Record<string, number>;
  stage_ask_minutes: number | null;
  stage_average_minutes: number | null;
  stage_session_count: number;
  stage_partial_sessions: number;
  partial_sessions: number;
  insight_count: number;
  last_insight: string | null;
  last_insight_timestamp: string | null;
  mode_totals: Record<string, number>;
  first_session_on: string | null;
  observations?: string[];
  milestones?: PracticeStoryMilestone[];
}

/**
 * Payload for ``POST /practices/`` (custom-practices-07).
 *
 * Mirrors the backend ``PracticeCreate`` schema: ``mode`` and ``mode_config``
 * are optional only for the legacy ``meditation_timer`` default — every
 * other mode requires both to be set, and the server returns 422 if they
 * disagree.
 */
export interface PracticeCreatePayload {
  stage_number: number;
  name: string;
  description: string;
  instructions: string;
  default_duration_minutes: number;
  mode?: string;
  mode_config?: ModeConfig;
}

export const practices = {
  /**
   * Whole practices list for a stage via the ``Page`` envelope.
   *
   * ``includeMine`` opts in to the backend's ``?include_mine=true`` flag
   * (custom-practices-07), which also returns the authenticated user's own
   * unapproved drafts so the catalog can render a "My drafts" section; it
   * defaults to the approved-only behaviour existing callers rely on. The
   * numeric overload retains the historic ``practices.listAll(stage)``
   * signature so older call sites keep working without a churn pass. Items are
   * validated per ``practiceItemSchema``, so a malformed row rejects the page
   * (``fetchAllPages`` propagates the ``ApiValidationError``) rather than
   * being silently dropped.
   */
  async listAll(
    options: { stageNumber: number; includeMine?: boolean } | number,
    token?: string,
  ): Promise<PracticeItem[]> {
    const params = typeof options === 'number' ? { stageNumber: options } : options;
    const extra: Record<string, string | number> = { stage_number: params.stageNumber };
    if (params.includeMine === true) extra.include_mine = 'true';
    return fetchAllPages((pageParams) =>
      request<Page<PracticeItem>>(`/practices/?${pageQuery(extra, pageParams)}`, {
        token,
        schema: pageSchema(practiceItemSchema) as unknown as z.ZodType<Page<PracticeItem>>,
      }),
    );
  },
  get(practiceId: number, token?: string): Promise<PracticeItem> {
    return request<PracticeItem>(`/practices/${practiceId}`, {
      token,
      schema: practiceItemSchema as unknown as z.ZodType<PracticeItem>,
    });
  },
  /**
   * Submit a new user-created practice (custom-practices-07).
   *
   * Drafts land with ``approved=false``; the catalog filters them into
   * the "My drafts" section for the submitter alone.
   */
  create(payload: PracticeCreatePayload, token?: string): Promise<PracticeItem> {
    return request<PracticeItem>('/practices/', { method: 'POST', body: payload, token });
  },
};

export const userPractices = {
  /** Link or clear the caller-owned adoption, rather than the shared catalog row. */
  linkHabit(userPracticeId: number, habitId: number | null, token?: string): Promise<UserPractice> {
    return request<UserPractice>(`/user-practices/${userPracticeId}/habit`, {
      method: 'PATCH',
      body: { habit_id: habitId },
      token,
      schema: userPracticeSchema as unknown as z.ZodType<UserPractice>,
    });
  },
  create(payload: UserPracticeCreate, token?: string): Promise<UserPractice> {
    return request<UserPractice>('/user-practices/', {
      method: 'POST',
      body: payload,
      token,
      schema: userPracticeSchema as unknown as z.ZodType<UserPractice>,
    });
  },
  list(token?: string): Promise<UserPractice[]> {
    return request<UserPractice[]>('/user-practices/', {
      token,
      schema: z.array(userPracticeSchema) as unknown as z.ZodType<UserPractice[]>,
    });
  },
  /**
   * PATCH the per-user overrides (custom name + mode_config_override).
   *
   * Passing ``mode_config_override: null`` resets to the catalog default;
   * passing ``undefined`` (or omitting the field) leaves the existing
   * override untouched. The endpoint is documented in ritual-03.
   */
  customize(
    userPracticeId: number,
    payload: UserPracticeCustomize,
    token?: string,
  ): Promise<UserPractice> {
    return request<UserPractice>(`/user-practices/${userPracticeId}/customize`, {
      method: 'PATCH',
      body: payload,
      token,
      schema: userPracticeSchema as unknown as z.ZodType<UserPractice>,
    });
  },
};

/**
 * Mirrors the backend `PracticeTagOut` schema (migration `07b8c9d0e1f2`).
 *
 * `owner_user_id === null` marks a system tag (read-only); a non-null
 * value scopes the tag to one user. The personal namespace is
 * independent of the system one — a user can claim a slug a system
 * tag already uses.
 */
export interface PracticeTag {
  id: number;
  slug: string;
  label: string;
  owner_user_id: number | null;
  created_at: string;
}

export interface PracticeTagCreate {
  slug: string;
  label: string;
}

export interface PracticeTagUpdate {
  label: string;
}

// PracticeTag responses validate via practiceTagSchema so a drifted field raises
// ApiValidationError instead of a generic Error (audit-contracts-09).
const tagSchema = practiceTagSchema as unknown as z.ZodType<PracticeTag>;
const tagArraySchema = z.array(practiceTagSchema) as unknown as z.ZodType<PracticeTag[]>;

export const practiceTags = {
  list(token?: string): Promise<PracticeTag[]> {
    return request<PracticeTag[]>('/practice-tags/', { token, schema: tagArraySchema });
  },
  create(payload: PracticeTagCreate, token?: string): Promise<PracticeTag> {
    return request<PracticeTag>('/practice-tags/', {
      method: 'POST',
      body: payload,
      token,
      schema: tagSchema,
    });
  },
  update(tagId: number, payload: PracticeTagUpdate, token?: string): Promise<PracticeTag> {
    return request<PracticeTag>(`/practice-tags/${tagId}`, {
      method: 'PATCH',
      body: payload,
      token,
      schema: tagSchema,
    });
  },
  remove(tagId: number, token?: string): Promise<void> {
    return request<void>(`/practice-tags/${tagId}`, { method: 'DELETE', token });
  },
};

/**
 * Mirrors the backend `PracticeRecipeOut` schema. A recipe is a named
 * ordered collection of steps that materialises into a `mode_config`
 * payload on apply. `mode` is one of the recipe-capable modes
 * (`sense_grounding` or `tallied_grounding`).
 */
export type RecipeMode = 'sense_grounding' | 'tallied_grounding';

export interface PracticeRecipeStep {
  position: number;
  tag_slug: string;
  tag_label: string;
  prompt_label: string;
  target_count: number;
}

export interface PracticeRecipe {
  id: number;
  slug: string;
  name: string;
  description: string;
  owner_user_id: number | null;
  mode: RecipeMode;
  rounds: number;
  created_at: string;
  steps: PracticeRecipeStep[];
}

export interface PracticeRecipeStepInput {
  tag_slug: string;
  tag_label: string;
  prompt_label: string;
  target_count: number;
}

export interface PracticeRecipeCreate {
  slug: string;
  name: string;
  description?: string;
  mode: RecipeMode;
  rounds: number;
  steps: PracticeRecipeStepInput[];
}

export interface PracticeRecipeUpdate {
  name: string;
  description?: string;
  rounds: number;
  steps: PracticeRecipeStepInput[];
}

// PracticeRecipe responses are validated via ``practiceRecipeSchema`` so a
// drifted field raises ApiValidationError instead of being silently rejected
// with an opaque Error (audit-contracts-06).
const recipeSchema = practiceRecipeSchema as unknown as z.ZodType<PracticeRecipe>;
const recipeArraySchema = z.array(practiceRecipeSchema) as unknown as z.ZodType<PracticeRecipe[]>;

export const practiceRecipes = {
  list(mode?: RecipeMode, token?: string): Promise<PracticeRecipe[]> {
    const qs = mode ? `?mode=${encodeURIComponent(mode)}` : '';
    return request<PracticeRecipe[]>(`/practice-recipes/${qs}`, {
      token,
      schema: recipeArraySchema,
    });
  },
  create(payload: PracticeRecipeCreate, token?: string): Promise<PracticeRecipe> {
    return request<PracticeRecipe>('/practice-recipes/', {
      method: 'POST',
      body: payload,
      token,
      schema: recipeSchema,
    });
  },
  update(recipeId: number, payload: PracticeRecipeUpdate, token?: string): Promise<PracticeRecipe> {
    return request<PracticeRecipe>(`/practice-recipes/${recipeId}`, {
      method: 'PATCH',
      body: payload,
      token,
      schema: recipeSchema,
    });
  },
  remove(recipeId: number, token?: string): Promise<void> {
    return request<void>(`/practice-recipes/${recipeId}`, { method: 'DELETE', token });
  },
  /**
   * Materialise the recipe into the target UserPractice's
   * `mode_config_override`. The backend re-validates against the catalog
   * mode and rejects cross-mode swaps with `400 mode_mismatch`.
   */
  apply(recipeId: number, userPracticeId: number, token?: string): Promise<UserPractice> {
    return request<UserPractice>(`/practice-recipes/${recipeId}/apply-to/${userPracticeId}`, {
      method: 'POST',
      token,
      schema: userPracticeSchema as unknown as z.ZodType<UserPractice>,
    });
  },
};

/**
 * Server-assembled frequency banner payload. Mirrors the
 * `FrequencyResponse` schema introduced in ritual-05
 * (`backend/src/routers/user_practices.py::GET /user-practices/current/frequency`).
 *
 * `banner_text` is the fully formatted English string — the client
 * renders it verbatim, never assembling the copy from the structured
 * fields. The structured fields are still exposed for chips and tests.
 */
export interface FrequencyResponse {
  stage_number: number;
  color: string;
  aspect: string;
  practice_name: string;
  practice_id: number;
  user_practice_id: number | null;
  banner_text: string;
}

export const frequency = {
  /**
   * @param stageNumber Optional override. Pins the banner to a specific
   *   stage instead of the server-stored ``StageProgress.current_stage``;
   *   omit to keep the legacy "server decides" behaviour.
   * @param token Optional auth token. NOTE: ``stageNumber`` is the first
   *   parameter — a positional ``token`` would silently bind to it.
   *   Pass ``undefined`` for ``stageNumber`` if you only want to set
   *   ``token`` (``current(undefined, jwt)``).
   */
  async current(stageNumber?: number | null, token?: string): Promise<FrequencyResponse> {
    const query = new URLSearchParams();
    if (stageNumber != null) query.set('stage_number', String(stageNumber));
    const qs = query.toString();
    const options = {
      token,
      schema: frequencyResponseSchema as unknown as z.ZodType<FrequencyResponse>,
    };
    // Literal call sites, for the reason spelled out on ``prompts.history``.
    return qs.length > 0
      ? request<FrequencyResponse>(`/user-practices/current/frequency?${qs}`, options)
      : request<FrequencyResponse>('/user-practices/current/frequency', options);
  },
};

export const practiceSessions = {
  story(userPracticeId: number, token?: string): Promise<PracticeStoryResponse> {
    return request<PracticeStoryResponse>(
      `/practice-sessions/story?user_practice_id=${userPracticeId}`,
      { token },
    );
  },
  create(payload: PracticeSessionCreate, token?: string): Promise<PracticeSessionResponse> {
    return request<PracticeSessionResponse>('/practice-sessions/', {
      method: 'POST',
      body: payload,
      token,
      schema: practiceSessionResponseSchema as unknown as z.ZodType<PracticeSessionResponse>,
    });
  },
  weekCount(token?: string): Promise<WeekCountResponse> {
    return request<WeekCountResponse>('/practice-sessions/week-count', { token });
  },
  /**
   * Ritual-04 rollup. The frontend prefers this when available and falls
   * back to ``weekCount()`` on failure — see `useWeeklyProgress`.
   */
  insights(token?: string): Promise<PracticeInsightsResponse> {
    return request<PracticeInsightsResponse>('/practice-sessions/insights', { token });
  },
};

// Practice share-link types and client (issue #348)

/**
 * Owner-supplied knobs for ``POST /practices/{id}/share-link``.
 *
 * Both fields are optional: omitting ``expires_in_days`` mints a never-expiring
 * link and omitting ``max_uses`` mints an unlimited one. The backend caps
 * the values (``ge=1, le=365`` for days, ``le=1000`` for max_uses).
 */
export interface ShareLinkCreateRequest {
  expires_in_days?: number | null;
  max_uses?: number | null;
}

/** Owner-facing view of a share link row. */
export interface ShareLinkResponse {
  id: number;
  token: string;
  practice_id: number;
  created_at: string;
  expires_at: string | null;
  max_uses: number | null;
  use_count: number;
  revoked_at: string | null;
}

/**
 * Recipient-facing preview returned by ``GET /practices/share/{token}``.
 *
 * Mirrors the catalog payload minus anything that would leak the source
 * row's owner id. ``created_by_display_name`` is the email-local-part the
 * backend derives so the recipient sees *something* identifying the
 * sender (full email is not exposed).
 */
export interface ShareLinkPreviewResponse {
  practice_id: number;
  stage_number: number;
  name: string;
  description: string;
  instructions: string;
  default_duration_minutes: number;
  mode: string;
  mode_config: Record<string, unknown>;
  created_by_display_name: string | null;
  expires_at: string | null;
  max_uses: number | null;
  use_count: number;
}

/** Result of redeeming a share link into a private draft. */
export interface ShareLinkImportResponse {
  practice_id: number;
  stage_number: number;
  name: string;
  approved: boolean;
}

export const practiceShare = {
  /**
   * Mint a new share link for a practice the caller owns (or any preset).
   * Backend rate-limits to 10/hour per user.
   */
  create(
    practiceId: number,
    payload: ShareLinkCreateRequest = {},
    token?: string,
  ): Promise<ShareLinkResponse> {
    return request<ShareLinkResponse>(`/practices/${practiceId}/share-link`, {
      method: 'POST',
      body: payload,
      token,
    });
  },
  /** List the caller's outstanding share links for a practice (owner only). */
  list(practiceId: number, token?: string): Promise<ShareLinkResponse[]> {
    return request<ShareLinkResponse[]>(`/practices/${practiceId}/share-links`, { token });
  },
  /** Preview a share link by token. Any signed-in user may call. */
  preview(shareToken: string, token?: string): Promise<ShareLinkPreviewResponse> {
    return request<ShareLinkPreviewResponse>(`/practices/share/${encodeURIComponent(shareToken)}`, {
      token,
    });
  },
  /** Redeem a share link, cloning the source into the recipient's catalog. */
  import(shareToken: string, token?: string): Promise<ShareLinkImportResponse> {
    return request<ShareLinkImportResponse>(
      `/practices/share/${encodeURIComponent(shareToken)}/import`,
      { method: 'POST', token },
    );
  },
  /** Revoke a share link the caller minted. Idempotent. */
  revoke(shareLinkId: number, token?: string): Promise<void> {
    return request<void>(`/practices/share-links/${shareLinkId}`, {
      method: 'DELETE',
      token,
    });
  },
};

// Auth types and client
export interface AuthRequest {
  email: string;
  password: string;
}

/**
 * Signup payload — `AuthRequest` plus the user's IANA timezone.
 *
 * The frontend sends `Intl.DateTimeFormat().resolvedOptions().timeZone`
 * on first signup so streak / daily-completion math computes "today" in
 * the user's local calendar from day one (closes the BUG-STREAK-002
 * write-path gap).  Optional on the wire — omitting it keeps the
 * column at its `"UTC"` default for clients still on the old payload
 * shape.
 */
export interface SignupRequest extends AuthRequest {
  timezone?: string;
  /**
   * Gumroad license key proving the buyer owns the course. Lives on
   * `SignupRequest` rather than `AuthRequest` so `auth.login` cannot send a
   * credential the login endpoint has no use for.
   */
  license_key?: string;
}

/**
 * Payload for ``POST /auth/oauth/google`` — the Google ID-token exchange.
 *
 * ``id_token`` is the credential Google minted for this app; the backend
 * verifies it cryptographically and mints a session of our own. ``license_key``
 * only rides along on the retry leg, after the server has refused once with a
 * ``409 needs_license``, so the first exchange never carries a credential the
 * user has not been asked for.
 */
export interface OAuthGoogleRequest {
  id_token: string;
  license_key?: string;
  timezone?: string;
}

/**
 * Payload for ``POST /auth/oauth/apple`` — mirrors ``AppleOAuthRequest`` in
 * ``backend/src/routers/auth.py``.
 *
 * Same shape as the Google exchange plus ``full_name``, which is Apple's
 * one-shot gift: the name is never in the token, and Apple hands it to the
 * client only on the very first authorization. The client forwards it here or
 * it is lost forever — which is also why the backend reads it only on the rung
 * that creates a brand-new row, never to relabel an account that already
 * exists.
 */
export interface OAuthAppleRequest {
  id_token: string;
  full_name?: string;
  license_key?: string;
  timezone?: string;
}

export interface AuthResponse {
  token: string;
  user_id: number;
  /**
   * IANA timezone the server has on record for this user.  Returned on
   * signup / login / refresh so the frontend can wire it into the auth
   * context immediately and pass it to user-local helpers (Habit stats,
   * streak displays) without a follow-up `GET /users/me`.  Defaults to
   * `"UTC"` server-side -- see `BUG-FE-HABIT-002` / `-207` for the
   * call-site reasons that need this value.
   */
  timezone?: string;
}
/**
 * Request shapes for the password-recovery endpoints.  Mirror the
 * backend Pydantic schemas in ``backend/src/schemas/password_reset.py``.
 */
export interface PasswordResetRequestPayload {
  email: string;
}

export interface PasswordResetConfirmPayload {
  token: string;
  new_password: string;
}

export interface PasswordResetCancelPayload {
  token: string;
}

export const auth = {
  login(credentials: AuthRequest): Promise<AuthResponse> {
    // BUG-API-017: ``loginAuthResponseSchema`` enforces ``user_id > 0``
    // because the ``user_id == 0`` anti-enumeration sentinel only fires
    // on the signup endpoint.  A login that returned zero would be a
    // server bug, so we reject it at the boundary instead of letting
    // the AuthContext persist a zombie session.
    return request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: credentials,
      schema: loginAuthResponseSchema,
    });
  },
  signup(credentials: SignupRequest): Promise<AuthResponse> {
    return request<AuthResponse>('/auth/signup', {
      method: 'POST',
      body: credentials,
      schema: authResponseSchema,
    });
  },
  /**
   * Trade a Google ID token for an Adepthood session.
   *
   * Anonymous by design — this is an entry point, so no ``token`` is sent and
   * a 401 here means "that Google credential did not verify", never "your
   * session expired". ``loginAuthResponseSchema`` applies for the same reason
   * login and refresh use it: the ``user_id == 0`` sentinel belongs to
   * ``/auth/signup`` alone, so a zero here would be a zombie session.
   */
  oauthGoogle(payload: OAuthGoogleRequest): Promise<AuthResponse> {
    return request<AuthResponse>('/auth/oauth/google', {
      method: 'POST',
      body: payload,
      schema: loginAuthResponseSchema,
    });
  },
  /**
   * Trade an Apple ID token for an Adepthood session.
   *
   * Anonymous by design, exactly like the Google exchange, and validated with
   * ``loginAuthResponseSchema`` for the same reason: the ``user_id == 0``
   * sentinel belongs to ``/auth/signup`` alone, so a zero here would be a
   * zombie session.
   */
  oauthApple(payload: OAuthAppleRequest): Promise<AuthResponse> {
    return request<AuthResponse>('/auth/oauth/apple', {
      method: 'POST',
      body: payload,
      schema: loginAuthResponseSchema,
    });
  },
  /** How to start signing in with a linked Workshop account (ADR 0016). Anonymous. */
  workshopOffer(): Promise<WorkshopSignInStatusT> {
    return request<WorkshopSignInStatusT>('/auth/workshop-sign-in', {
      schema: workshopSignInStatusSchema,
    });
  },
  /**
   * Trade a finished Workshop sign-in for a session on the account it is linked
   * to. Anonymous by design, like the Google exchange above, and never retried:
   * the code works once, so a second try could only be refused.
   */
  workshopSignIn(signIn: WorkshopSignIn): Promise<AuthResponse> {
    return request<AuthResponse>('/auth/workshop-sign-in', {
      method: 'POST',
      body: signIn,
      schema: loginAuthResponseSchema,
    });
  },
  refresh(token: string): Promise<AuthResponse> {
    // BUG-API-017: refresh, like login, must never see ``user_id == 0``.
    return request<AuthResponse>('/auth/refresh', {
      method: 'POST',
      token,
      schema: loginAuthResponseSchema,
    });
  },
  /** End every session this account has, the one asking included. */
  signOutEverywhere(token?: string): Promise<void> {
    return request<void>('/auth/sign-out-everywhere', { method: 'POST', token });
  },
  /**
   * Kick off password recovery.  Always resolves on a 202 with the
   * generic anti-enumeration message; the caller should NOT distinguish
   * registered vs. unregistered email in its UI (SPEC R4).
   */
  requestPasswordReset(payload: PasswordResetRequestPayload): Promise<PasswordResetAcceptedT> {
    return request<PasswordResetAcceptedT>('/auth/password-reset/request', {
      method: 'POST',
      body: payload,
      schema: passwordResetAcceptedSchema,
    });
  },
  /**
   * Complete the reset by trading a single-use token for a fresh
   * AuthResponse.  On success the device is logged in and every
   * outstanding session for the user is invalidated server-side
   * (SPEC R7).
   */
  confirmPasswordReset(payload: PasswordResetConfirmPayload): Promise<AuthResponse> {
    // Mints a real session for an existing user; BUG-API-017 rejects
    // ``user_id == 0`` here too.
    return request<AuthResponse>('/auth/password-reset/confirm', {
      method: 'POST',
      body: payload,
      schema: loginAuthResponseSchema,
    });
  },
  /**
   * "This wasn't me" -- cancel a still-live token.  Returns 204 with
   * no body, regardless of whether the token was real (SPEC R4).
   */
  cancelPasswordReset(payload: PasswordResetCancelPayload): Promise<void> {
    return request<void>('/auth/password-reset/cancel', {
      method: 'POST',
      body: payload,
    });
  },
};

export type WorkshopLinkStatus = WorkshopLinkStatusT;
export type WorkshopSignInOffer = NonNullable<WorkshopLinkStatusT['sign_in']>;

/** A finished Workshop sign-in: worth nothing once the server has used it. */
export interface WorkshopSignIn {
  code: string;
  code_verifier: string;
  redirect_uri: string;
}

/** Named once and composed at each call, for the reason ``VAULT_RESOURCE`` is. */
const WORKSHOP_RESOURCE = 'workshop-link';

/** The link between this account and a Workshop account (#4058, ADR 0016). */
export const workshopLink = {
  read(token?: string): Promise<WorkshopLinkStatus> {
    return request<WorkshopLinkStatus>(`/auth/${WORKSHOP_RESOURCE}`, {
      token,
      schema: workshopLinkStatusSchema,
    });
  },
  /** Link whoever finished ``signIn`` to the account ``token`` belongs to. */
  link(signIn: WorkshopSignIn, token?: string): Promise<void> {
    return request<void>(`/auth/${WORKSHOP_RESOURCE}`, {
      method: 'POST',
      token,
      body: { sign_in: signIn },
    });
  },
  unlink(token?: string): Promise<void> {
    return request<void>(`/auth/${WORKSHOP_RESOURCE}`, { method: 'DELETE', token });
  },
  /** Let Habit Goblin see this account's habits and check them off (#4186). */
  allowHabits(token?: string): Promise<void> {
    return request<void>(`/auth/${WORKSHOP_RESOURCE}/habits`, { method: 'PUT', token });
  },
  stopHabits(token?: string): Promise<void> {
    return request<void>(`/auth/${WORKSHOP_RESOURCE}/habits`, { method: 'DELETE', token });
  },
};

/** Inbound payload for ``PUT /users/me/timezone`` (issue #261). */
export interface TimezoneUpdatePayload {
  timezone: string;
}

/** The receipt ``DELETE /users/me`` returns once an account is gone. */
export type AccountDeletionReceipt = AccountDeletionReceiptT;
export type CopyLocation = CopyLocationT;
export type JournalErasureReceipt = JournalErasureReceiptT;

/** The whole archive ``GET /users/me/export`` streams back. */
export type DataExportArchive = DataExportArchiveT;

/**
 * How long an export may take before the client gives up.
 *
 * Deliberately far above the default: the request is proportional to how much
 * the person has written, and the account this feature exists for is the one
 * with the most in it. A timeout tuned for a list endpoint would fail exactly
 * the user the feature is for.
 */
const EXPORT_TIMEOUT_MS = 120_000;

/**
 * How long a vault export may take: longer again, because it is a page of the
 * vault per round trip, each of which may carry megabytes of the person's own
 * documents. Still finite, so a vault that never stops answering cannot hold
 * the screen forever.
 */
const VAULT_EXPORT_TIMEOUT_MS = 300_000;

/**
 * Confirmation body for ``DELETE /users/me``: the caller retypes their own
 * address. A boolean the client could synthesise would make an accidental
 * request indistinguishable from a deliberate one.
 */
export interface AccountDeletionPayload {
  confirm_email: string;
}

// User profile client
export const users = {
  /**
   * Update the authenticated caller's IANA timezone (issue #261).
   *
   * The server applies the same trust-boundary rules as signup: an
   * unknown or oversized name is rejected with 422 and blank input
   * coerces to ``"UTC"``.  On success the caller should push the echoed
   * zone into ``AuthContext.setUserTimezone`` so user-local helpers
   * (Habit stats, streaks, weekday charts) pick it up immediately.
   */
  updateMyTimezone(payload: TimezoneUpdatePayload, token?: string): Promise<TimezoneReadT> {
    return request<TimezoneReadT>('/users/me/timezone', {
      method: 'PUT',
      body: payload,
      token,
      schema: timezoneReadSchema,
    });
  },
  /**
   * Erase the authenticated caller's account and personal data.
   *
   * Attempted exactly once. ``DELETE`` is normally in the retry set — deleting
   * a habit twice is deleting it once — but this one is irreversible rather
   * than merely idempotent, so ``retry: false`` keeps a lost response from
   * becoming a second attempt that lands on an account that is no longer
   * there and reports a 401 as if nothing had happened.
   *
   * The subject is resolved from the JWT alone, so this can only ever reach
   * the caller's own account. On success the caller MUST clear the local
   * session — the token it used is already dead server-side.
   */
  deleteMyAccount(
    payload: AccountDeletionPayload,
    token?: string,
  ): Promise<AccountDeletionReceipt> {
    return request<AccountDeletionReceipt>('/users/me', {
      method: 'DELETE',
      body: payload,
      token,
      schema: accountDeletionReceiptSchema,
      retry: false,
    });
  },
  /**
   * Download everything the caller has written, as one JSON archive.
   *
   * The subject is resolved from the JWT alone, so this can only ever return
   * the caller's own data. The server streams it; this client buffers what
   * arrives, which is the trade a mobile client makes anyway in order to hand
   * the result to the file system.
   */
  exportMyData(token?: string): Promise<DataExportArchive> {
    return request<DataExportArchive>('/users/me/export', {
      token,
      schema: dataExportArchiveSchema,
      timeoutMs: EXPORT_TIMEOUT_MS,
    });
  },
  /**
   * Download the caller's journal as Markdown -- the half a person can read.
   *
   * ``responseType: 'text'`` because the body is Markdown, not JSON: the
   * default parse would throw on a completely healthy response.
   */
  exportMyJournalAsMarkdown(token?: string): Promise<string> {
    return request<string>('/users/me/export/journal.md', {
      token,
      responseType: 'text',
      timeoutMs: EXPORT_TIMEOUT_MS,
    });
  },
  /**
   * Download what the caller's Creek Vault holds of theirs (#3579), as text.
   *
   * Text rather than parsed JSON, so the file saved is byte-for-byte what the
   * server streamed -- including one cut off mid-stream, which a parse would
   * throw away and the person may still want. The vault is resolved from the
   * JWT alone; a vault that cannot answer is an ``ApiError`` whose ``detail``
   * says why (``vault_unavailable``, ``vault_export_needs_update``, ...).
   */
  exportMyVault(token?: string): Promise<string> {
    return request<string>('/users/me/export/vault', {
      token,
      responseType: 'text',
      timeoutMs: VAULT_EXPORT_TIMEOUT_MS,
    });
  },
};

// Depth-preferences types and client (you-choose-your-depth ring toggles)

/** The four optional-depth ring toggles (mirrors the backend response). */
export type DepthPreferences = DepthPreferencesT;

/** Partial update body — only the flipped rings are sent. */
export type DepthPreferencesUpdate = Partial<DepthPreferences>;

// Responses are validated via ``depthPreferencesSchema`` so a mis-shaped
// payload (e.g. a non-boolean toggle) raises ApiValidationError rather than
// silently corrupting a ring flag. The route has no trailing slash — the
// backend serves ``/depth-preferences`` directly (no 307 redirect).
const depthPreferencesResponseSchema =
  depthPreferencesSchema as unknown as z.ZodType<DepthPreferences>;

export const depthPreferences = {
  /** Read the caller's current ring toggles. */
  get(token?: string): Promise<DepthPreferences> {
    return request<DepthPreferences>('/depth-preferences', {
      token,
      schema: depthPreferencesResponseSchema,
    });
  },
  /**
   * Flip one or more rings. The partial is sent verbatim; the server echoes
   * the FULL four-key state back, so callers get the authoritative post-update
   * snapshot rather than the subset they sent.
   */
  update(partial: DepthPreferencesUpdate, token?: string): Promise<DepthPreferences> {
    return request<DepthPreferences>('/depth-preferences', {
      method: 'PATCH',
      body: partial,
      token,
      schema: depthPreferencesResponseSchema,
    });
  },
};

// Per-account UI flags (server-owned one-time UI state, e.g. hasSeenWelcome)

/** Full UI-flags state (mirrors the backend response). */
export type UiFlags = UiFlagsT;

/** Partial update body — only the flipped flags are sent. */
export type UiFlagsUpdate = Partial<UiFlags>;

// Responses are validated via ``uiFlagsSchema`` so a mis-shaped payload (e.g. a
// non-boolean flag) raises ApiValidationError rather than silently corrupting a
// flag. The route has no trailing slash — the backend serves ``/ui-flags``
// directly (no 307 redirect).
const uiFlagsResponseSchema = uiFlagsSchema as unknown as z.ZodType<UiFlags>;

export const uiFlags = {
  /** Read the caller's current UI flags. */
  get(token?: string): Promise<UiFlags> {
    return request<UiFlags>('/ui-flags', {
      token,
      schema: uiFlagsResponseSchema,
    });
  },
  /**
   * Flip one or more flags. The partial is sent verbatim; the server echoes the
   * FULL state back, so callers get the authoritative post-update snapshot
   * rather than the subset they sent.
   */
  update(partial: UiFlagsUpdate, token?: string): Promise<UiFlags> {
    return request<UiFlags>('/ui-flags', {
      method: 'PATCH',
      body: partial,
      token,
      schema: uiFlagsResponseSchema,
    });
  },
};

// Corpus consent (which kinds of material may be sorted into the corpus)

/** What an account has currently decided about one source. */
export type CorpusConsent = CorpusConsentT;

// Validated at the edge so a decision that arrived as something other than a
// boolean raises ApiValidationError rather than rendering as a switch position
// nobody chose. Neither path has a trailing slash — the router mounts
// ``/corpus/consent`` directly, so a slash would cost a 307 on every read.
const corpusConsentListResponseSchema =
  corpusConsentListSchema as unknown as z.ZodType<CorpusConsentListT>;
const corpusConsentResponseSchema = corpusConsentSchema as unknown as z.ZodType<CorpusConsent>;

export const corpusConsent = {
  /**
   * Every source and what the caller has decided about it, decided or not.
   *
   * The envelope is unwrapped here so callers hold the list the backend
   * ordered; the order is the ontology's own, and re-sorting it client-side
   * would put the surface's rows in an order nothing owns.
   */
  async list(token?: string): Promise<CorpusConsent[]> {
    const response = await request<CorpusConsentListT>('/corpus/consent', {
      token,
      schema: corpusConsentListResponseSchema,
    });
    return response.sources;
  },
  /**
   * Record one decision and return the state it produced.
   *
   * Deliberately not retried. The verb is idempotent — re-sending an answer
   * already on the record appends nothing — but a withdrawal deletes that
   * source's fragments, and a request whose response was lost is one a person
   * should be told about rather than one the client silently sends again.
   */
  set(source: string, granted: boolean, token?: string): Promise<CorpusConsent> {
    return request<CorpusConsent>(`/corpus/consent/${encodeURIComponent(source)}`, {
      method: 'PUT',
      body: { granted },
      token,
      schema: corpusConsentResponseSchema,
      retry: false,
    });
  },
};

// Corpus invitation (whether to offer the consent decision after a reflection)

/** Whether to offer the corpus decision now, and what the account last chose. */
export type CorpusInvitation = CorpusInvitationT;

const corpusInvitationResponseSchema =
  corpusInvitationSchema as unknown as z.ZodType<CorpusInvitation>;

export const corpusInvitation = {
  /**
   * Whether the invitation may be shown right now.
   *
   * Validated at the edge so a drifted ``offer`` raises ``ApiValidationError``
   * rather than rendering a note nobody decided to show. No trailing slash --
   * the router mounts ``/corpus/invitation`` directly, so a slash would cost a
   * 307 on every read.
   */
  status(token?: string): Promise<CorpusInvitation> {
    return request<CorpusInvitation>('/corpus/invitation', {
      token,
      schema: corpusInvitationResponseSchema,
    });
  },
  /**
   * Set the invitation aside: ``false`` is "not now", ``true`` is "do not ask
   * again".
   *
   * Deliberately not retried, like ``corpusConsent.set``. Re-sending a decline
   * is harmless to the record -- the server keeps the firmer answer -- but a
   * retry loop hanging off a declinable note is how a quiet surface becomes a
   * chatty one, and a lost response here costs the person nothing: the note
   * has already gone from the screen.
   */
  dismiss(doNotAskAgain: boolean, token?: string): Promise<CorpusInvitation> {
    return request<CorpusInvitation>('/corpus/invitation', {
      method: 'PUT',
      body: { do_not_ask_again: doNotAskAgain },
      token,
      schema: corpusInvitationResponseSchema,
      retry: false,
    });
  },
};

// Private vault (an optional space of the user's own, holding a copy of entries)

/** Whether an account has a vault attached, and where it points. */
export type VaultConnection = VaultConnectionT;

/**
 * What connecting a vault takes: where it lives, and the key it issued.
 *
 * An interface rather than a Zod schema on purpose — the credential is sent and
 * never read back, so there is nothing on the response side to validate, and a
 * schema export naming the field would list it wherever schemas are enumerated.
 */
export interface VaultConnectionPayload {
  vault_url: string;
  api_key: string;
}

// Validated at the edge so a drifted ``connected`` raises ApiValidationError
// rather than rendering as a connection state nobody is in. No trailing slash:
// the router mounts ``/vault/connection`` directly, so one would cost a 307.
const vaultConnectionSchema =
  vaultConnectionResponseSchema as unknown as z.ZodType<VaultConnection>;

/** What one on-demand check of this account's vault found, and when (#3406). */
export type VaultReachabilityAnswer = VaultReachabilityT;

const vaultReachabilitySchema =
  vaultReachabilityResponseSchema as unknown as z.ZodType<VaultReachabilityAnswer>;

/** The "Your vault" dashboard's one read (``GET /vault/pipeline``, #3775). */
export type VaultPipeline = VaultPipelineT;
/** One upload receipt on the dashboard. */
export type UploadReceipt = UploadReceiptT;
/** One ontologization pass adepthood drove on the vault. */
export type StageRun = StageRunT;
/** One ontology folder in the vault. */
export type VaultFolder = VaultFolderT;
/** One recent upload as Creek reports it, with its stage trail. */
export type VaultDocument = VaultDocumentT;

/** Where the dashboard's next page of receipts starts (``?before=``), or the first page. */
export interface VaultPipelineQuery {
  before?: number;
}

const vaultPipelineResponseSchema = vaultPipelineSchema as unknown as z.ZodType<VaultPipeline>;

/** What "Try to fix now" did (``POST /vault/pipeline/run``): one pass was queued. */
export type VaultPipelineRun = VaultPipelineRunT;

const vaultPipelineRunSchema =
  vaultPipelineRunResponseSchema as unknown as z.ZodType<VaultPipelineRun>;

/** A rung of the ladder one stage row's button may launch on its own. */
export type VaultPipelineStage = VaultPipelineStageRunT['stage'];
/** What one stage row's "Retry" / "Complete" did: that stage is going. */
export type VaultPipelineStageRun = VaultPipelineStageRunT;

const vaultPipelineStageRunSchema =
  vaultPipelineStageRunResponseSchema as unknown as z.ZodType<VaultPipelineStageRun>;

/** Your Corpus's Praxis pages (``GET /vault/praxis``, #3908). */
export type VaultPraxisList = VaultPraxisListT;
/** One Praxis page's listing fields. */
export type VaultPraxisPage = VaultPraxisPageT;
/** One Praxis page and its markdown (``GET /vault/praxis/{praxis_id}``). */
export type VaultPraxisDetail = VaultPraxisDetailT;

const vaultPraxisListResponseSchema =
  vaultPraxisListSchema as unknown as z.ZodType<VaultPraxisList>;
const vaultPraxisDetailResponseSchema =
  vaultPraxisDetailSchema as unknown as z.ZodType<VaultPraxisDetail>;

const connectedAgentsSchema = z.array(connectedAgentSchema) as unknown as z.ZodType<
  ConnectedAgentT[]
>;

const agentActivitySchema = agentActivityResponseSchema as unknown as z.ZodType<AgentActivityT>;
const accessLogSchema = accessLogResponseSchema as unknown as z.ZodType<AccessLogT>;
const operatorGrantResponseSchema = operatorGrantSchema as unknown as z.ZodType<OperatorGrantT>;
const operatorGrantsSchema = z.array(operatorGrantSchema) as unknown as z.ZodType<OperatorGrantT[]>;

/**
 * The vault resource all three verbs address, named once instead of spelled
 * three times.
 *
 * Composed at each call site rather than passed as a whole path, because the
 * journey-ledger gate reads a route off the call itself and cannot follow an
 * identifier standing in for one: ``/vault/${VAULT_RESOURCE}`` registers as
 * ``/vault/*``, which is what it matches the three declared verbs against.
 */
const VAULT_RESOURCE = 'connection';

export const vault = {
  /**
   * Whether this account has a vault attached, and its address if so.
   *
   * The route answers every account rather than 404ing an unconnected one, so
   * the screen renders the offer straight from the reply instead of from an
   * error it first has to recognise as "nothing here yet".
   */
  connection(token?: string): Promise<VaultConnection> {
    return request<VaultConnection>(`/vault/${VAULT_RESOURCE}`, {
      token,
      schema: vaultConnectionSchema,
    });
  },
  /**
   * Attach a vault, replacing whatever was attached before.
   *
   * Deliberately not retried. The verb is idempotent, but the body carries a
   * credential: a request whose response was lost is one the person should be
   * told about rather than one the client quietly sends a second time.
   */
  connect(payload: VaultConnectionPayload, token?: string): Promise<VaultConnection> {
    return changingVaultBinding(
      request<VaultConnection>(`/vault/${VAULT_RESOURCE}`, {
        method: 'PUT',
        body: payload,
        token,
        schema: vaultConnectionSchema,
        retry: false,
      }),
    );
  },
  /**
   * Ask this account's own vault, once, whether it answers right now (#3406).
   *
   * Deliberately not retried: each call is one handshake that can wake a
   * stopped vault, the server budgets them per account, and a person who
   * pressed once should see one answer. No body -- the server resolves the
   * vault from the session alone.
   */
  checkReachability(token?: string): Promise<VaultReachabilityAnswer> {
    return request<VaultReachabilityAnswer>(`/vault/${VAULT_RESOURCE}/check`, {
      method: 'POST',
      token,
      schema: vaultReachabilitySchema,
      retry: false,
    });
  },
  /**
   * This account's upload receipts, the passes run over its vault, and the
   * vault's own folders and stages (#3775), for the "Your vault" dashboard.
   *
   * Always a 200 that says why Creek's half is missing when it is, so the
   * screen renders a sentence rather than an error. Read-only and owner-only:
   * the account is the session's, and the one thing a caller may pass is the
   * cursor into its own receipts. No trailing slash.
   */
  pipeline(query: VaultPipelineQuery = {}, token?: string): Promise<VaultPipeline> {
    const params = new URLSearchParams();
    if (query.before !== undefined) params.set('before', String(query.before));
    const qs = params.toString();
    return request<VaultPipeline>(`/vault/pipeline${qs ? `?${qs}` : ''}`, {
      token,
      schema: vaultPipelineResponseSchema,
      timeoutMs: VAULT_READ_TIMEOUT_MS,
    });
  },
  /**
   * "Try to fix now": queue one pass over the whole ladder for this account's
   * own vault, past every stage window. A 202 once queued; the pass runs on
   * the server, and :meth:`pipeline` shows it going. A pass already going is a
   * 409 ``pipeline_already_running``; a vault that cannot take one is a 409 or
   * 503 with its own ``detail``. Deliberately not retried: each press may cost
   * a whole clustering pass, and the server budgets presses per account.
   */
  runPipeline(token?: string): Promise<VaultPipelineRun> {
    return request<VaultPipelineRun>('/vault/pipeline/run', {
      method: 'POST',
      token,
      schema: vaultPipelineRunSchema,
      retry: false,
    });
  },
  /**
   * One stage row's "Retry" / "Complete": queue that stage alone for this
   * account's own vault. A 202 says it is going -- ``started``, or
   * ``already_running`` when it already was -- and :meth:`pipeline` shows it.
   * Another stage going is a 409 ``pipeline_already_running``; a stage that
   * reads what an earlier one has not finished is a 409
   * ``stage_waiting_on_earlier``. Not retried, for the reason
   * :meth:`runPipeline` is not. ``useKey`` is the owner's yes to their own key
   * for this press (#3815); the server spends it on a classification only.
   */
  async runPipelineStage(
    stage: VaultPipelineStage,
    token?: string,
    { useKey = false }: KeyConsent = {},
  ): Promise<VaultPipelineStageRun> {
    const headers = await consentedKeyHeaders(useKey, token);
    return request<VaultPipelineStageRun>(`/vault/pipeline/stages/${stage}/run`, {
      method: 'POST',
      headers,
      token,
      schema: vaultPipelineStageRunSchema,
      retry: false,
    });
  },
  /**
   * Every Praxis page this account's own vault admits (#3908), each saying who
   * made its two judgments. Always a 200: ``vault_status`` says why there is no
   * list when there is none. Read-only; no trailing slash. ``entryId`` narrows
   * it to the pages that go with one journal entry (#4210).
   */
  praxis({ entryId, token }: { entryId?: number; token?: string } = {}): Promise<VaultPraxisList> {
    const path = entryId === undefined ? '/vault/praxis' : `/vault/praxis?entry_id=${entryId}`;
    return request<VaultPraxisList>(path, {
      token,
      schema: vaultPraxisListResponseSchema,
      timeoutMs: VAULT_READ_TIMEOUT_MS,
    });
  },
  /**
   * One Praxis page and its markdown. A 404 ``praxis_not_available`` is a page
   * the vault will not serve -- not a deleted one; a 503 ``vault_unavailable``
   * is a vault that could not be reached.
   */
  praxisPage(praxisId: string, token?: string): Promise<VaultPraxisDetail> {
    return request<VaultPraxisDetail>(`/vault/praxis/${encodeURIComponent(praxisId)}`, {
      token,
      schema: vaultPraxisDetailResponseSchema,
      timeoutMs: VAULT_READ_TIMEOUT_MS,
    });
  },
  /** Detach the vault. Idempotent, and a 204 whether one was attached or not. */
  disconnect(token?: string): Promise<void> {
    return changingVaultBinding(
      request<void>(`/vault/${VAULT_RESOURCE}`, { method: 'DELETE', token }),
    );
  },
  /**
   * Every agent this account approved for its vault and has not stopped,
   * newest approval first (#3534). An empty list for nobody yet, never a 404.
   */
  agents(token?: string): Promise<ConnectedAgent[]> {
    return request<ConnectedAgent[]>('/vault/agents', { token, schema: connectedAgentsSchema });
  },
  /**
   * Stop one agent: its next sign-in is refused, so it loses the vault within
   * one access-token lifetime. Idempotent -- a 204 again for one already
   * stopped -- and a 404 for an id that is not this account's.
   */
  revokeAgent(agentId: number, token?: string): Promise<void> {
    return request<void>(`/vault/agents/${agentId}`, { method: 'DELETE', token });
  },
  /**
   * What agents asked this account's vault for, newest first, at most
   * ``limit`` calls (#3535), read live from the vault. Always a 200: a vault
   * that could not be read is ``status: 'unavailable'`` with no rows. Settings
   * now shows "Who has read your Corpus" (``accessLog``) in its place; this
   * read stays for the live-vault journey that pins the route.
   */
  agentActivity(limit: number, token?: string): Promise<AgentActivity> {
    return request<AgentActivity>(`/vault/agents/activity?limit=${limit}`, {
      token,
      schema: agentActivitySchema,
    });
  },
  /**
   * Who has read this account's Corpus, newest first, from the app's own
   * append-only copy of the vault's access log (#3886). ``before`` pages back;
   * ``since`` is the ``seq`` of the head this device remembers, and asks for
   * that head's row and the rows after it, for the device's own check.
   */
  accessLog(query: AccessLogQuery, token?: string): Promise<AccessLog> {
    const params = new URLSearchParams({ limit: String(query.limit) });
    if (query.before !== undefined) params.set('before', String(query.before));
    if (query.since !== undefined) params.set('since', String(query.since));
    return request<AccessLog>(`/vault/access-log?${params.toString()}`, {
      token,
      schema: accessLogSchema,
    });
  },
  /**
   * Every support-access grant this account has had, newest first, with any
   * operator note verbatim (#3887).
   */
  operatorGrants(token?: string): Promise<OperatorGrant[]> {
    return request<OperatorGrant[]>('/vault/operator-grants', {
      token,
      schema: operatorGrantsSchema,
    });
  },
  /** "Let support look at my Corpus" for 2, 8 or 24 hours: open at once. */
  giveSupportAccess(hours: number, token?: string): Promise<OperatorGrant> {
    return request<OperatorGrant>('/vault/operator-grants', {
      method: 'POST',
      body: { hours },
      token,
      schema: operatorGrantResponseSchema,
    });
  },
  /** Let the operator's pending request -- the account's standing grant -- open now. */
  approveOperatorGrant(token?: string): Promise<OperatorGrant> {
    return request<OperatorGrant>('/vault/operator-grants/standing/approve', {
      method: 'POST',
      token,
      schema: operatorGrantResponseSchema,
    });
  },
  /** Decline the operator's pending request: it ends without opening. */
  declineOperatorGrant(token?: string): Promise<OperatorGrant> {
    return request<OperatorGrant>('/vault/operator-grants/standing/decline', {
      method: 'POST',
      token,
      schema: operatorGrantResponseSchema,
    });
  },
  /** "Stop now": an open grant ends at once. */
  stopOperatorGrant(grantId: string, token?: string): Promise<OperatorGrant> {
    return request<OperatorGrant>(`/vault/operator-grants/${encodeURIComponent(grantId)}/stop`, {
      method: 'POST',
      token,
      schema: operatorGrantResponseSchema,
    });
  },
};

/** One support-access grant, as its owner sees it. */
export type OperatorGrant = OperatorGrantT;

/** A page of "Who has read your Corpus" and where the device's head is. */
export interface AccessLogQuery {
  readonly limit: number;
  readonly before?: number;
  readonly since?: number;
}

/** One agent that may read this account's vault, as Settings lists it. */
export type ConnectedAgent = ConnectedAgentT;

/** What agents asked this account's vault for, read live. */
export type AgentActivity = AgentActivityT;

/** Who has read this account's Corpus, and the chain to check it. */
export type AccessLog = AccessLogT;

/** One read in that list. */
export type AccessLogRow = AccessLog['rows'][number];

/** Secret-free state returned by Adepthood's Creek activation proxy. */
export type VaultActivation = VaultActivationT;

const activationSchema = vaultActivationResponseSchema as unknown as z.ZodType<VaultActivation>;

/**
 * Explicit, resumable provider-managed Creek allocation operations. Each step
 * may bind a managed vault, so each forgets the vendor answer (#3484).
 */
export const vaultActivation = {
  status(token?: string): Promise<VaultActivation> {
    return request<VaultActivation>('/vault/activation', { token, schema: activationSchema });
  },
  activate(token?: string): Promise<VaultActivation> {
    return changingVaultBinding(
      request<VaultActivation>('/vault/activation', {
        method: 'POST',
        token,
        schema: activationSchema,
        retry: false,
      }),
    );
  },
  retry(token?: string): Promise<VaultActivation> {
    return changingVaultBinding(
      request<VaultActivation>('/vault/activation/retry', {
        method: 'POST',
        token,
        schema: activationSchema,
        retry: false,
      }),
    );
  },
  recover(token?: string): Promise<VaultActivation> {
    return changingVaultBinding(
      request<VaultActivation>('/vault/activation/recover', {
        method: 'POST',
        token,
        schema: activationSchema,
        retry: false,
      }),
    );
  },
};

// Private beta feedback (#2897 intake contract; #2898 reporter; #2899 seam verification; #2900 inbox)

/** What kind of report a tester is filing. Mirrors the published enum component. */
export type FeedbackCategory = 'broken' | 'confusing' | 'idea' | 'praise';

/** What the reported thing cost the person reporting it. */
export type FeedbackImpact = 'blocked' | 'can_continue' | 'cosmetic' | 'not_applicable';

/**
 * The screen a report was filed from. Mirrors the closed `FeedbackScreen`
 * component: the server refuses any other token, however token-shaped.
 */
export type FeedbackScreen =
  | 'app.unknown'
  | 'course.reader'
  | 'habits.grid'
  | 'journal.shelf'
  | 'map.stages'
  | 'practice.player'
  | 'settings.hub';

/** The control that opened the composer. Mirrors the closed `FeedbackControl` component. */
export type FeedbackControl = 'settings.row.send_feedback' | 'shell.header.send_feedback';

/**
 * The allowlisted diagnostic envelope — seven fields, and no eighth.
 *
 * The server publishes this component with `additionalProperties: false`, so an
 * extra key is a 422 rather than a silently trimmed field. Nothing here is free
 * text: `screen` and `control` are closed vocabularies, which is what makes a
 * URL, a stack trace, a pasted log or a phrase dressed as a token impossible to
 * spell in them.
 */
export interface FeedbackContext {
  screen: FeedbackScreen;
  control?: FeedbackControl;
  platform: 'android' | 'ios' | 'web';
  app_build: string;
  viewport_class: 'compact' | 'expanded' | 'regular';
  locale?: string;
  correlation_id?: string;
}

/** One submitted report. Carries no idempotency field — that is a header. */
export interface FeedbackCreate {
  category: FeedbackCategory;
  impact: FeedbackImpact;
  summary: string;
  intent?: string;
  expected?: string;
  actual?: string;
  context: FeedbackContext;
}

/** What comes back: a public reference and how the report was filed. */
export interface FeedbackReceipt {
  public_id: string;
  category: FeedbackCategory;
  impact: FeedbackImpact;
  created_at: string;
}

/**
 * Submit a beta report, and read back the receipt for one.
 *
 * `submit` takes the idempotency key as a header rather than a body field,
 * matching `POST /practice-sessions` and `POST /v1/goal-completions`: a retry
 * under the same key resolves to the report already stored rather than filing a
 * second one. Automatic retry is left on for exactly that reason -- with a key
 * present, a retried submit is safe by construction.
 *
 * The key is REQUIRED. An unkeyed POST always inserts a new row, so a lost
 * response followed by any retry -- automatic or a second press -- would file
 * the report twice. The reporter (#2898) mints one key per draft and persists it
 * with the draft, so it survives remounts and restarts.
 *
 * Both calls validate against `feedbackReceiptSchema`: the reporter shows
 * `public_id` as the tester's confirmation, so a reference that does not match
 * the published pattern is an `ApiValidationError`, never something displayed.
 */
export const feedback = {
  submit(report: FeedbackCreate, idempotencyKey: string, token?: string): Promise<FeedbackReceipt> {
    return request<FeedbackReceipt>('/feedback/', {
      method: 'POST',
      body: report,
      token,
      headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
      schema: feedbackReceiptSchema,
    });
  },
  receipt(publicId: string, token?: string): Promise<FeedbackReceipt> {
    return request<FeedbackReceipt>(`/feedback/${publicId}/receipt`, {
      token,
      schema: feedbackReceiptSchema,
    });
  },
};

// Admin beta feedback triage (#2900) -- operator-only; see backend routers/admin_feedback.py

export type {
  AdminCapabilitiesT,
  FeedbackIssueDraftT,
  FeedbackOperatorNoteT,
  FeedbackStatusT,
  FeedbackTriageDetailT,
  FeedbackTriageSummaryT,
} from './schemas';

/** The inbox filters. Every one supplied narrows the list; they AND together. */
export interface FeedbackInboxFilters {
  status?: FeedbackStatusT;
  category?: FeedbackCategory;
  impact?: FeedbackImpact;
  screen?: string;
  app_build?: string;
  /** Inclusive lower bound, ISO-8601 with an offset. */
  created_from?: string;
  /** Exclusive upper bound, ISO-8601 with an offset. */
  created_before?: string;
}

/**
 * What an operator sends to draft an issue: their own title and summary, and
 * which of their notes to quote. The reporter's words are never part of a
 * draft; the server refuses a request without the operator's text.
 */
export interface FeedbackDraftRequest {
  title: string;
  summary: string;
  noteIds: number[];
}

/** The page window the inbox reads. */
export interface FeedbackInboxWindow {
  limit: number;
  offset: number;
}

const feedbackInboxPageSchema = pageSchema(feedbackTriageSummarySchema);

/** One audited change, as the command route accepts it. */
type FeedbackTriageCommand =
  | { action: 'transition'; status: FeedbackStatusT }
  | { action: 'link_duplicate'; target_public_id: string }
  | { action: 'unlink_duplicate' }
  | { action: 'add_note'; body: string };

/** The inbox query string: only the filters that were actually set, plus the window. */
function inboxQuery(filters: FeedbackInboxFilters, window: FeedbackInboxWindow): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === 'string' && value !== '') params.set(key, value);
  }
  params.set('limit', String(window.limit));
  params.set('offset', String(window.offset));
  return params.toString();
}

/** Send one triage command; every command answers with the report as it now stands. */
function actOnReport(
  publicId: string,
  command: FeedbackTriageCommand,
  token?: string,
): Promise<FeedbackTriageDetailT> {
  return request<FeedbackTriageDetailT>(`/admin/feedback/${publicId}/actions`, {
    method: 'POST',
    body: command,
    token,
    schema: feedbackTriageDetailSchema,
    // A command is one audited change; a lost response is reported, not replayed
    // into a second event (or, for a transition, a 409 that reads as a refusal).
    retry: false,
  });
}

/**
 * The operator's beta feedback inbox. Every route is admin-only on the server;
 * a non-admin gets 403 ``admin_required`` from each of them.
 *
 * ``capabilities`` is the ONLY way the client learns it may show the inbox: a
 * 200 means yes, a 401 or 403 means no. Nothing here reads a role from a token.
 * ``draft`` renders Markdown from the operator's own words and returns it;
 * nothing is published anywhere.
 */
export const adminFeedback = {
  capabilities(token?: string): Promise<AdminCapabilitiesT> {
    return request<AdminCapabilitiesT>('/admin/capabilities', {
      token,
      schema: adminCapabilitiesSchema,
    });
  },
  list(
    filters: FeedbackInboxFilters,
    window: FeedbackInboxWindow,
    token?: string,
  ): Promise<Page<FeedbackTriageSummaryT>> {
    return request<Page<FeedbackTriageSummaryT>>(`/admin/feedback?${inboxQuery(filters, window)}`, {
      token,
      schema: feedbackInboxPageSchema,
    });
  },
  detail(publicId: string, token?: string): Promise<FeedbackTriageDetailT> {
    return request<FeedbackTriageDetailT>(`/admin/feedback/${publicId}`, {
      token,
      schema: feedbackTriageDetailSchema,
    });
  },
  transition(
    publicId: string,
    status: FeedbackStatusT,
    token?: string,
  ): Promise<FeedbackTriageDetailT> {
    return actOnReport(publicId, { action: 'transition', status }, token);
  },
  linkDuplicate(
    publicId: string,
    targetPublicId: string,
    token?: string,
  ): Promise<FeedbackTriageDetailT> {
    return actOnReport(
      publicId,
      { action: 'link_duplicate', target_public_id: targetPublicId },
      token,
    );
  },
  unlinkDuplicate(publicId: string, token?: string): Promise<FeedbackTriageDetailT> {
    return actOnReport(publicId, { action: 'unlink_duplicate' }, token);
  },
  addNote(publicId: string, body: string, token?: string): Promise<FeedbackTriageDetailT> {
    return actOnReport(publicId, { action: 'add_note', body }, token);
  },
  draft(
    publicId: string,
    { title, summary, noteIds }: FeedbackDraftRequest,
    token?: string,
  ): Promise<FeedbackIssueDraftT> {
    return request<FeedbackIssueDraftT>(`/admin/feedback/${publicId}/draft`, {
      method: 'POST',
      body: { title, summary, note_ids: noteIds },
      token,
      schema: feedbackIssueDraftSchema,
    });
  },
};
