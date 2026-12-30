/**
 * One document's whole journey: refuse it on device if it cannot be read or the
 * endpoint would not take it, otherwise encode it and hand it over, and answer
 * with the single settled status the run renders.
 *
 * **One route, and the destination is the server's answer.** `POST
 * /corpus/import` takes the document to the account's vault, or — for an
 * account the server finds no vault for — keeps nothing and answers
 * `vault_required` (#3016), so this module asks once and reads which answered. It never checks for a vault
 * itself and never re-sends a corpus answer to the vault surface: a second
 * caller with overlapping meaning is a second answer to a question the server
 * has already settled, and the day the two disagree the person is told
 * something untrue about where their writing is.
 *
 * Never throws. A seeding run is usually many documents at once, and one that
 * cannot be sent must cost the others nothing — so every failure becomes a
 * status here rather than an exception the loop has to survive.
 *
 * PRIVACY: the encoded document exists only inside this call, goes only into
 * the request body, and is never logged. The returned status carries none of it.
 */
import type { PickedDocument } from './pickSeedDocuments';
import { readSeedDocument } from './readSeedDocument';
import type { CorpusSeedStatus, SettledSeedStatus, VaultSeedStatus } from './seedRun';

import {
  corpus,
  DocumentUploadError,
  type VaultBundleMemberStatusT,
  type CorpusImportStatusT,
  type DocumentImportT,
  type ImportOnConflict,
  type JournalClassification,
  type UploadBundleMemberT,
  type UploadBundleT,
  type VaultUploadStatusT,
} from '@/api';
import { isDeviceKnownOffline } from '@/api/networkSignal';

/**
 * What an attempt said about the connection rather than the document (#3868):
 * the device was offline, the request's session had ended, or the request left
 * and no answer came back.
 */
export type SeedConnectionTrouble = 'offline' | 'session' | 'unreachable';

/** What one attempt at a document came to, as the run needs to know it. */
export interface SeedAttempt {
  /**
   * The settled outcome; `rate_limited` when the server asked for a pause, and
   * `vault_busy` when the vault did (#3770).
   */
  status: SettledSeedStatus;
  /**
   * Whether the run counts the request toward the upload pace. False for a
   * document refused on device, one never sent because the device was offline,
   * a 429, which the server's limiter does not count, and a busy vault, whose
   * wait is the vault's and is never charged against the pace (#3770).
   */
  answered: boolean;
  /**
   * For `rate_limited`, the server's `Retry-After` in seconds when it named one;
   * for `vault_busy` and `vault_unresponsive`, the `retry_after_seconds` the
   * answer named.
   */
  retryAfterSeconds: number | null;
  /**
   * Whether a request actually went to the server, whatever came back. False
   * only for a document decided on device. The run reads its vault's health
   * off the requests alone (#3853).
   */
  sent: boolean;
  /** Whether the server said a pass is going over the vault right now (#3855). */
  passRunning: boolean;
  /** Set when the attempt said something about the connection, not the document (#3868). */
  connection?: SeedConnectionTrouble;
  /**
   * The sibling name a `keep_both` answer landed under, when it differs from
   * the one sent (`notes (2).md`, #3992). Absent otherwise.
   */
  storedAs?: string;
  /**
   * A bundle's attempt only (#3993), and only when the vault answered for every
   * member: each member's own outcome, in declared order. `deferred` is a
   * member the vault's time budget never reached; nothing of it was kept, and
   * it goes again in a later bundle.
   */
  members?: readonly SeedMemberOutcome[];
}

/** One bundle member's outcome: a settled status, or deferred to a later bundle (#3993). */
export type SeedMemberOutcome = SettledSeedStatus | 'deferred';

/**
 * The writer's answer to a loose file whose name holds a different document
 * (#3992). Until they give one, a loose file is sent asking.
 */
export type SeedConflictAnswer = Exclude<ImportOnConflict, 'ask'>;

/** The 4xx range: the server's own answer that it turned the request away. */
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
/** A 4xx that says the server gave up waiting, not that it refused. */
const HTTP_REQUEST_TIMEOUT = 408;
/** The server refusing the request's credential: the session has ended. */
const HTTP_UNAUTHORIZED = 401;
/** The status the client gives a request that reached nothing at all. */
const HTTP_NO_RESPONSE = 0;

/**
 * The vault's outcomes in the run's own vocabulary. `accepted` is renamed
 * `ingested`; the others keep the wire word so the copy layer can say the
 * specific, actionable thing each one calls for.
 */
export const VAULT_SEED_STATUS: Readonly<Record<VaultUploadStatusT, VaultSeedStatus>> = {
  accepted: 'ingested',
  vault_unavailable: 'vault_unavailable',
  capability_unsupported: 'capability_unsupported',
  degraded: 'degraded',
  vault_busy: 'vault_busy',
  unsupported_source: 'unsupported_source',
  vault_unresponsive: 'vault_unresponsive',
  name_conflict: 'name_conflict',
  staged: 'staged',
};

/**
 * The corpus's outcomes, likewise. `stored` is renamed `in_corpus` so a row can
 * name where the document actually is; the rest keep the wire word.
 *
 * Total by construction: a ninth status the server starts answering with fails
 * to compile here rather than being rendered as somebody else's outcome.
 */
const CORPUS_SEED_STATUS: Record<CorpusImportStatusT, CorpusSeedStatus> = {
  stored: 'in_corpus',
  consent_required: 'consent_required',
  tier_refused: 'tier_refused',
  format_unreadable: 'format_unreadable',
  not_text: 'not_text',
  empty_document: 'empty_document',
  document_too_long: 'document_too_long',
  unclassified: 'unclassified',
  vault_required: 'vault_required',
};

/**
 * A member's own outcome in the run's words: a lone upload's status, renamed
 * as a lone upload's is, or deferred (#3993).
 */
const MEMBER_SEED_STATUS: Record<VaultBundleMemberStatusT, SeedMemberOutcome> = {
  accepted: 'ingested',
  capability_unsupported: 'capability_unsupported',
  degraded: 'degraded',
  unsupported_source: 'unsupported_source',
  deferred: 'deferred',
};

/** Whether an HTTP status is the server definitely turning the request away. */
function isDefiniteRefusal(status: number | null): boolean {
  return (
    status !== null &&
    status >= HTTP_CLIENT_ERROR_MIN &&
    status < HTTP_SERVER_ERROR_MIN &&
    status !== HTTP_REQUEST_TIMEOUT
  );
}

/**
 * Map a thrown import failure onto the run's vocabulary, bytes untouched.
 *
 * The upload is a single POST the client never retries, so a 4xx is the answer
 * to the only attempt there was: nothing was kept, and `failed` says so. Every
 * other failure -- a timeout, a dropped connection, a 5xx, a reply that could
 * not be read -- came after the document left the device, and the server may
 * already have kept it, so it settles as `unconfirmed` (#3239).
 */
function statusForError(error: unknown): SettledSeedStatus {
  if (!(error instanceof DocumentUploadError)) return 'unconfirmed';
  if (error.kind === 'too_large') return 'too_large';
  // The managed vault's request-size ceiling (#3051): refused before a byte
  // left the server, so nothing was kept -- and the same file can never fit,
  // so it is a refusal of this document, not a `failed` worth sending again.
  if (error.kind === 'managed_too_large') return 'managed_too_large';
  // A 429 is the server asking for a pause, not turning the document away
  // (#3556): nothing was kept, and the run waits it out before settling here.
  if (error.kind === 'rate_limited') return 'rate_limited';
  return isDefiniteRefusal(error.status) ? 'failed' : 'unconfirmed';
}

/**
 * Whether an unconfirmed failure was the connection's: no answer at all, the
 * client giving up, or a gateway or server error. A reply that came back and
 * could not be read is the server answering, so it is not.
 */
function isUnanswered(error: unknown): boolean {
  if (!(error instanceof DocumentUploadError) || error.status === null) return true;
  return (
    error.status === HTTP_NO_RESPONSE ||
    error.status === HTTP_REQUEST_TIMEOUT ||
    error.status >= HTTP_SERVER_ERROR_MIN
  );
}

/** What a failed request said about the connection, if anything (#3868). */
function connectionTrouble(
  error: unknown,
  status: SettledSeedStatus,
): SeedConnectionTrouble | undefined {
  if (error instanceof DocumentUploadError && error.status === HTTP_UNAUTHORIZED) return 'session';
  if (status === 'unconfirmed' && isUnanswered(error)) return 'unreachable';
  return undefined;
}

/** One failed request as an attempt: a 429 carries its wait and was not counted. */
function attemptForError(error: unknown): SeedAttempt {
  const status = statusForError(error);
  const connection = connectionTrouble(error, status);
  const sent = {
    sent: true,
    passRunning: false,
    ...(connection === undefined ? {} : { connection }),
  };
  if (status === 'rate_limited' && error instanceof DocumentUploadError) {
    return { status, answered: false, retryAfterSeconds: error.retryAfterSeconds, ...sent };
  }
  return { status, answered: true, retryAfterSeconds: null, ...sent };
}

/**
 * The level that never leaves the device (#4197). The server refuses it too,
 * before any vault is contacted; deciding it here is what makes "it stayed on
 * this device" true rather than only "nothing was kept".
 */
const DEVICE_ONLY_TIER: JournalClassification = 'intimate';

/** An attempt that never became a request. */
export function decidedOnDevice(status: SettledSeedStatus): SeedAttempt {
  return { status, answered: false, retryAfterSeconds: null, sent: false, passRunning: false };
}

/** The fields a lone import's answer and a bundle's share (#3993). */
type ImportAnswer = Pick<
  DocumentImportT & UploadBundleT,
  'destination' | 'vault_status' | 'corpus_status' | 'retry_after_seconds' | 'vault_pass_running'
>;

/**
 * The status a 202 settles on, read off the destination the server named.
 *
 * A destination whose own status field is missing is treated as `unconfirmed`
 * rather than guessed at from `stored`: the server took the request, and a body
 * that cannot say what happened to it cannot honestly be rendered as either
 * "kept" or "nothing was stored".
 */
function settledStatus(outcome: ImportAnswer): SettledSeedStatus {
  if (outcome.destination === 'vault') {
    const status = outcome.vault_status;
    return status === null || status === undefined ? 'unconfirmed' : VAULT_SEED_STATUS[status];
  }
  const status = outcome.corpus_status;
  return status === null || status === undefined ? 'unconfirmed' : CORPUS_SEED_STATUS[status];
}

/**
 * One 202 as an attempt. A busy vault is a wait the run takes, so it is not
 * charged against the pace and carries the wait it named (#3770). An
 * unresponsive vault is a wait too (#3852), but its request did reach the
 * server's limiter, so it is counted.
 */
function waitOrAnswer(outcome: ImportAnswer): SeedAttempt {
  const status = settledStatus(outcome);
  const sent = { sent: true, passRunning: outcome.vault_pass_running === true };
  const retryAfterSeconds = outcome.retry_after_seconds ?? null;
  if (status === 'vault_busy') {
    return { status, answered: false, retryAfterSeconds, ...sent };
  }
  if (status === 'vault_unresponsive') {
    return { status, answered: true, retryAfterSeconds, ...sent };
  }
  return { status, answered: true, retryAfterSeconds: null, ...sent };
}

/** One 202 as an attempt, with the name a `keep_both` landed under when it said one (#3992). */
function attemptForOutcome(outcome: DocumentImportT): SeedAttempt {
  const attempt = waitOrAnswer(outcome);
  const storedAs = outcome.stored_as;
  return typeof storedAs === 'string' && storedAs !== '' ? { ...attempt, storedAs } : attempt;
}

/**
 * What a document asks of a taken name (#3992): a folder file asks nothing,
 * because its identity is its path and a re-import updates in place; a loose
 * file carries the writer's answer, or asks when there is none yet.
 */
function conflictField(
  document: PickedDocument,
  answer: SeedConflictAnswer | undefined,
): { onConflict?: ImportOnConflict } {
  if (document.source) return {};
  return { onConflict: answer ?? 'ask' };
}

/**
 * Why a document is refused before it is opened, or null when it may go on.
 * One the device already skipped keeps its own reason (#3798), and a
 * device-only one goes nowhere, online or not (#4197).
 */
function refusedUnopened(
  document: PickedDocument,
  classification: JournalClassification,
): Parameters<typeof decidedOnDevice>[0] | null {
  if (document.skipped !== undefined) return document.skipped;
  if (!document.seedable) return 'unsupported_format';
  return classification === DEVICE_ONLY_TIER ? 'tier_refused' : null;
}

/**
 * Make one attempt at a document: refuse it on device, or send it once and read
 * the answer. Never retries and never waits; the run decides what a 429 costs.
 * Never throws, for the same reason {@link importSeedDocument} does not.
 *
 * `answer` is the writer's choice for a loose file whose name was taken
 * (#3992); without one a loose file is sent asking, so nothing is replaced
 * until they choose.
 *
 * `signal` takes back a request already on its way; only signing out uses it
 * (#3772). An aborted request settles as `unconfirmed`, but nobody reads it:
 * the queue that sent it has already been emptied.
 *
 * `contentBase64` is the document already read, for a bundle member that ends
 * up going alone (#3993): it is sent as it is rather than read a second time.
 */
export async function attemptSeedDocument(
  document: PickedDocument,
  classification: JournalClassification,
  runId?: string,
  signal?: AbortSignal,
  answer?: SeedConflictAnswer,
  contentBase64?: string,
): Promise<SeedAttempt> {
  const refused = refusedUnopened(document, classification);
  if (refused !== null) {
    return decidedOnDevice(refused);
  }
  // Checked before the file is opened (#3868): an offline device has no use
  // for its bytes, and the run holds the document until it is back online.
  // Only the platform's own signal counts; with none registered this is false
  // and the request goes.
  if (isDeviceKnownOffline()) {
    return { ...decidedOnDevice('offline'), connection: 'offline' };
  }
  const read =
    contentBase64 === undefined
      ? await readSeedDocument(document)
      : ({ kind: 'read', contentBase64 } as const);
  if (read.kind !== 'read') {
    return decidedOnDevice(read.kind);
  }
  try {
    const outcome = await corpus.importDocument({
      filename: document.name,
      contentBase64: read.contentBase64,
      classification,
      ...(document.source ? { source: document.source } : {}),
      ...conflictField(document, answer),
      ...(runId === undefined ? {} : { runId }),
      ...(signal === undefined ? {} : { signal }),
    });
    return attemptForOutcome(outcome);
  } catch (error: unknown) {
    return attemptForError(error);
  }
}

/**
 * Send one picked document to this account's corpus at the chosen tier and
 * report what became of it, in whichever destination's words applied. One
 * attempt: a 429 settles as `rate_limited` here, and waiting it out is the
 * run's to decide.
 */
export async function importSeedDocument(
  document: PickedDocument,
  classification: JournalClassification,
): Promise<SettledSeedStatus> {
  return (await attemptSeedDocument(document, classification)).status;
}

/** One packed bundle as the attempt sends it: its ZIP, its folder, and its members in order. */
export interface SeedBundleRequest {
  contentBase64: string;
  namespace: string;
  members: readonly string[];
}

/**
 * One member's outcome off its row. A row that is missing, names another path,
 * or states no status cannot vouch for the member, so it is unconfirmed: the
 * vault may have kept it, and sending it again updates in place.
 */
function memberOutcome(row: UploadBundleMemberT | undefined, path: string): SeedMemberOutcome {
  const status = row?.vault_status;
  if (row?.relative_path !== path || status === null || status === undefined) return 'unconfirmed';
  return MEMBER_SEED_STATUS[status];
}

/**
 * One bundle's 202 as an attempt. When the vault answered for every member the
 * attempt carries each member's outcome; otherwise the bundle-level status
 * answers for all of them, read exactly as a lone upload's (a wait, or final).
 */
function attemptForBundle(outcome: UploadBundleT, declared: readonly string[]): SeedAttempt {
  const attempt = waitOrAnswer(outcome);
  if (outcome.destination !== 'vault' || outcome.vault_status !== 'accepted') return attempt;
  return {
    ...attempt,
    members: declared.map((path, index) => memberOutcome(outcome.members[index], path)),
  };
}

/**
 * Make one attempt at a bundle of a folder's documents (#3993): send it once
 * and read the answer. Never retries, never waits and never throws, for the
 * reasons {@link attemptSeedDocument} does not. A folder member asks nothing
 * about a taken name: its identity is its path, and a re-import updates it.
 */
export async function attemptSeedBundle(
  bundle: SeedBundleRequest,
  classification: JournalClassification,
  runId: string,
  signal?: AbortSignal,
): Promise<SeedAttempt> {
  if (classification === DEVICE_ONLY_TIER) {
    return decidedOnDevice('tier_refused');
  }
  if (isDeviceKnownOffline()) {
    return { ...decidedOnDevice('offline'), connection: 'offline' };
  }
  try {
    const outcome = await corpus.importBundle({
      contentBase64: bundle.contentBase64,
      classification,
      namespace: bundle.namespace,
      members: bundle.members,
      runId,
      ...(signal === undefined ? {} : { signal }),
    });
    return attemptForBundle(outcome, bundle.members);
  } catch (error: unknown) {
    return attemptForError(error);
  }
}
