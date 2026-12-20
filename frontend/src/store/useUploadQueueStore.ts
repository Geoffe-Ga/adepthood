/**
 * The app-level upload queue (#3772): every document a person brings in from
 * "Bring in what you've written", whichever screen they are on by now.
 *
 * Until #3772 the run lived in the Seed screen's own state and stopped when the
 * screen went (#2426), because a run nobody could see was a run that said one
 * thing while the server held another. The queue closes that divergence the
 * other way round: the run is kept here, outside any screen, and a small
 * indicator shows it from anywhere in the app (`UploadQueueIndicator`). So
 * leaving Seed carries on, and coming back shows the same rows.
 *
 * **Within the app session only.** Nothing here is persisted: a picked file's
 * handle cannot be rehydrated, so closing the tab, reloading, or the operating
 * system ending the app stops the queue, and on the web the page warns first.
 *
 * **One request at a time across the whole queue, and one pacer.** A batch
 * queued while another is going over is appended behind it, first in, first
 * out, and the next document is always chosen by {@link selectNextQueued} over
 * the one run every batch shares, which offers nothing while a document is in
 * flight. The pacer lives here rather than in a screen, so neither a remount
 * nor a second batch can exceed the upload limit.
 *
 * **A queue run** begins when something is queued into an idle queue and ends
 * when nothing is left to send. Every document of it carries one `upload_run`
 * id (#3770) -- so does "Try again" afterwards, which sends the run's own
 * documents again under the run's own id -- and each end is announced once, as {@link UploadQueueDrain}, to
 * {@link onUploadQueueDrained} listeners and as `lastDrain`.
 *
 * **Each drain is its own pass (#3870).** A retry's documents land after the
 * run's first drain was already pressed and settled, so they are owed a vault
 * pass of their own. The uploads keep the run's id, which keeps the server's
 * per-run handshake memo shared, but each drain after a run's first is
 * announced under a `drainId` of its own (`<runId>-2`, `-3`, ...), which the
 * settle store presses as its batch. A repeated press of one drain still names
 * one batch, so it still starts nothing new.
 *
 * **The owner's key, per run (#3815).** A run that starts with the owner's yes
 * to their own AI key is announced with `useKey`, so its one press may carry
 * the key; a batch that joins a run going keeps that run's answer. The answer
 * is held in the module's runtime, in memory, and never persisted.
 *
 * **A name already taken (#3992).** A loose file whose name holds a different
 * document settles as `name_conflict`, waiting on the writer. Its handle stays
 * held -- through the run draining, a stop, or another batch -- until they
 * answer, a sign-out, or the app session ends; nothing is sent meanwhile.
 * {@link UploadQueueState.answerConflicts} puts it back in line with their
 * answer, through the same paced, one-at-a-time run as any other send: it
 * joins the run going, or starts one under the last run's id.
 *
 * **Signing out** empties the queue through the store registry, aborts the
 * request in flight, forgets every run's key answer, and announces nothing:
 * that run belonged to an account that has gone.
 *
 * **A page that goes and comes back (#3811).** On a phone browser, switching
 * apps suspends the page with the queue mid-run, and no unload is ever heard.
 * The page tells the queue when it went ({@link noteUploadPageHidden}) and when
 * it came back ({@link noteUploadPageShown}); a request that was out while the
 * page went and came back without an answer is sent once more under the run's
 * own id, rather than settled as lost, and `resumedAfterAway` lets the
 * indicator say, until the next document settles, that it paused. While a run
 * goes, the tab also keeps a mark of how far it got (`uploadRunMarker`), so a
 * page the browser discarded can be told about on its next open.
 *
 * PRIVACY: the state holds ids, names and statuses only. The picked handles a
 * send or a retry needs are held in the module's runtime, never in the state,
 * a log, or storage, and go when the queue is reset.
 */
import { create } from 'zustand';

import { registerStoreReset } from './registry';

import type { JournalClassification } from '@/api';
import type { SeedConflictAnswer } from '@/features/Seed/importSeedDocument';
import type { PickedDocument } from '@/features/Seed/pickSeedDocuments';
import { createVaultBackpressure, type VaultBackpressure } from '@/features/Seed/seedBackpressure';
import {
  createConnectionWatch,
  probeRelayAnswers,
  type SeedConnectionWatch,
} from '@/features/Seed/seedConnection';
import {
  EMPTY_SEED_RUN,
  isAwaitingAnswerSeedStatus,
  isLandedSeedStatus,
  isRetryableSeedStatus,
  isSeedSkipStatus,
  isSettledSeedStatus,
  seedRunReducer,
  seedRunTally,
  selectNextQueued,
  type SeedRunAction,
  type SeedRunState,
  type SettledSeedStatus,
} from '@/features/Seed/seedRun';
import { mintSeedRunId } from '@/features/Seed/seedRunId';
import {
  probeVaultRecovered,
  sendOne,
  toQueuedDocuments,
  type SeedSettlement,
  type SendableDocument,
  type SendContext,
} from '@/features/Seed/seedSend';
import { createSeedUploadPacer, type SeedUploadPacer } from '@/features/Seed/seedUploadPacing';
import { clearUploadRunMarker, markUploadRunGoing } from '@/features/Seed/uploadRunMarker';

/**
 * How many times one document may be sent again by "Try again". Twice: enough
 * for a moment's trouble to pass, few enough that a document the server keeps
 * turning away stops being offered rather than invited back for ever.
 */
export const MAX_SEED_RETRIES_PER_DOCUMENT = 2;

/**
 * The answers a request cut off by an app switch settles on (#3811): it left
 * and its answer was lost, or came back as a refusal of a request the
 * suspension broke. Either is sent once more when the page went meanwhile.
 */
const CUT_OFF_STATUSES: ReadonlySet<SettledSeedStatus> = new Set<SettledSeedStatus>([
  'unconfirmed',
  'failed',
]);

/** One pick or reviewed folder, as it entered the queue. */
export interface SeedBatch {
  id: string;
  /** The folder's import name for a folder; null for files picked one by one. */
  name: string | null;
  /** Its documents' ids in the shared run, in pick order. */
  ids: readonly string[];
  /**
   * Of those, the files left on the device on arrival, never to be sent (a
   * `SeedSkipStatus`, #3771). The run list folds them into a line by
   * reason, so a folder of thousands is not a list of thousands (#3882).
   */
  skippedIds: readonly string[];
}

/** What a queue run came to, announced once when nothing is left to send. */
export interface UploadQueueDrain {
  /** The `upload_run` id every document of the run was sent with. */
  runId: string;
  /**
   * The id this drain's vault pass is pressed under: the run's own id for its
   * first drain, `<runId>-<n>` for the n-th (#3870). Absent means the run's id.
   */
  drainId?: string;
  /** How many documents the run sent, or tried to. */
  sent: number;
  /** How many of those landed. */
  landed: number;
  /** Whether the owner said yes to their own key for this run (#3815). */
  useKey?: boolean;
}

/** What the queue holds and offers. */
export interface UploadQueueState {
  /** Every document queued this session, in the order it was queued. */
  run: SeedRunState;
  /** The batches those documents came in, oldest first. */
  batches: readonly SeedBatch[];
  /** Whether a queue run is going: something is in flight or still to send. */
  isSending: boolean;
  /** The documents whose handles a retry still holds. */
  heldIds: ReadonlySet<string>;
  /** The current queue run's id; null while idle. */
  runId: string | null;
  /** The last queue run's end, for a reader that was not listening. */
  lastDrain: UploadQueueDrain | null;
  /**
   * The page came back to the front mid-run after going (#3811); true until the
   * next document settles, so the indicator says it once.
   */
  resumedAfterAway: boolean;
  /**
   * Queue documents as a new batch at `tier`; resolves when all of them settle.
   * `useKey` is the owner's answer about their key, for a batch that starts a
   * new run; a batch that joins the run going keeps that run's answer.
   * `managedVault` says the account's vault is a managed one, which takes far
   * smaller documents, so one past its limit settles before it is read (#3872).
   */
  enqueue: (
    _documents: readonly PickedDocument[],
    _tier: JournalClassification,
    _useKey?: boolean,
    _managedVault?: boolean,
  ) => Promise<void>;
  /** Send again the held documents among `ids`; nothing while the queue is going. */
  retry: (_ids: readonly string[]) => Promise<void>;
  /**
   * Answer the documents among `ids` -- every one, when none are named -- that
   * wait on the writer's answer to a taken name (#3992), and send each again
   * with that answer; resolves once they settle. Joins a run going.
   */
  answerConflicts: (_answer: SeedConflictAnswer, _ids?: readonly string[]) => Promise<void>;
  /** Stop one batch: what it has not sent settles as `cancelled`. */
  cancelBatch: (_batchId: string) => void;
  /** Stop the whole queue. The document already with the server finishes. */
  cancelAll: () => void;
  /** Empty the queue and take back the request in flight (sign-out, tests). */
  reset: () => void;
}

/** A sent document's handle, kept only while a retry may still need it. */
interface HeldDocument extends SendableDocument {
  retries: number;
}

/**
 * Everything the queue keeps that is never rendered. One per session: a reset
 * replaces it, and a send that finds its runtime replaced writes nothing.
 */
interface QueueRuntime {
  pumping: boolean;
  minted: number;
  batchesMinted: number;
  held: Map<string, HeldDocument>;
  pacer: SeedUploadPacer;
  /** The queue run's reading of its vault (#3853); forgotten when a run starts. */
  backpressure: VaultBackpressure;
  /** The queue run's reading of its connection (#3868); forgotten when a run starts. */
  connection: SeedConnectionWatch;
  /** Reaches the requests themselves; aborted only by a reset. */
  session: AbortController;
  /** The document being sent, and the controller that stops its waits. */
  current: { id: string; stop: AbortController } | null;
  /** The documents this queue run has sent, for its drain. */
  sentThisRun: Set<string>;
  /** The id of the latest queue run, which a retry of it is sent under. */
  lastRunId: string | null;
  /** How many times the latest queue run has drained, so each drain gets its own id (#3870). */
  drainsOfLastRun: number;
  /** Each run's answer about the owner's key (#3815), by run id; memory only. */
  keyConsent: Map<string, boolean>;
  /** How many times the page has gone while a run was sending (#3811). */
  timesHidden: number;
  /** Whether the page is away now, gone mid-run and not yet back (#3811). */
  away: boolean;
  /** How many of this run's documents have landed, for the tab's mark (#3811). */
  landedThisRun: number;
}

function freshRuntime(): QueueRuntime {
  return {
    pumping: false,
    minted: 0,
    batchesMinted: 0,
    held: new Map(),
    // Read through a closure so the clock is whatever `Date` is at the time.
    pacer: createSeedUploadPacer(() => Date.now()),
    backpressure: createVaultBackpressure(() => Date.now()),
    connection: createConnectionWatch(),
    session: new AbortController(),
    current: null,
    sentThisRun: new Set(),
    lastRunId: null,
    drainsOfLastRun: 0,
    keyConsent: new Map(),
    timesHidden: 0,
    away: false,
    landedThisRun: 0,
  };
}

let runtime = freshRuntime();

type DrainListener = (_drain: UploadQueueDrain) => void;

const drainListeners = new Set<DrainListener>();

/** Hear each queue run's end. Answers the way to stop listening. */
export function onUploadQueueDrained(listener: DrainListener): () => void {
  drainListeners.add(listener);
  return () => {
    drainListeners.delete(listener);
  };
}

/**
 * How many documents are still in flight or waiting to go. Read off the counts
 * the run keeps (#3882), so the indicator on every screen costs the same at ten
 * documents as at ten thousand.
 */
export function selectUploadQueueRemaining(state: Pick<UploadQueueState, 'run'>): number {
  return seedRunTally(state.run).remaining;
}

/** How many documents this session's queue has settled as failed (#3771), off the same counts. */
export function selectUploadQueueFailed(state: Pick<UploadQueueState, 'run'>): number {
  return seedRunTally(state.run).failed;
}

const INITIAL_STATE = {
  run: EMPTY_SEED_RUN,
  batches: [] as readonly SeedBatch[],
  isSending: false,
  heldIds: new Set<string>() as ReadonlySet<string>,
  runId: null as string | null,
  lastDrain: null as UploadQueueDrain | null,
  resumedAfterAway: false,
};

/** Whether a retry may still use a document's handle, given how it stands. */
function stillRetryable(kept: HeldDocument, run: SeedRunState, id: string): boolean {
  const status = run.items[id]?.status;
  if (status === undefined) return false;
  // A taken name waits on the writer, so its handle waits with it (#3992).
  if (!isSettledSeedStatus(status) || isAwaitingAnswerSeedStatus(status)) return true;
  return isRetryableSeedStatus(status) && kept.retries < MAX_SEED_RETRIES_PER_DOCUMENT;
}

/** Drop every handle among `ids` a retry can no longer use. */
function pruneHeld(rt: QueueRuntime, run: SeedRunState, ids: readonly string[]): void {
  for (const id of ids) {
    const kept = rt.held.get(id);
    if (kept !== undefined && !stillRetryable(kept, run, id)) rt.held.delete(id);
  }
}

/** Take the held documents a retry will send, counting the retry against each. */
function takeForRetry(rt: QueueRuntime, ids: readonly string[]): string[] {
  const taken: string[] = [];
  for (const id of ids) {
    const kept = rt.held.get(id);
    if (kept === undefined) continue;
    kept.retries += 1;
    taken.push(id);
  }
  return taken;
}

/** The queue's state now; read at call time, so it is always the live store's. */
function get(): UploadQueueState {
  return useUploadQueueStore.getState();
}

/** Merge into the queue's state. */
function set(
  partial: Partial<UploadQueueState> | ((_state: UploadQueueState) => Partial<UploadQueueState>),
): void {
  useUploadQueueStore.setState(partial);
}

/** Apply run actions for `rt`, unless it has been reset since. */
function dispatchFor(rt: QueueRuntime): (_action: SeedRunAction) => void {
  return (action) => {
    if (rt === runtime) set((state) => ({ run: seedRunReducer(state.run, action) }));
  };
}

/** Resolves once every one of `ids` has settled, or left the queue with a reset. */
function whenSettled(ids: readonly string[]): Promise<void> {
  const done = (state: UploadQueueState): boolean =>
    ids.every((id) => {
      const status = state.run.items[id]?.status;
      return status === undefined || isSettledSeedStatus(status);
    });
  return new Promise((resolve) => {
    if (done(get())) {
      resolve();
      return;
    }
    const stop = useUploadQueueStore.subscribe((state) => {
      if (!done(state)) return;
      stop();
      resolve();
    });
  });
}

/** The id a run's latest drain is pressed under: its own for the first, suffixed after (#3870). */
function drainIdOf(runId: string, drains: number): string {
  return drains <= 1 ? runId : `${runId}-${drains}`;
}

/** End the queue run in the same update that settled its last document, and announce it. */
function finishRun(rt: QueueRuntime, run: SeedRunState, runId: string): void {
  let landed = 0;
  for (const id of rt.sentThisRun) {
    const status = run.items[id]?.status;
    if (status !== undefined && isLandedSeedStatus(status)) landed += 1;
  }
  rt.drainsOfLastRun += 1;
  const drain: UploadQueueDrain = {
    runId,
    drainId: drainIdOf(runId, rt.drainsOfLastRun),
    sent: rt.sentThisRun.size,
    landed,
    useKey: rt.keyConsent.get(runId) === true,
  };
  rt.pumping = false;
  rt.sentThisRun = new Set();
  rt.landedThisRun = 0;
  rt.away = false;
  clearUploadRunMarker();
  set({
    run,
    heldIds: new Set(rt.held.keys()),
    isSending: false,
    runId: null,
    lastDrain: drain,
    resumedAfterAway: false,
  });
  for (const listener of drainListeners) listener(drain);
}

/**
 * Send one document, and once more if the page went while its request was out
 * and the request came back lost (#3811): the suspension cut it off, not the
 * server. Once only, under the same run id; a second loss settles as ever.
 */
async function sendSurvivingAway(
  rt: QueueRuntime,
  id: string,
  kept: HeldDocument,
  context: SendContext,
): Promise<SeedSettlement> {
  const hiddenBefore = rt.timesHidden;
  const settled = await sendOne(id, kept, context);
  const cutOff = rt.timesHidden !== hiddenBefore && CUT_OFF_STATUSES.has(settled.status);
  if (!cutOff || rt !== runtime) return settled;
  return sendOne(id, kept, context);
}

/** Record a settled document in the tab's mark of how far the run got (#3811). */
function markProgress(rt: QueueRuntime, status: SettledSeedStatus): void {
  if (isLandedSeedStatus(status)) rt.landedThisRun += 1;
  markUploadRunGoing({ sent: rt.sentThisRun.size, landed: rt.landedThisRun });
}

/** How a document whose handle is gone settles: it was never sent. */
const NEVER_SENT: SeedSettlement = { status: 'cancelled' };

/** Send one document and answer the id to send next, or null when the run is over. */
async function sendNext(rt: QueueRuntime, id: string, runId: string): Promise<string | null> {
  const kept = rt.held.get(id);
  const dispatch = dispatchFor(rt);
  const stop = new AbortController();
  rt.current = { id, stop };
  rt.sentThisRun.add(id);
  dispatch({ type: 'start', id });
  const { status, storedAs } =
    kept === undefined
      ? NEVER_SENT
      : await sendSurvivingAway(rt, id, kept, {
          dispatch,
          signal: stop.signal,
          requestSignal: rt.session.signal,
          pacer: rt.pacer,
          backpressure: rt.backpressure,
          probe: () => probeVaultRecovered(),
          connection: rt.connection,
          probeRelay: () => probeRelayAnswers(),
          runId,
        });
  if (rt !== runtime) return null;
  rt.current = null;
  const run = seedRunReducer(get().run, {
    type: 'settle',
    id,
    status,
    ...(storedAs === undefined ? {} : { storedAs }),
  });
  pruneHeld(rt, run, [id]);
  const next = selectNextQueued(run);
  if (next !== null) {
    markProgress(rt, status);
    set({ run, heldIds: new Set(rt.held.keys()), resumedAfterAway: false });
    return next.id;
  }
  finishRun(rt, run, runId);
  return null;
}

/**
 * Start a queue run if none is going and something waits to be sent. A run
 * started with `useKey` keeps that answer; a retry passes none and keeps its own.
 */
function startRun(runId: string, useKey?: boolean): void {
  const rt = runtime;
  const first = rt.pumping ? null : selectNextQueued(get().run);
  if (first === null) return;
  rt.pumping = true;
  if (rt.lastRunId !== runId) rt.drainsOfLastRun = 0;
  rt.lastRunId = runId;
  if (useKey !== undefined) rt.keyConsent.set(runId, useKey);
  // Each run reads its vault afresh: a pause the last one ended in, or a gap it
  // widened, says nothing about the vault an hour later (#3853).
  rt.backpressure.reset();
  rt.connection.reset();
  rt.landedThisRun = 0;
  markUploadRunGoing({ sent: 0, landed: 0 });
  set({ isSending: true, runId });
  void (async () => {
    // Awaited inside the loop deliberately: this is the one-at-a-time guarantee.
    for (let next: string | null = first.id; next !== null;) {
      next = await sendNext(rt, next, runId);
    }
  })();
}

/** Settle the unsent among `ids` as `cancelled`, and stop the current wait if it is one of them. */
function cancelIds(ids: readonly string[]): void {
  const rt = runtime;
  const run = seedRunReducer(get().run, { type: 'cancel', ids });
  const current = rt.current;
  pruneHeld(
    rt,
    run,
    ids.filter((id) => id !== current?.id),
  );
  set({ run, heldIds: new Set(rt.held.keys()) });
  if (current !== null && ids.includes(current.id)) current.stop.abort();
}

/** Queue documents as a new batch and resolve once each of them has settled. */
async function enqueueDocuments(
  documents: readonly PickedDocument[],
  tier: JournalClassification,
  useKey = false,
  managedVault = false,
): Promise<void> {
  if (documents.length === 0) return;
  const rt = runtime;
  const queued = toQueuedDocuments(documents, rt.minted, tier, managedVault);
  rt.minted += queued.length;
  const ids = queued.map((item) => item.entry.id);
  const batch: SeedBatch = {
    id: `batch-${rt.batchesMinted}`,
    name: documents[0]?.source?.namespace ?? null,
    ids,
    skippedIds: queued
      .filter(({ entry }) => isSeedSkipStatus(entry.status))
      .map(({ entry }) => entry.id),
  };
  rt.batchesMinted += 1;
  for (const { entry, document } of queued) {
    if (entry.status === 'queued') rt.held.set(entry.id, { document, tier, retries: 0 });
  }
  set((state) => ({
    run: seedRunReducer(state.run, {
      type: 'add',
      entries: queued.map((item) => item.entry),
      group: batch.id,
    }),
    batches: [...state.batches, batch],
  }));
  // A batch queued into a running queue joins its run; into an idle one, it starts a new run.
  startRun(mintSeedRunId(), useKey);
  await whenSettled(ids);
}

/** Send again the held documents among `ids`; nothing while the queue is going. */
async function retryHeld(ids: readonly string[]): Promise<void> {
  const rt = runtime;
  if (rt.pumping) return;
  const taken = takeForRetry(rt, ids);
  if (taken.length === 0) return;
  set((state) => ({ run: seedRunReducer(state.run, { type: 'requeue', ids: taken }) }));
  // A retry is the same run to the person, and the same handshake to the server
  // (#3770); its drain is pressed as a pass of its own (#3870).
  startRun(rt.lastRunId ?? mintSeedRunId());
  await whenSettled(taken);
}

/** The documents among `ids` -- every one in the run, when none are named -- waiting on an answer. */
function awaitingAnswer(run: SeedRunState, ids: readonly string[] | undefined): string[] {
  return (ids ?? run.order).filter((id) => {
    const status = run.items[id]?.status;
    return status !== undefined && isAwaitingAnswerSeedStatus(status);
  });
}

/**
 * Give the writer's answer to the held documents among `ids` waiting on one
 * (#3992), and send each again with it. A run going takes them in line behind
 * what it already holds; an idle queue starts a run under the last run's id,
 * which the server's handshake memo and the run's drain both follow.
 */
async function answerHeldConflicts(
  answer: SeedConflictAnswer,
  ids?: readonly string[],
): Promise<void> {
  const rt = runtime;
  const answered = awaitingAnswer(get().run, ids).filter((id) => {
    const kept = rt.held.get(id);
    if (kept === undefined) return false;
    kept.answer = answer;
    return true;
  });
  if (answered.length === 0) return;
  set((state) => ({ run: seedRunReducer(state.run, { type: 'answer', ids: answered }) }));
  startRun(rt.lastRunId ?? mintSeedRunId());
  await whenSettled(answered);
}

/** Empty the queue, abort the request in flight, and drop every handle. */
function resetQueue(): void {
  const previous = runtime;
  runtime = freshRuntime();
  previous.session.abort();
  previous.current?.stop.abort();
  previous.held.clear();
  previous.keyConsent.clear();
  clearUploadRunMarker();
  set({ ...INITIAL_STATE });
}

/** The page went (#3811): a request out now may come back cut off. Nothing while idle. */
export function noteUploadPageHidden(): void {
  const rt = runtime;
  if (!rt.pumping) return;
  rt.timesHidden += 1;
  rt.away = true;
}

/** The page came back to the front (#3811): say once that the run paused, if it went mid-run. */
export function noteUploadPageShown(): void {
  const rt = runtime;
  if (!rt.away) return;
  rt.away = false;
  if (rt.pumping) set({ resumedAfterAway: true });
}

export const useUploadQueueStore = create<UploadQueueState>(() => ({
  ...INITIAL_STATE,
  enqueue: enqueueDocuments,
  retry: retryHeld,
  answerConflicts: answerHeldConflicts,
  cancelBatch: (batchId) => {
    const batch = get().batches.find((candidate) => candidate.id === batchId);
    if (batch !== undefined) cancelIds(batch.ids);
  },
  cancelAll: () => {
    cancelIds(get().run.order);
  },
  reset: resetQueue,
}));

registerStoreReset(() => {
  useUploadQueueStore.getState().reset();
});
