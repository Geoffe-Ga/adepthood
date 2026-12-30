/**
 * How one document goes over: paced, patient with a 429 and with a busy vault,
 * and stoppable at every wait. The upload queue (#3772) drives these one
 * document at a time; nothing here knows about batches, screens or the queue.
 *
 * **Paced, and patient with a 429 (#3556).** Before each send the queue's one
 * {@link SeedUploadPacer} is asked whether the upload limit has room, and the
 * document is held (`waiting`) until it does. A 429 that comes anyway is waited
 * out for as long as its `Retry-After` says, at most
 * {@link MAX_SEED_RATE_LIMIT_WAITS} times per document.
 *
 * **Patient with a busy vault too (#3770).** A `vault_busy` answer is the vault
 * occupied with a pass of its own, not the document failing: the row reads
 * "Waiting for your Corpus…", the send waits as long as the answer named and
 * goes again, and none of it is charged against the pace. Those waits have
 * their own bound, {@link MAX_SEED_VAULT_BUSY_WAITS}.
 *
 * **Patient with a vault that never answered (#3852), and easy on one that is
 * struggling (#3853).** A `vault_unresponsive` answer is backed off from, with
 * the wait doubling each time, and the same document goes again, on its own
 * bound, {@link MAX_SEED_VAULT_UNRESPONSIVE_WAITS}. Every answer is also read
 * by the queue's {@link VaultBackpressure}. Slow or strained answers widen the
 * gap between sends, a run of strained ones pauses everything until a cheap
 * check finds the vault answering again, and the pace then recovers gradually.
 *
 * **A pause, not a failure, when the connection goes (#3868).** A device gone
 * offline, a relay that stopped answering, or a session that ended holds the
 * whole run before the next send ({@link connectionReady}), and the same
 * document goes once that clears. None of it is read as the vault's health,
 * and none of it spends a wait or a retry.
 *
 * Two signals, because stopping and taking back are different acts. `signal`
 * stops the waits: a person stopping a batch never un-sends the document
 * already with the server. `requestSignal` reaches the request itself, and only
 * signing out aborts it.
 *
 * PRIVACY: a document's bytes live in {@link attemptSeedDocument}'s local scope
 * for the length of its own request. Nothing about them enters the run state.
 */
import {
  attemptSeedBundle,
  attemptSeedDocument,
  decidedOnDevice,
  type SeedAttempt,
  type SeedBundleRequest,
  type SeedConflictAnswer,
} from './importSeedDocument';
import type { PickedDocument } from './pickSeedDocuments';
import { MANAGED_SEED_DOCUMENT_MAX_BYTES, MAX_SEED_DOCUMENT_BYTES } from './readSeedDocument';
import {
  HEALTHY_PROBE_MS,
  MAX_VAULT_PAUSE_MS,
  VAULT_RECOVERY_PROBE_INTERVAL_MS,
  vaultSignalFor,
  type VaultBackpressure,
} from './seedBackpressure';
import { connectionReady, type SeedConnectionWatch } from './seedConnection';
import type { SeedEntry, SeedRunAction, SeedWaitCause, SettledSeedStatus } from './seedRun';
import {
  MAX_SEED_RATE_LIMIT_WAITS,
  MAX_SEED_VAULT_BUSY_WAITS,
  MAX_SEED_VAULT_UNRESPONSIVE_WAITS,
  rateLimitWaitMs,
  vaultBusyWaitMs,
  vaultUnresponsiveWaitMs,
  waitOrStop,
  type SeedUploadPacer,
} from './seedUploadPacing';

import { vault, type JournalClassification } from '@/api';

/**
 * One document the queue is sending: its run entry, its picked handle, and the
 * tier it goes at. The tier travels with the document, so a retry sends it at
 * the level it was first sent at, whatever the control says now.
 */
export interface QueuedDocument {
  entry: SeedEntry;
  document: PickedDocument;
  tier: JournalClassification;
}

/**
 * What a send needs of a document: its handle, the tier it goes at, and, once
 * the writer has answered a taken name, their answer (#3992). Without one a
 * loose file is sent asking.
 */
export type SendableDocument = Pick<QueuedDocument, 'document' | 'tier'> & {
  answer?: SeedConflictAnswer;
  /**
   * The document already read by a bundle that went no further (#3993), so
   * its lone send does not read it again. Held only until that send.
   */
  contentBase64?: string;
};

/**
 * How one document's send settled: its status, and the name a "Keep both"
 * answer landed under when the answer named one (#3992).
 */
export interface SeedSettlement {
  status: SettledSeedStatus;
  storedAs?: string;
}

/** A send that settled without a name of its own to report. */
function settledAs(status: SettledSeedStatus): SeedSettlement {
  return { status };
}

/** The settlement an attempt's answer comes to. */
function settlementOf(attempt: SeedAttempt): SeedSettlement {
  return attempt.storedAs === undefined
    ? settledAs(attempt.status)
    : { status: attempt.status, storedAs: attempt.storedAs };
}

/** What one document's send needs from the queue. */
export interface SendContext {
  dispatch: (_action: SeedRunAction) => void;
  /** Stops every wait; the document then settles as `cancelled`. */
  signal: AbortSignal;
  /** Aborts the request itself; signing out only (#3772). */
  requestSignal: AbortSignal;
  pacer: SeedUploadPacer;
  /** The queue's reading of its vault's health, and the spacing it asks for (#3853). */
  backpressure: VaultBackpressure;
  /** A cheap check of the vault, true once it answers healthily again (#3853). */
  probe: () => Promise<boolean>;
  /** The queue's reading of its connection: offline, signed out, or unanswered (#3868). */
  connection: SeedConnectionWatch;
  /** A cheap check of the relay, true once anything answers it (#3868). */
  probeRelay: () => Promise<boolean>;
  /** The id every document of this queue run is sent with (#3770). */
  runId: string;
}

/**
 * The one cheap check a paused run makes: a single vault handshake through
 * `POST /vault/connection/check`. Healthy means reachable, and answered
 * quickly. A refusal, a 429 from the check's own budget, or a slow answer
 * all mean "not yet".
 */
export async function probeVaultRecovered(clock: () => number = Date.now): Promise<boolean> {
  const startedAt = clock();
  try {
    const answer = await vault.checkReachability();
    return answer.state === 'reachable' && clock() - startedAt <= HEALTHY_PROBE_MS;
  } catch {
    return false;
  }
}

/**
 * Where a document enters the run: already settled as skipped when the device
 * can tell from its name and size alone that it will not go (#3771), so it is
 * counted at once and never reaches a request; otherwise queued.
 *
 * A managed vault takes far less than the app's own cap (#3872). A document
 * past {@link MANAGED_SEED_DOCUMENT_MAX_BYTES} settles as `managed_too_large`
 * at once rather than being read, encoded and sent whole to earn the server's
 * 413. That limit binds first, so it is the one named.
 */
function startingStatus(document: PickedDocument, managedVault: boolean): SeedEntry['status'] {
  if (document.skipped !== undefined) return document.skipped;
  if (!document.seedable) return 'unsupported_format';
  if (document.size === null) return 'queued';
  if (managedVault && document.size > MANAGED_SEED_DOCUMENT_MAX_BYTES) return 'managed_too_large';
  if (document.size > MAX_SEED_DOCUMENT_BYTES) return 'too_large';
  return 'queued';
}

/**
 * Pair each picked document with a run entry, already settled if it is skipped.
 * One marked with a privacy level of its own goes at that level, not at `tier`.
 */
export function toQueuedDocuments(
  documents: readonly PickedDocument[],
  from: number,
  tier: JournalClassification,
  managedVault = false,
): QueuedDocument[] {
  return documents.map((document, index) => ({
    entry: {
      id: `seed-${from + index}`,
      // A folder document is named by its path, so two `Index.md` rows differ.
      name: document.source?.relativePath ?? document.name,
      status: startingStatus(document, managedVault),
    },
    document,
    tier: document.tier ?? tier,
  }));
}

/** Hold a document for `ms`, shown as waiting; false if the send stopped meanwhile. */
async function holdFor(
  id: string,
  ms: number,
  context: SendContext,
  cause: SeedWaitCause = 'pace',
): Promise<boolean> {
  context.dispatch({ type: 'wait', id, cause });
  return waitOrStop(ms, context.signal);
}

/** Whether a paused run may send: the vault caught up, it did not, or the send stopped. */
type VaultReadiness = 'go' | 'stopped' | 'cancelled';

/**
 * Hold a document while the run is paused for its vault (#3853), checking on
 * the vault every {@link VAULT_RECOVERY_PROBE_INTERVAL_MS} until it answers
 * healthily, or until {@link MAX_VAULT_PAUSE_MS} have passed and the run stops
 * for now. A run that is not paused goes at once.
 */
async function vaultReady(id: string, context: SendContext): Promise<VaultReadiness> {
  const { backpressure } = context;
  if (backpressure.phase() === 'stopped') return 'stopped';
  if (backpressure.phase() === 'flowing') return 'go';
  context.dispatch({ type: 'wait', id, cause: 'catching_up' });
  const pausedAt = Date.now();
  for (;;) {
    if (!(await waitOrStop(VAULT_RECOVERY_PROBE_INTERVAL_MS, context.signal))) return 'cancelled';
    if (await context.probe()) {
      backpressure.resume();
      return 'go';
    }
    if (Date.now() - pausedAt >= MAX_VAULT_PAUSE_MS) {
      backpressure.stop();
      return 'stopped';
    }
  }
}

/**
 * The longer of the two spacings: the upload limit's, and the vault's own. The
 * vault's is shown as catching up, the limit's as pacing.
 */
function spacing(context: SendContext): NextWait {
  const paceMs = context.pacer.delayMs();
  const vaultMs = context.backpressure.delayMs();
  return vaultMs > paceMs ? { ms: vaultMs, cause: 'catching_up' } : { ms: paceMs, cause: 'pace' };
}

/** One request's worth of sending: a lone document, or a bundle (#3993). */
type MakeAttempt = () => Promise<SeedAttempt>;

/**
 * Wait for the vault and the pace to allow a send, then make one attempt and
 * read what its answer says about the vault. Null when the send stopped during
 * a wait, so the document never went. A run stopped for now settles the
 * document as `vault_unresponsive` without sending it.
 */
async function pacedAttempt(
  id: string,
  makeAttempt: MakeAttempt,
  context: SendContext,
): Promise<SeedAttempt | null> {
  if (!(await connectionReady(id, context))) return null;
  const readiness = await vaultReady(id, context);
  if (readiness === 'cancelled') return null;
  if (readiness === 'stopped') return decidedOnDevice('vault_unresponsive');
  const wait = spacing(context);
  if (wait.ms > 0 && !(await holdFor(id, wait.ms, context, wait.cause))) return null;
  context.dispatch({ type: 'start', id });
  const sentAt = Date.now();
  const attempt = await makeAttempt();
  if (attempt.answered) context.pacer.record();
  context.connection.observe(attempt);
  // An answer that never came says nothing about the vault, however fast it
  // failed: it is the connection's, read just above (#3868).
  const readsVault = attempt.sent && attempt.connection === undefined;
  const signal = readsVault ? vaultSignalFor(attempt.status, Date.now() - sentAt) : null;
  if (signal !== null) context.backpressure.observe(signal, attempt.passRunning);
  return attempt;
}

/** How many waits of each kind one document has taken so far. */
interface WaitsTaken {
  rateLimit: number;
  vaultBusy: number;
  vaultUnresponsive: number;
}

/** One wait a document will take before its next attempt. */
interface NextWait {
  ms: number;
  cause: SeedWaitCause;
}

/**
 * The wait an attempt earns, counting it against its own kind's budget, or null
 * when it settles here: an answer that is not a wait, a budget spent, or a 429
 * asking for longer than the run will sit through.
 */
function nextWait(attempt: SeedAttempt, taken: WaitsTaken): NextWait | null {
  if (attempt.status === 'vault_unresponsive') {
    // A document the run settled without sending (stopped for now) is not waited on.
    if (!attempt.sent || taken.vaultUnresponsive >= MAX_SEED_VAULT_UNRESPONSIVE_WAITS) return null;
    const ms = vaultUnresponsiveWaitMs(attempt.retryAfterSeconds, taken.vaultUnresponsive);
    taken.vaultUnresponsive += 1;
    return { ms, cause: 'catching_up' };
  }
  if (attempt.status === 'vault_busy') {
    if (taken.vaultBusy >= MAX_SEED_VAULT_BUSY_WAITS) return null;
    taken.vaultBusy += 1;
    return { ms: vaultBusyWaitMs(attempt.retryAfterSeconds), cause: 'vault' };
  }
  if (attempt.status !== 'rate_limited' || taken.rateLimit >= MAX_SEED_RATE_LIMIT_WAITS) {
    return null;
  }
  const ms = rateLimitWaitMs(attempt.retryAfterSeconds);
  if (ms === null) return null;
  taken.rateLimit += 1;
  return { ms, cause: 'pace' };
}

/**
 * Make attempts until one settles, waiting out a 429, a busy vault or an
 * unresponsive one a bounded number of times each, and answer the attempt it
 * settled on; null when a wait was cut short by the send stopping, so nothing
 * further was sent.
 */
async function attemptUntilSettled(
  id: string,
  makeAttempt: MakeAttempt,
  context: SendContext,
): Promise<SeedAttempt | null> {
  const taken: WaitsTaken = { rateLimit: 0, vaultBusy: 0, vaultUnresponsive: 0 };
  let attempt = await pacedAttempt(id, makeAttempt, context);
  while (attempt !== null) {
    if (attempt.connection === 'offline' || attempt.connection === 'session') {
      // Nothing was kept: the same document goes again once its connection
      // lets it, which the next attempt waits for, and no budget is spent.
      attempt = await pacedAttempt(id, makeAttempt, context);
      continue;
    }
    const wait = nextWait(attempt, taken);
    if (wait === null) return attempt;
    if (!(await holdFor(id, wait.ms, context, wait.cause))) return null;
    attempt = await pacedAttempt(id, makeAttempt, context);
  }
  return null;
}

/**
 * Send one document, waiting out a 429, a busy vault or an unresponsive one a
 * bounded number of times each, and answer the status it settles on. A wait cut short by the send
 * stopping settles as `cancelled`: the refused attempt kept nothing, and no
 * other was made.
 */
export async function sendOne(
  id: string,
  queued: SendableDocument,
  context: SendContext,
): Promise<SeedSettlement> {
  const attempt = await attemptUntilSettled(
    id,
    () =>
      attemptSeedDocument(
        queued.document,
        queued.tier,
        context.runId,
        context.requestSignal,
        queued.answer,
        queued.contentBase64,
      ),
    context,
  );
  return attempt === null ? settledAs('cancelled') : settlementOf(attempt);
}

/**
 * A context whose run actions about the bundle's lead document reach every
 * document of the bundle at once (#3993): each row shows the bundle's own
 * waits and its flight, in one update rather than one per row.
 */
function fannedOut(ids: readonly string[], context: SendContext): SendContext {
  return {
    ...context,
    dispatch: (action) => {
      if (action.type === 'start' || action.type === 'wait') {
        context.dispatch({ ...action, ids });
        return;
      }
      context.dispatch(action);
    },
  };
}

/**
 * Send one packed bundle of a folder's documents (#3993) under exactly the
 * waits, pace and backpressure one document goes under, and answer the
 * attempt it settled on; null when the send stopped during a wait. `ids` are
 * the bundle's documents in member order; every one of them shows the
 * bundle's waits. What the answer means for each member is the queue's to
 * read.
 */
export async function sendBundle(
  ids: readonly string[],
  bundle: SeedBundleRequest,
  tier: JournalClassification,
  context: SendContext,
): Promise<SeedAttempt | null> {
  const lead = ids[0];
  if (lead === undefined) return null;
  return attemptUntilSettled(
    lead,
    () => attemptSeedBundle(bundle, tier, context.runId, context.requestSignal),
    fannedOut(ids, context),
  );
}
