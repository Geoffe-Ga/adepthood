import { create } from 'zustand';

import { receiptFilenameOf } from './vaultDashboardModel';

import { vault, type VaultPipeline } from '@/api';
import { captureAuthScope, isAuthScopeCurrent } from '@/api/sessionToken';
import { registerStoreReset } from '@/store/registry';

/**
 * The "Your vault" dashboard read (``GET /vault/pipeline``, #3776), shared by
 * the dashboard screen and the Seed run's rows.
 *
 * One store rather than two reads so a Seed run that has just finished, and the
 * dashboard opened from it, show the same receipts: the row says where a file
 * landed, and the dashboard it links to says the same thing.
 *
 * ``failed`` is the latest read's outcome. A failed read keeps the answer
 * before it standing -- it is still the truest thing known -- and says so, so
 * the screen can offer to read again. An answer that landed without the
 * Corpus's half keeps the half before it the same way (#4209). Every answer is bound to the account and
 * session it was asked under, and the store is cleared on every account
 * boundary, so one account's receipts never render on another's screen.
 *
 * **Every receipt, a page at a time (#3883).** The server answers the newest
 * hundred and a cursor. ``answer.recent_uploads`` is one unbroken run of the
 * account's receipts, newest first, and ``answer.next_before`` the cursor past
 * its oldest (``null`` once it reaches the first receipt ever kept).
 * :func:`loadOlderVaultReceipts` adds the next page to its end; a fresh read of
 * the newest page keeps the older ones when it still reaches them, and starts
 * the run over when it does not, so the list never has a hole in it.
 */

interface PipelineState {
  answer: VaultPipeline | null;
  failed: boolean;
}

/** Whether an older page is being read, and whether the last one failed. */
interface OlderState {
  loading: boolean;
  failed: boolean;
}

/** How many receipts the server answers per page when asked for none (its ``RECEIPT_PAGE_MAX``). */
export const VAULT_RECEIPT_PAGE_SIZE = 100;

const INITIAL: PipelineState = { answer: null, failed: false };
const OLDER_INITIAL: OlderState = { loading: false, failed: false };

const usePipelineState = create<PipelineState>(() => INITIAL);
const useOlderState = create<OlderState>(() => OLDER_INITIAL);
let generation = 0;

registerStoreReset(() => {
  generation += 1;
  usePipelineState.setState(INITIAL);
  useOlderState.setState(OLDER_INITIAL);
});

/** A check that reads true while the account and session a read began under are still here. */
function whileCurrent(): () => boolean {
  const epoch = generation;
  const scope = captureAuthScope();
  return () => generation === epoch && isAuthScopeCurrent(scope);
}

/**
 * The newest page, joined to what is held when it still reaches it.
 *
 * The page runs unbroken from the newest receipt down to its oldest. If that
 * oldest is no newer than the newest held, the two overlap and every older
 * held receipt carries on below the page; otherwise receipts may sit between
 * them unseen, and the page alone is the truth.
 */
function joinNewestPage(held: VaultPipeline | null, page: VaultPipeline): VaultPipeline {
  const pageOldest = page.recent_uploads.at(-1)?.id;
  const heldNewest = held?.recent_uploads[0]?.id;
  if (held === null || page.next_before === null || pageOldest === undefined) return page;
  if (heldNewest === undefined || pageOldest > heldNewest) return page;
  const older = held.recent_uploads.filter((receipt) => receipt.id < pageOldest);
  return {
    ...page,
    recent_uploads: [...page.recent_uploads, ...older],
    next_before: held.next_before,
  };
}

/**
 * The answer as the page should hold it. One whose Corpus could not be read
 * keeps the half and the folders the Corpus last gave -- they are the truest
 * known -- while everything else on it, that failure included, is the new
 * answer's.
 */
function keepLastKnown(held: VaultPipeline | null, page: VaultPipeline): VaultPipeline {
  if (held === null || !page.vault_unreachable) return page;
  const landed = new Map(held.recent_uploads.map(({ id, landed_in }) => [id, landed_in]));
  return {
    ...page,
    vault: held.vault,
    recent_uploads: page.recent_uploads.map((receipt) => ({
      ...receipt,
      landed_in: receipt.landed_in ?? landed.get(receipt.id) ?? null,
    })),
  };
}

/**
 * Read the dashboard once. Resolves ``true`` when an answer landed, ``false``
 * when the read failed or its answer arrived for an account no longer here.
 */
export async function refreshVaultPipeline(): Promise<boolean> {
  const current = whileCurrent();
  try {
    const answer = await vault.pipeline();
    if (!current()) return false;
    usePipelineState.setState((state) => ({
      answer: joinNewestPage(state.answer, keepLastKnown(state.answer, answer)),
      failed: false,
    }));
    return true;
  } catch {
    if (current()) usePipelineState.setState({ failed: true });
    return false;
  }
}

/**
 * Read the page of receipts older than any held, and add it to the end.
 * Resolves ``true`` when it was added; ``false`` when there is no older page,
 * one is already being read, the read failed, or the list it was asked for has
 * since started over or belongs to an account no longer here.
 */
export async function loadOlderVaultReceipts(): Promise<boolean> {
  const before = usePipelineState.getState().answer?.next_before ?? null;
  if (before === null || useOlderState.getState().loading) return false;
  const current = whileCurrent();
  useOlderState.setState({ loading: true });
  try {
    const page = await vault.pipeline({ before });
    if (!current()) return false;
    useOlderState.setState(OLDER_INITIAL);
    const held = usePipelineState.getState().answer;
    if (held === null || held.next_before !== before) return false;
    usePipelineState.setState({
      answer: {
        ...held,
        recent_uploads: [...held.recent_uploads, ...page.recent_uploads],
        next_before: page.next_before,
      },
    });
    return true;
  } catch {
    if (current()) useOlderState.setState({ loading: false, failed: true });
    return false;
  }
}

function heldFilenames(): Set<string> {
  const receipts = usePipelineState.getState().answer?.recent_uploads ?? [];
  return new Set(receipts.map((receipt) => receipt.filename));
}

/**
 * Read older pages until each of a Seed run's rows has a receipt held, so a
 * run longer than one page can say where every file landed.
 *
 * A run's receipts are the newest the account has, so ``names.length`` of them
 * span at most one page more than they fill: the walk stops there, or at the
 * first receipt ever kept, or at a failed read, never paging through a whole
 * account for a name it cannot find.
 */
export async function loadVaultReceiptsFor(names: readonly string[]): Promise<void> {
  const wanted = names.map(receiptFilenameOf);
  const pages = Math.ceil(wanted.length / VAULT_RECEIPT_PAGE_SIZE);
  for (let read = 0; read < pages; read += 1) {
    const held = heldFilenames();
    if (wanted.every((filename) => held.has(filename))) return;
    if (!(await loadOlderVaultReceipts())) return;
  }
}

/** The dashboard read as last known, outside a render: null before the first. */
export function currentVaultPipeline(): VaultPipeline | null {
  return usePipelineState.getState().answer;
}

/** The dashboard read as last known, and whether the latest read failed. */
export function useVaultPipeline(): PipelineState {
  return usePipelineState((state) => state);
}

/** Whether an older page of receipts is being read, and whether the last one failed. */
export function useOlderVaultReceipts(): OlderState {
  return useOlderState((state) => state);
}
