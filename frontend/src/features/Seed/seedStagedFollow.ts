/**
 * Following a staged document to its job's end (#4073).
 *
 * A busy vault keeps a document to file once it is free and answers `staged`
 * (#4006). The server, not the device, follows that job: its recovery loop
 * polls the vault and, once the job ends, writes the receipt the document
 * earned (`accepted`, or the synchronous twin of a failure such as `degraded`)
 * into the same receipts "Your vault" reads (`GET /vault/pipeline`). Nothing
 * here asks the vault anything, and nothing is sent again.
 *
 * While the run holds staged rows and is not sending, the Seed screen reads
 * those receipts every {@link SEED_STAGED_FOLLOW_INTERVAL_MS}, and a staged row
 * takes the outcome of the receipt written for it -- so the row says what the
 * vault came to, and the run's counts follow the row.
 *
 * **Which receipt is the row's.** A receipt keeps only a file name, and the
 * same name may already hold receipts from earlier sends. So a row is matched
 * only by a receipt newer than every receipt the account held at the first
 * read after the row was staged (its baseline, by receipt id, which the
 * server only ever increases), and only when exactly one such receipt and one
 * staged row share the name. Anything it cannot tell apart stays staged: a
 * row that says less than it might is honest, and one that claims a landing it
 * cannot check is not. A job that keeps no receipt (a purge, or a name
 * conflict) leaves its row staged, as the server leaves it.
 *
 * PRIVACY: ids, names and statuses only, as the run itself.
 */
import { useEffect } from 'react';

import { VAULT_SEED_STATUS } from './importSeedDocument';
import { isStagedSeedStatus, type SeedItem, type SeedOutcome, type SeedRunState } from './seedRun';

import type { UploadReceipt } from '@/api';
import { vaultUploadStatusSchema } from '@/api/schemas';
import { currentVaultPipeline, refreshVaultPipeline } from '@/features/Settings/useVaultPipeline';
import { receiptFilenameOf } from '@/features/Settings/vaultDashboardModel';
import { registerStoreReset } from '@/store/registry';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/** How often a run holding staged rows reads its receipts again: every 30 seconds. */
export const SEED_STAGED_FOLLOW_INTERVAL_MS = 30_000;

/** The destination a staged answer, and so its receipt, always names. */
const VAULT_DESTINATION = 'vault';

/** A receipt id below any the server keeps: the baseline of an account with none. */
const NO_RECEIPT_ID = 0;

/** A staged row as the follower reads it: its id, and the names it is known by. */
export type StagedSeedRow = Pick<SeedItem, 'id' | 'name' | 'storedAs'>;

/**
 * Each staged row's baseline: the newest receipt id held at the first read after
 * it was staged. Kept for the app session, so a remount of the screen keeps
 * following, and forgotten on every account boundary with the queue itself.
 */
const baselines = new Map<string, number>();

registerStoreReset(() => {
  baselines.clear();
});

/** The name a row's receipt keeps: the file's own, or the one a kept-both landed as. */
function receiptNameOf(row: StagedSeedRow): string {
  return receiptFilenameOf(row.storedAs ?? row.name);
}

/** The run's outcome for a vault receipt's status; null for one it has no word for. */
function outcomeOf(receipt: UploadReceipt): SeedOutcome['status'] | null {
  if (receipt.destination !== VAULT_DESTINATION) return null;
  const parsed = vaultUploadStatusSchema.safeParse(receipt.vault_status);
  if (!parsed.success) return null;
  const status = VAULT_SEED_STATUS[parsed.data];
  return isStagedSeedStatus(status) ? null : status;
}

/** How many of `names` there are of each. */
function tallyNames(names: readonly string[]): Map<string, number> {
  const counted = new Map<string, number>();
  for (const name of names) counted.set(name, (counted.get(name) ?? 0) + 1);
  return counted;
}

/**
 * The outcome each staged row's own receipt says it came to, for every row
 * that can honestly be matched to one (see the module note): newer than the
 * row's baseline, the only such receipt of its name, for the only staged row
 * of that name.
 */
export function stagedSeedOutcomes(
  rows: readonly StagedSeedRow[],
  receipts: readonly UploadReceipt[],
  baselineOf: ReadonlyMap<string, number>,
): SeedOutcome[] {
  const rowsByName = tallyNames(rows.map(receiptNameOf));
  const outcomes: SeedOutcome[] = [];
  for (const row of rows) {
    const baseline = baselineOf.get(row.id);
    const name = receiptNameOf(row);
    if (baseline === undefined || rowsByName.get(name) !== 1) continue;
    const written = receipts.filter((each) => each.id > baseline && each.filename === name);
    const only = written.length === 1 ? written[0] : undefined;
    const status = only === undefined ? null : outcomeOf(only);
    if (status !== null) outcomes.push({ id: row.id, status });
  }
  return outcomes;
}

/** The run's staged rows, in queue order. */
function stagedRowsOf(run: SeedRunState): StagedSeedRow[] {
  const rows: StagedSeedRow[] = [];
  for (const id of run.order) {
    const item = run.items[id];
    if (item && isStagedSeedStatus(item.status)) rows.push(item);
  }
  return rows;
}

/** The newest receipt id among `receipts`; {@link NO_RECEIPT_ID} for none. */
function newestReceiptId(receipts: readonly UploadReceipt[]): number {
  return receipts.reduce((newest, each) => Math.max(newest, each.id), NO_RECEIPT_ID);
}

/**
 * One read: the receipts again, each staged row matched by its own, and a
 * baseline taken for every row staged before the read began that had none.
 * A failed read, or one answered for an account no longer here, settles nothing.
 */
async function followOnce(): Promise<void> {
  const before = stagedRowsOf(useUploadQueueStore.getState().run);
  if (before.length === 0 || !(await refreshVaultPipeline())) return;
  const receipts = currentVaultPipeline()?.recent_uploads ?? [];
  const outcomes = stagedSeedOutcomes(
    stagedRowsOf(useUploadQueueStore.getState().run),
    receipts,
    baselines,
  );
  const newest = newestReceiptId(receipts);
  for (const row of before) if (!baselines.has(row.id)) baselines.set(row.id, newest);
  for (const { id } of outcomes) baselines.delete(id);
  useUploadQueueStore.getState().followStaged(outcomes);
}

/**
 * Follow the run's staged rows while it holds any and is not sending: read at
 * once, then every {@link SEED_STAGED_FOLLOW_INTERVAL_MS}, one read at a time.
 * Never while documents are going over, the same rule the run's receipts keep.
 */
export function useFollowStagedSeed(): void {
  const staged = useUploadQueueStore((state) => (state.run.counts.staged ?? 0) > 0);
  const isSending = useUploadQueueStore((state) => state.isSending);
  const following = staged && !isSending;
  useEffect(() => {
    if (!following) return undefined;
    let reading = false;
    const read = (): void => {
      if (reading) return;
      reading = true;
      void followOnce().finally(() => {
        reading = false;
      });
    };
    read();
    const timer = setInterval(read, SEED_STAGED_FOLLOW_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [following]);
}
