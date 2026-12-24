/**
 * The Seed screen's view of the app-level upload queue (#3772): what it reads
 * and drives, with the picker and the privacy choice that belong to the screen.
 *
 * The run itself lives in {@link useUploadQueueStore}, not here. Leaving the
 * screen does not stop it, and a remount reads the same rows; a pick made while
 * documents are still going over is queued behind them as its own batch. How a
 * document is sent -- paced, patient with a 429 and a busy vault (#3556, #3770)
 * -- is `seedSend.ts`; the queue, its one pacer and its drain are the store's.
 *
 * Before a pick or a reviewed folder starts a new run, the owner is asked once
 * whether that run may use their own AI key (#3815, `askKeyConsent`); a pick
 * that joins the run going keeps that run's answer, and Intimate writing --
 * never sent to a model -- is never asked about.
 *
 * PRIVACY: nothing about a document's bytes reaches this hook. The picked
 * handles a send or a retry needs are held by the queue's runtime, never in
 * state, a log, or storage.
 */
import { useCallback, useMemo, useState } from 'react';

import { pickSeedDocuments, type PickedDocument } from './pickSeedDocuments';
import { SEED_CANCELLED_NOTICE, SEED_FAILED_PICK_NOTICE, type SeedRunHold } from './seedCopy';
import {
  isRetryableSeedStatus,
  seedGroupCounts,
  seedRunTally,
  tallyOfCounts,
  type SeedItem,
  type SeedItemStatus,
  type SeedRunState,
  type SeedRunTally,
  type SeedStatusCounts,
} from './seedRun';
import { expandSeedExports } from './splitSeedExport';
import { useSeedFileReview, type SeedFileReviewController } from './useSeedFileReview';

import type { JournalClassification } from '@/api';
import {
  MAX_SEED_RETRIES_PER_DOCUMENT,
  useUploadQueueStore,
  type SeedBatch,
} from '@/store/useUploadQueueStore';

export { MAX_SEED_RETRIES_PER_DOCUMENT };

/** The tier a seeded document takes when the person has not changed it. */
export const DEFAULT_SEED_CLASSIFICATION: JournalClassification = 'personal';

/**
 * Where one batch stands: nothing of it sent yet, some of it going over, or
 * every document settled.
 */
export type SeedBatchState = 'queued' | 'sending' | 'settled';

/**
 * One batch as the run list shows it, under its own header row. It carries its
 * documents' ids, not the documents: each row reads its own document from the
 * queue (#3882), so one settling re-renders that row and this header alone.
 */
export interface SeedBatchView {
  id: string;
  /** The folder's import name; null for files picked one by one. */
  name: string | null;
  /** Its documents' ids, in pick order. */
  ids: readonly string[];
  /** Of those, the files left on the device on arrival, folded into a line by reason. */
  skippedIds: readonly string[];
  /** How many documents stand at each status, kept as the run goes (#3882). */
  counts: SeedStatusCounts;
  /** How many of its documents are still in flight or waiting to go. */
  remaining: number;
  state: SeedBatchState;
  /** Its own landed, failed, remaining and skipped counts (#3771). */
  tally: SeedRunTally;
}

/** What the seeding screen reads and drives. */
export interface SeedRunController {
  /**
   * Every document in the queue this session, in the order it was queued. Put
   * together only when read: the screen itself never reads it (#3882).
   */
  readonly items: SeedItem[];
  /** The same documents by the batch they came in, oldest first (#3772). */
  batches: SeedBatchView[];
  /** How much has landed, failed, is still to go, or was skipped (#3771). */
  tally: SeedRunTally;
  /** How many documents the vault itself took: the receipts a finished run reads (#3776). */
  landedInVault: number;
  /** Those documents' names, read when asked rather than on every update. */
  landedInVaultNames: () => string[];
  /** The tier a document goes at unless it was marked with one of its own. */
  classification: JournalClassification;
  /** Choose the tier — always before a pick, never after the fact. */
  chooseClassification: (_tier: JournalClassification) => void;
  /**
   * Open the picker and queue whatever comes back, or hold it in `fileReview`
   * when the person sets levels file by file; open while a run is going (#3772).
   */
  choose: () => Promise<void>;
  /** Loose files waiting to be given a level each, and the switch that asks for it. */
  fileReview: SeedFileReviewController;
  /**
   * Queue already-chosen documents and send them one at a time, at the tier
   * chosen now. How a reviewed folder import enters the same run as a pick.
   */
  sendDocuments: (_documents: readonly PickedDocument[]) => Promise<void>;
  /**
   * Send again only the documents that did not go over and may (#3556), each
   * under the same identity and tier it first went with. Nothing that landed
   * is sent again. Does nothing while a run is going over.
   */
  retryFailed: () => Promise<void>;
  /** How many documents {@link retryFailed} would send now. */
  retryableCount: number;
  /**
   * Stop the whole queue: nothing still queued or waiting is sent, and each such
   * document settles as `cancelled`. The document already in flight is left to
   * finish, because its request is with the server and no client can un-send it.
   */
  cancel: () => void;
  /** Stop one batch the same way, leaving the others to go over (#3772). */
  cancelBatch: (_batchId: string) => void;
  /**
   * A word about the latest pick: that it yielded nothing, or that a large
   * export is being opened or has gone over in parts. Null otherwise.
   */
  notice: string | null;
  /** Whether the queue is still sending, from this screen or before it was opened. */
  isSending: boolean;
  /** Whether the next document is being held for a moment: paced, or waiting out a 429. */
  isPaused: boolean;
  /** Whether the next document is waiting out a busy vault (#3770). */
  isWaitingOnVault: boolean;
  /** Whether the run is giving a slow vault room: backing off, or paused (#3853). */
  isCatchingUp: boolean;
  /** What the whole run is held for: its connection, a session, or nothing (#3868). */
  waitingOn: SeedRunHold | null;
  /**
   * Whether anything in this run was held back for want of the upload consent.
   *
   * Read off the outcomes the server actually returned rather than checked
   * ahead of time: the consent gate lives in one place, and a client that
   * pre-flighted it would be a second reading of the same permission, free to
   * disagree with the one that decides.
   */
  needsConsent: boolean;
}

/**
 * What to say about a pick that produced no document to send.
 *
 * `cancelled` here is the picker being dismissed, which is not the run being
 * stopped — that one settles a document at the `cancelled` *status*. The two
 * words come from different vocabularies and say different things.
 */
function emptyPickNotice(kind: 'cancelled' | 'failed'): string {
  return kind === 'cancelled' ? SEED_CANCELLED_NOTICE : SEED_FAILED_PICK_NOTICE;
}

/** Whether any document stands at `status`, off the run's counts. */
function has(counts: SeedStatusCounts, status: SeedItemStatus): boolean {
  return (counts[status] ?? 0) > 0;
}

/** What the whole run is held for, read off the document it holds (#3868). */
function runHold(counts: SeedStatusCounts): SeedRunHold | null {
  if (has(counts, 'session_waiting')) return 'session';
  if (has(counts, 'connection_waiting')) return 'connection';
  return null;
}

/**
 * What the run's counts say about it as a whole: what it waits on, and what
 * it asks. Read off the counts the run keeps, never by walking its rows (#3882).
 */
function runFlags(
  counts: SeedStatusCounts,
): Pick<
  SeedRunController,
  'isPaused' | 'isWaitingOnVault' | 'isCatchingUp' | 'waitingOn' | 'needsConsent'
> {
  return {
    isPaused: has(counts, 'waiting'),
    isWaitingOnVault: has(counts, 'vault_waiting'),
    isCatchingUp: has(counts, 'vault_catching_up'),
    waitingOn: runHold(counts),
    needsConsent: has(counts, 'consent_required'),
  };
}

/** The run's items in queue order. */
function orderedItems(run: SeedRunState): SeedItem[] {
  const ordered: SeedItem[] = [];
  for (const id of run.order) {
    const item = run.items[id];
    if (item) ordered.push(item);
  }
  return ordered;
}

/** The status a vault answers a document it took with. */
const VAULT_LANDED: SeedItemStatus = 'ingested';

/**
 * The names of the documents the vault took, in queue order: each under the
 * name its receipt keeps, which for a kept-both document is the one it landed
 * as (#3992).
 */
function landedNames(run: SeedRunState): string[] {
  return orderedItems(run)
    .filter((item) => item.status === VAULT_LANDED)
    .map((item) => item.storedAs ?? item.name);
}

/** The names of what the vault took in the queue as it stands now: read when asked. */
function landedInVaultNames(): string[] {
  return landedNames(useUploadQueueStore.getState().run);
}

/**
 * Where a batch stands, read off its counts. A skipped file settled on
 * arrival (#3771), so it says nothing about whether the batch has started.
 */
function batchState(tally: SeedRunTally, counts: SeedStatusCounts): SeedBatchState {
  if (tally.remaining === 0) return 'settled';
  return (counts.queued ?? 0) + tally.skipped === tally.total ? 'queued' : 'sending';
}

/** One batch with its counts and how far it has got: no step per document (#3882). */
function toBatchView(batch: SeedBatch, run: SeedRunState): SeedBatchView {
  const counts = seedGroupCounts(run, batch.id);
  const tally = tallyOfCounts(counts);
  return {
    id: batch.id,
    name: batch.name,
    ids: batch.ids,
    skippedIds: batch.skippedIds,
    counts,
    remaining: tally.remaining,
    state: batchState(tally, counts),
    tally,
  };
}

/**
 * The ids a retry may send: settled as worth sending again, with a handle
 * still held. Only ever asked while the queue is idle, since a retry is
 * offered only then, so a running import is never walked for it (#3882).
 */
function retryableIdsOf(run: SeedRunState, heldIds: ReadonlySet<string>): string[] {
  return orderedItems(run)
    .filter((item) => isRetryableSeedStatus(item.status) && heldIds.has(item.id))
    .map((item) => item.id);
}

/** The queue's batches, and the ones a retry may send while it is idle. */
function useQueueView(isSending: boolean): {
  batches: SeedBatchView[];
  retryableIds: readonly string[];
  run: SeedRunState;
} {
  const run = useUploadQueueStore((state) => state.run);
  const batches = useUploadQueueStore((state) => state.batches);
  const heldIds = useUploadQueueStore((state) => state.heldIds);
  const batchViews = useMemo(() => batches.map((batch) => toBatchView(batch, run)), [batches, run]);
  const retryableIds = useMemo(
    () => (isSending ? NOTHING_TO_RETRY : retryableIdsOf(run, heldIds)),
    [isSending, run, heldIds],
  );
  return { batches: batchViews, retryableIds, run };
}

/** What a running queue offers to retry: nothing, and the same nothing each time. */
const NOTHING_TO_RETRY: readonly string[] = [];

/** What the screen hands the run: how to ask about the owner's key (#3815). */
export interface SeedRunOptions {
  /**
   * Ask the owner whether a new run may use their own AI key; resolves to
   * their answer, or false at once when there is nothing to ask about.
   */
  askKeyConsent?: () => Promise<boolean>;
  /**
   * Whether the account's vault is a managed one (#3872), which takes far
   * smaller documents than the app's own cap. False when it is kept elsewhere
   * or not yet known, and the server then judges each document alone.
   */
  managedVault?: boolean;
}

/** The tier never sent to a model, so never asked about a key. */
const NEVER_SENT_TIER: JournalClassification = 'intimate';

/** The owner's key answer for documents about to be queued, `tier` where a document has none. */
async function keyAnswerFor(
  tier: JournalClassification,
  documents: readonly PickedDocument[],
  askKeyConsent: SeedRunOptions['askKeyConsent'],
): Promise<boolean> {
  // A batch joining the run going keeps that run's own answer.
  if (useUploadQueueStore.getState().isSending) return false;
  const anyIsSent = documents.some((document) => (document.tier ?? tier) !== NEVER_SENT_TIER);
  if (!anyIsSent) return false;
  return (await askKeyConsent?.()) ?? false;
}

/** What a pick or a retry does: the screen's own choices and the queue actions they drive. */
type SeedRunActions = Pick<
  SeedRunController,
  | 'classification'
  | 'chooseClassification'
  | 'choose'
  | 'fileReview'
  | 'sendDocuments'
  | 'retryFailed'
  | 'notice'
>;

/** The picker, the privacy choice, and the retry, bound to the queue. */
function useSeedRunActions(
  { askKeyConsent, managedVault = false }: SeedRunOptions,
  retryableIds: readonly string[],
): SeedRunActions {
  const enqueue = useUploadQueueStore((state) => state.enqueue);
  const retry = useUploadQueueStore((state) => state.retry);
  const [classification, setClassification] = useState<JournalClassification>(
    DEFAULT_SEED_CLASSIFICATION,
  );
  const [notice, setNotice] = useState<string | null>(null);

  const sendDocuments = useCallback(
    async (documents: readonly PickedDocument[]) => {
      // A large conversation export is opened here and queued as its parts;
      // everything else is queued exactly as it was chosen.
      const expanded = await expandSeedExports(documents, setNotice);
      const useKey = await keyAnswerFor(classification, expanded, askKeyConsent);
      await enqueue(expanded, classification, useKey, managedVault);
    },
    [enqueue, classification, askKeyConsent, managedVault],
  );

  const { controller: fileReview, take } = useSeedFileReview(sendDocuments);

  const choose = useCallback(async () => {
    const picked = await pickSeedDocuments();
    if (picked.kind !== 'picked') {
      setNotice(emptyPickNotice(picked.kind));
      return;
    }
    setNotice(null);
    await take(picked.documents);
  }, [take]);

  const retryFailed = useCallback(() => retry(retryableIds), [retry, retryableIds]);

  return {
    classification,
    chooseClassification: setClassification,
    choose,
    fileReview,
    sendDocuments,
    retryFailed,
    notice,
  };
}

/** The seeding screen's view of the upload queue, plus the actions it offers. */
export function useSeedRun(options: SeedRunOptions = {}): SeedRunController {
  const isSending = useUploadQueueStore((state) => state.isSending);
  const { batches, retryableIds, run } = useQueueView(isSending);
  const cancel = useUploadQueueStore((state) => state.cancelAll);
  const cancelBatch = useUploadQueueStore((state) => state.cancelBatch);
  const actions = useSeedRunActions(options, retryableIds);

  return {
    // A getter, not a value: the screen never reads every row, so a run of
    // thousands is not put in order on each update for nothing (#3882).
    get items() {
      return orderedItems(run);
    },
    batches,
    tally: seedRunTally(run),
    landedInVault: run.counts[VAULT_LANDED] ?? 0,
    landedInVaultNames,
    ...actions,
    retryableCount: retryableIds.length,
    cancel,
    cancelBatch,
    isSending,
    ...runFlags(run.counts),
  };
}
